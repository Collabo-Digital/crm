import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import {
  ChannelPlatform,
  ChannelStatus,
  OrderFinancialStatus,
  OrderFulfillmentStatus,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { mergeJsonMetadata } from '../common/utils/jsonb-merge.util';
import { sanitizeProductHtml } from '../common/utils/sanitize-product-html.util';
import { countryCodeOf, normalizePhone } from '../common/phone.util';
import { defaultCountryFor, toShopifyAddress } from './shopify-address.util';
import { ShopifyOAuthService } from './shopify-oauth.service';
import { ShopifyGraphqlClient, ShopifyGraphqlError, ShopifyAuthContext } from './shopify-graphql.client';
import { Priority } from '../rate-limit/rate-limit.types';
import { OrganizationSettingsService } from '../organization-settings/organization-settings.service';
import { InventoryLedgerService } from '../inventory/inventory-ledger.service';
import {
  PendingLocationChange,
  mutatePendingLocationChanges,
  readPendingLocationChanges,
} from '../inventory/pending-location-changes';
import {
  LOCATIONS_QUERY,
  LocationsResponse,
  ORDER_CREATE_MUTATION,
  OrderCreatePushResponse,
  PRODUCT_SET_MUTATION,
  ProductSetResponse,
  PRODUCT_UPDATE_MUTATION,
  ProductUpdatePushResponse,
  PRODUCT_DESCRIPTION_QUERY,
  ProductDescriptionResponse,
  PRODUCT_VARIANTS_BULK_UPDATE_MUTATION,
  ProductVariantsBulkUpdateResponse,
  PRODUCT_VARIANTS_BULK_CREATE_MUTATION,
  ProductVariantsBulkCreateResponse,
  PRODUCT_OPTIONS_QUERY,
  ProductOptionsQueryResponse,
  PRODUCT_OPTIONS_CREATE_MUTATION,
  ProductOptionsCreateResponse,
  PRODUCT_OPTION_UPDATE_MUTATION,
  ProductOptionUpdateResponse,
  PRODUCT_OPTIONS_DELETE_MUTATION,
  ProductOptionsDeleteResponse,
  PRODUCT_OPTIONS_REORDER_MUTATION,
  ProductOptionsReorderResponse,
  ShopifyLiveOption,
  ShopifyLiveVariantOptions,
  INVENTORY_SET_QUANTITIES_MUTATION,
  InventorySetQuantitiesResponse,
  INVENTORY_ACTIVATE_MUTATION,
  InventoryActivateResponse,
  INVENTORY_DEACTIVATE_MUTATION,
  InventoryDeactivateResponse,
  INVENTORY_LEVEL_AT_LOCATION_QUERY,
  InventoryLevelAtLocationResponse,
  ShopifyUserError,
  VARIANT_INVENTORY_ITEM_QUERY,
  VariantInventoryItemResponse,
  ORDER_FULFILLMENT_ORDERS_QUERY,
  OrderFulfillmentOrdersResponse,
  FULFILLMENT_CREATE_MUTATION,
  FulfillmentCreateResponse,
  SHOP_INFO_QUERY,
  ShopInfoResponse,
} from './shopify-graphql.types';
import { FxRateService } from '../common/fx/fx-rate.service';
import {
  isNoopPlan,
  isPlaceholderRemoteOptions,
  LocalOption,
  planOptionReconcile,
  withAllOptionValues,
} from './product-options-reconcile.util';
import { DEFAULT_VARIANT_TITLE } from '../product/variant-title.util';

/** The option-bearing columns of a `ProductVariant` row the push reconciles. */
interface OptionCarryingVariant {
  id: string;
  externalId: string;
  title: string;
  option1: string | null;
  option2: string | null;
  option3: string | null;
}

// CRM weight_unit strings (REST heritage: kg/g/lb/oz) → GraphQL WeightUnit enum.
const WEIGHT_UNIT_TO_GRAPHQL: Record<string, string> = {
  kg: 'KILOGRAMS',
  g: 'GRAMS',
  lb: 'POUNDS',
  oz: 'OUNCES',
};

/** Shape persisted on Order.metadata.shopifySync to track push state. */
export interface ShopifySyncMetadata {
  status: 'PENDING' | 'SYNCED' | 'FAILED';
  shopifyOrderId?: string;
  shopifyOrderName?: string;
  error?: string;
  syncedAt?: string;
  /// When the PENDING claim was stamped. Lets a claim whose job never ran
  /// (queue unreachable, job evicted) be told apart from one still in flight.
  queuedAt?: string;
  attempts: number;
}

/**
 * A PENDING claim older than this is treated as abandoned and may be
 * re-claimed. The worker retries 5× with exponential backoff (10s → 160s),
 * so a live job finishes or fails well inside this window. Mirrored on the
 * client (`app/lib/shopify-sync.ts`) so the Sync action reappears at the
 * same moment the server would accept it.
 */
export const STALE_PENDING_SYNC_MS = 15 * 60 * 1000;

/// Recorded on `metadata.shopifySync.error` when a push could not even be
/// queued. Distinct wording from a worker failure so the audit can tell the
/// two apart; `attempts` is not incremented because nothing ran.
export const QUEUE_UNAVAILABLE_ERROR =
  'Could not queue the Shopify push (queue unavailable). Use "Sync to Shopify" to retry.';

/** Orders and products share the rule; only `status` and `queuedAt` matter. */
export function isStalePendingSync(
  sync: { status?: string; queuedAt?: string } | null | undefined,
  now: number = Date.now(),
): boolean {
  if (sync?.status !== 'PENDING') return false;
  // Rows claimed before `queuedAt` existed cannot prove they are still live.
  if (!sync.queuedAt) return true;
  const at = Date.parse(sync.queuedAt);
  return !Number.isFinite(at) || now - at > STALE_PENDING_SYNC_MS;
}

/**
 * Why a CRM order must not be pushed, or null when it may be.
 *
 * The push creates a PAID Shopify order with a SALE transaction for the full
 * total and decrements Shopify stock, and a Shopify order cannot be deleted.
 * A cancelled, refunded or voided sale would arrive as a live paid order that
 * fulfilment apps may ship, and its echo would revive it in the CRM.
 */
export function unpushableOrderReason(order: {
  cancelledAt: Date | null;
  financialStatus: OrderFinancialStatus;
}): string | null {
  if (order.cancelledAt) {
    return 'This order was cancelled, so it is not sent to Shopify.';
  }
  if (order.financialStatus === OrderFinancialStatus.REFUNDED) {
    return 'This order was refunded, so it is not sent to Shopify.';
  }
  if (order.financialStatus === OrderFinancialStatus.VOIDED) {
    return 'This order was voided, so it is not sent to Shopify.';
  }
  return null;
}

/// The discount code a pushed CRM order carries in Shopify for its line
/// discounts. Shown on the Shopify order; not a code a shopper can use.
export const CRM_DISCOUNT_CODE = 'CRM-DISCOUNT';

/** Prisma filter for the orders `unpushableOrderReason` lets through. */
export const PUSHABLE_ORDER_WHERE: Prisma.OrderWhereInput = {
  cancelledAt: null,
  financialStatus: {
    notIn: [OrderFinancialStatus.REFUNDED, OrderFinancialStatus.VOIDED],
  },
};

/** inventorySetQuantities rejected a write because the item is not stocked
 *  at that location. Message fallback covers responses without `code`. */
export function isNotStockedError(e: ShopifyUserError): boolean {
  return (
    e.code === 'ITEM_NOT_STOCKED_AT_LOCATION' ||
    /not stocked at the location/i.test(e.message)
  );
}

/**
 * Per-line tax the CRM computed for an offline order, persisted on
 * `OrderLineItem.channelTaxLines` in the REST `tax_lines` shape Shopify
 * itself uses (rate as a fraction, price as a string) so pull and push read
 * the same thing.
 */
export interface StoredTaxLine {
  title: string;
  rate: number;
  price: string;
}

export function readStoredTaxLines(value: Prisma.JsonValue | null | undefined): StoredTaxLine[] {
  if (!Array.isArray(value)) return [];
  const out: StoredTaxLine[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const line = raw as Record<string, unknown>;
    const title = typeof line.title === 'string' ? line.title : null;
    const rate = typeof line.rate === 'number' ? line.rate : Number(line.rate);
    const price = line.price === undefined || line.price === null ? null : String(line.price);
    if (!title || !Number.isFinite(rate) || price === null) continue;
    out.push({ title, rate, price });
  }
  return out;
}

/**
 * The customer phone as `orderCreate` will accept it: E.164, or null.
 *
 * Shopify rejects the WHOLE order ("Order Phone is invalid") for anything
 * else, and the CRM stored phones as typed — a counter sale's "9847586793"
 * with no country code failed every retry. The country comes from the order's
 * address; a counter sale usually has none, and an INR order is an Indian
 * sale. `raw` is kept so the caller can tell "no phone" from "unusable phone".
 */
export function shopifyOrderPhone(order: {
  currency: string;
  shippingAddress?: Prisma.JsonValue | null;
  billingAddress?: Prisma.JsonValue | null;
  customer?: { phone: string | null } | null;
}): { raw: string | null; e164: string | null } {
  const raw = order.customer?.phone?.trim() || null;
  if (!raw) return { raw: null, e164: null };
  const country =
    countryCodeOf(order.shippingAddress) ??
    countryCodeOf(order.billingAddress) ??
    (order.currency?.toUpperCase() === 'INR' ? 'IN' : null);
  return { raw, e164: normalizePhone(raw, country) };
}

/**
 * The `orderCreate` customer block.
 *
 * A customer that came from Shopify is associated by GID. A CRM customer used
 * to ride only as the order's email/phone, so Shopify created a NAMELESS
 * customer for it — and that nameless customer echoed back over the CRM
 * row's name ("Guest order"). `toUpsert` carries the name.
 *
 * `toUpsert` needs an `id` or `email` — Shopify rejects the whole order with
 * a phone alone ("requires at least one of id, email"), whatever its docs say
 * about matching on phone. It also errors on a phone that clashes with
 * another customer's, so the upsert keys on the email only and the phone
 * stays on the order. Without an email there is no block, as before; the
 * CRM keeps its own buyer on the echo either way (see `crmBuyerOf` in the
 * sync service).
 */
export function shopifyOrderCustomer(
  customer: {
    externalId: string | null;
    email: string | null;
    firstName: string | null;
    lastName: string | null;
  } | null | undefined,
): Record<string, unknown> | undefined {
  if (!customer) return undefined;
  const externalId = customer.externalId;
  if (externalId && !externalId.startsWith('manual_') && /^\d+$/.test(externalId)) {
    return { toAssociate: { id: ShopifyGraphqlClient.toGid('Customer', externalId) } };
  }

  const email = customer.email?.trim() || null;
  if (!email) return undefined;
  return {
    toUpsert: {
      email,
      ...(customer.firstName?.trim() && { firstName: customer.firstName.trim() }),
      ...(customer.lastName?.trim() && { lastName: customer.lastName.trim() }),
    },
  };
}

/**
 * One SALE per payment taken at the point of sale, as the push sends them.
 *
 * Payments are taken against the bill rounded to the rupee while the order's
 * total stays exact, so the amounts are fitted to the total: a paid bill's
 * transactions add up to exactly the total, and a part-paid one's stay below
 * it — otherwise Shopify would mark a bill with a balance still due as paid.
 */
export function posSaleTransactions(
  order: {
    totalPrice: Prisma.Decimal;
    financialStatus: OrderFinancialStatus;
    payments: Array<{ method: string; amount: Prisma.Decimal }>;
  },
  storeLocationId: number | null,
): Array<{ amount: string; gateway: string; locationId: string | null }> {
  const total = new Prisma.Decimal(order.totalPrice);
  const paid = order.financialStatus === OrderFinancialStatus.PAID;
  // A part-paid bill whose payments cover the exact total owes only round-off.
  const ceiling = paid ? total : Prisma.Decimal.max(total.minus('0.01'), 0);
  const amounts: Array<{ amount: Prisma.Decimal; method: string }> = [];
  let sent = new Prisma.Decimal(0);
  for (const p of order.payments) {
    const amount = Prisma.Decimal.min(new Prisma.Decimal(p.amount), ceiling.minus(sent));
    if (amount.lte(0)) break;
    amounts.push({ amount, method: p.method });
    sent = sent.plus(amount);
  }
  // Paid against a bill rounded down: the last payment carries the paise.
  if (paid && amounts.length > 0 && sent.lt(total)) {
    amounts[amounts.length - 1].amount = amounts[amounts.length - 1].amount.plus(total.minus(sent));
  }
  const locationId = storeLocationId ? ShopifyGraphqlClient.toGid('Location', storeLocationId) : null;
  return amounts.map((a) => ({
    amount: a.amount.toFixed(2),
    gateway: `manual_${a.method.toLowerCase()}`,
    locationId,
  }));
}

/**
 * Pushes a locally-created (offline / in-store) order to the merchant's
 * connected Shopify store. Inventory is decremented automatically by Shopify
 * via `inventory_behaviour: 'decrement_obeying_policy'` — we do NOT make a
 * separate inventory adjust call.
 */
@Injectable()
export class ShopifyPushService {
  private readonly logger = new Logger(ShopifyPushService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly shopifyOAuth: ShopifyOAuthService,
    private readonly graphql: ShopifyGraphqlClient,
    private readonly orgSettings: OrganizationSettingsService,
    // Warehousing decides where stock quantities are written. ChannelModule
    // already imports InventoryModule for the ledger, so no cycle.
    private readonly inventoryLedger: InventoryLedgerService,
    // Restates catalogue prices in the destination store's currency — see
    // `priceConverter`.
    private readonly fx: FxRateService,
  ) { }

  /**
   * The `barcode` fragment of a variant push payload, or `{}` to omit it.
   *
   * Omitting is not the same as clearing: Shopify leaves an absent field
   * untouched, so a suppressed generated code never disturbs whatever the store
   * already holds. (The old spread was `v.barcode ? {...} : {}` for the same
   * reason — the CRM can set a Shopify barcode but never blank one.)
   *
   * Only GENERATED codes are gated. A barcode that came from Shopify or was
   * typed by a person is the merchant's own data and always round-trips.
   * Legacy rows with a NULL source are treated as manual — we do not withhold a
   * barcode we cannot prove we minted.
   */
  private barcodeForPush(
    v: { barcode: string | null; barcodeSource: string | null },
    pushGeneratedBarcodes: boolean,
  ): Record<string, string> {
    if (!v.barcode) return {};
    if (v.barcodeSource === 'GENERATED' && !pushGeneratedBarcodes) return {};
    return { barcode: v.barcode };
  }

  /** Resolve the org's connected SHOPIFY channel (if any). Null = nothing to push. */
  async findShopifyChannel(orgId: string) {
    return this.prisma.channel.findFirst({
      where: { organizationId: orgId, platform: ChannelPlatform.SHOPIFY },
    });
  }

  /** Main entry point — invoked by the BullMQ processor. */
  async pushOrder(
    orderId: string,
    orgId: string,
    priority: Priority = Priority.NORMAL,
  ): Promise<void> {
    const channel = await this.findShopifyChannel(orgId);
    if (!channel || channel.status !== ChannelStatus.CONNECTED) {
      this.logger.warn(
        `Skipping Shopify push for order ${orderId}: no connected SHOPIFY channel for org ${orgId}`,
      );
      await this.recordFailure(
        orderId,
        orgId,
        'No connected Shopify channel.',
        /* incrementAttempt */ false,
      );
      return;
    }

    const order = await this.prisma.order.findFirst({
      where: { id: orderId, organizationId: orgId },
      include: {
        customer: true,
        channel: { select: { platform: true } },
        lineItems: { include: { variant: true } },
        dispatchWarehouse: { select: { shopifyLocationId: true } },
        payments: { orderBy: { createdAt: 'asc' } },
      },
    });
    if (!order) {
      throw new NotFoundException(`Order ${orderId} not found`);
    }

    // Re-entry guard. If the order already sits on the SHOPIFY channel, the
    // `orders/create` webhook has already rebadged it — pushing again would
    // create a SECOND Shopify order. Same if metadata already records a
    // successful push. This closes the window where `orderCreate` succeeded
    // but `recordSuccess` failed and BullMQ retried the job.
    if (order.channel.platform === ChannelPlatform.SHOPIFY) {
      this.logger.log(
        `Order ${orderId} is already on the Shopify channel (rebadged) — skipping push.`,
      );
      await this.recordSuccess(orderId, orgId, order.externalId, order.name);
      return;
    }
    const priorSync = this.readSyncMeta(order.metadata);
    if (priorSync?.status === 'SYNCED' && priorSync.shopifyOrderId) {
      this.logger.log(
        `Order ${orderId} already synced to Shopify order ${priorSync.shopifyOrderId} — skipping push.`,
      );
      return;
    }
    // Re-checked here, not only at enqueue: the order can be cancelled while
    // its job waits in the queue.
    const unpushable = unpushableOrderReason(order);
    if (unpushable) {
      this.logger.log(`Order ${orderId} not pushed: ${unpushable}`);
      await this.recordFailure(orderId, orgId, unpushable, /* incrementAttempt */ false);
      return;
    }

    const { token, shopDomain } = await this.shopifyOAuth.getAccessToken(
      channel.id,
    );

    // The store the goods left from when it is a Shopify location, else the
    // primary (resolved once and cached). Shopify decrements inventory
    // against the location set on the order's fulfillment.
    const storeLocationId = Number(order.dispatchWarehouse?.shopifyLocationId) || null;
    const locationId =
      storeLocationId ?? (await this.resolveLocationId(channel.id, shopDomain, token));

    // Build the orderCreate input. Variants with a real Shopify variant_id
    // (externalId on the local ProductVariant) reference that variant by GID.
    // CRM-only items (no Shopify mapping; externalId starts with `manual_`)
    // fall back to a custom line item — `{title, priceSet, quantity}` without
    // a variantId records the item as a one-off on the order.
    const auth: ShopifyAuthContext = {
      shopDomain,
      accessToken: token,
      channelId: channel.id,
      priority,
    };
    const currency = order.currency;
    const money = (amount: string) => ({ shopMoney: { amount, currencyCode: currency } });

    // `orderCreate` does NOT compute tax: without `taxLines` Shopify records
    // the pre-tax unit prices as the whole order (verified on collabo-test
    // #1008: total 1499.90, tax 0, against a 1769.90 SALE transaction). The
    // offline path stores the GST it actually charged per line, so send it
    // and the Shopify total matches the transaction — and the rebadge later
    // writes the same totals back instead of erasing the tax on an order
    // that already has a GST invoice.
    const lineItems = order.lineItems.map((li) => {
      const externalId = li.variant?.externalId;
      const hasShopifyVariant = !!externalId && !externalId.startsWith('manual_');
      const taxLines = readStoredTaxLines(li.channelTaxLines).map((t) => ({
        title: t.title,
        rate: t.rate,
        priceSet: money(t.price),
      }));
      const base = {
        quantity: li.quantity,
        priceSet: money(li.price.toString()),
        ...(taxLines.length > 0 ? { taxLines } : {}),
      };
      return hasShopifyVariant
        ? { variantId: ShopifyGraphqlClient.toGid('ProductVariant', externalId!), ...base }
        : { title: li.variantTitle ? `${li.title} — ${li.variantTitle}` : li.title, ...base };
    });

    const grandTotal = order.totalPrice.toString();

    // Line prices go up undiscounted while the GST on `taxLines` and the SALE
    // transaction are on the discounted value, so without the discount
    // Shopify's total came out higher than the amount captured: the order
    // landed PARTIALLY_PAID and its echo inflated the CRM order past its GST
    // invoice. orderCreate has no per-line discount, so the lines' discounts
    // go up as one fixed amount off the order (Shopify allocates it across the
    // lines); the totals then match the CRM to the paisa.
    const lineDiscountTotal = order.lineItems.reduce(
      (sum, li) => sum.plus(li.totalDiscount),
      new Prisma.Decimal(0),
    );

    // A phone Shopify can't parse must not block the sale reaching Shopify —
    // send the order without it. The number itself stays out of the log.
    const phone = shopifyOrderPhone(order);
    if (phone.raw && !phone.e164) {
      this.logger.warn(
        `Order ${order.name} (${orderId}): customer phone is not a valid number — pushed without it`,
      );
    }

    const customerBlock = shopifyOrderCustomer(order.customer);
    // The delivery/billing address the merchant entered. Never sent before,
    // so every pushed counter sale reached Shopify with no address.
    const shippingAddress = toShopifyAddress(order.shippingAddress, defaultCountryFor(order.currency));
    const billingAddress = toShopifyAddress(order.billingAddress ?? order.shippingAddress, defaultCountryFor(order.currency));

    const orderInput: Record<string, unknown> = {
      currency,
      // The tax rides on `taxLines` above; line prices are pre-tax unless the
      // sale was priced with tax included.
      taxesIncluded: order.taxesIncluded === true,
      email: order.customer?.email ?? undefined,
      phone: phone.e164 ?? undefined,
      ...(shippingAddress && { shippingAddress }),
      ...(billingAddress && { billingAddress }),
      note: order.note ?? undefined,
      tags: ['offline', 'collabo-crm', 'pos'],
      sourceName: 'collabo-crm',
      sourceIdentifier: String(order.id || ''),
      lineItems,
      ...(lineDiscountTotal.gt(0)
        ? {
          discountCode: {
            itemFixedDiscountCode: {
              code: CRM_DISCOUNT_CODE,
              amountSet: money(lineDiscountTotal.toFixed(2)),
            },
          },
        }
        : {}),
      ...(customerBlock ? { customer: customerBlock } : {}),
      // A successful SALE transaction covering the total marks the order paid.
      // A point-of-sale bill sends what was actually taken instead.
      transactions:
        order.posSale || order.payments?.length
          ? posSaleTransactions(order, storeLocationId).map((t) => ({
            kind: 'SALE',
            status: 'SUCCESS',
            amountSet: money(t.amount),
            gateway: t.gateway,
            ...(t.locationId ? { locationId: t.locationId } : {}),
          }))
          : [
            {
              kind: 'SALE',
              status: 'SUCCESS',
              amountSet: money(grandTotal),
              gateway: this.resolveGateway(order.metadata),
            },
          ],
    };

    // A counter sale that was not pushed at sale time already had its stock
    // sent to Shopify as an absolute figure (createOfflineOrder records that
    // as `shopifyStockPushed`). Decrementing again would take the units off
    // twice, and the inventory webhook would copy the drop back into the CRM.
    //
    // In a workspace with stock locations every sale carries the flag: its
    // stock left one location, which had its own figure pushed when it is
    // linked to Shopify — and when it is not, Shopify's stock must not change
    // for it at all.
    const stockAlreadyPushed =
      !!order.metadata &&
      typeof order.metadata === 'object' &&
      ((order.metadata as Record<string, unknown>).shopifyStockPushed === true ||
        (order.metadata as Record<string, unknown>).shopifyStockLocationManaged === true);

    const result = await this.graphql.request<OrderCreatePushResponse>(auth, ORDER_CREATE_MUTATION, {
      order: orderInput,
      options: {
        sendReceipt: false,
        sendFulfillmentReceipt: false,
        inventoryBehaviour: stockAlreadyPushed ? 'BYPASS' : 'DECREMENT_OBEYING_POLICY',
      },
    });
    ShopifyGraphqlClient.throwIfUserErrors(
      result.orderCreate?.userErrors,
      `orderCreate for CRM order ${order.name}`,
    );
    const remoteOrder = result.orderCreate?.order;
    if (!remoteOrder?.id) {
      throw new Error('Shopify order create returned no id');
    }

    await this.adoptShopifyLineItemIds(order.lineItems, remoteOrder);

    // Mirror the local fulfilment state. Only an order whose header says
    // FULFILLED is fulfilled on Shopify; one still unshipped in the CRM lands
    // paid and unfulfilled, which is the truth. This used to fulfil every
    // pushed order because counter sales were stamped FULFILLED at creation.
    // Best-effort — if locations couldn't be read (missing read_locations) or
    // fulfillment fails, the order still lands paid but unfulfilled.
    if (locationId && order.fulfillmentStatus === OrderFulfillmentStatus.FULFILLED) {
      try {
        await this.fulfillEntireOrder(auth, remoteOrder.id);
      } catch (err) {
        this.logger.warn(
          `Could not auto-fulfill pushed order ${remoteOrder.name}: ${err instanceof Error ? err.message : err}`,
        );
      }
    }

    await this.recordSuccess(
      orderId,
      orgId,
      ShopifyGraphqlClient.extractId(remoteOrder.id),
      remoteOrder.name,
    );

    this.logger.log(
      `Pushed CRM order ${order.name} → Shopify order ${remoteOrder.name} (${ShopifyGraphqlClient.extractId(remoteOrder.id)})`,
    );
  }

  /**
   * Stamp Shopify's line-item ids onto the local rows we just pushed.
   *
   * Offline line items are created with `manual_<uuid>` external ids. Shopify's
   * copy of the same order uses Shopify's ids, so when the `orders/create`
   * webhook comes back and rebadges the order (C4), the line-item upsert keyed
   * on (orderId, externalId) matches nothing and inserts a SECOND set of rows —
   * the order then holds every item twice, and everything counted from line
   * items double-counts it. Adopting the ids here means the webhook updates our
   * rows in place instead, which also preserves each row's link to the local
   * product variant (Shopify returns CRM-only items as custom lines with no
   * variant, so a delete-and-recreate would lose that link).
   *
   * Best-effort by design: the Shopify order already exists by this point, so
   * throwing would send the job back to BullMQ and push a SECOND order. On any
   * doubt we log and leave the ids alone — the H2 reconcile in the sync path
   * then cleans up the duplicates instead.
   */
  private async adoptShopifyLineItemIds(
    localLines: Array<{ id: string; externalId: string; variant: { externalId: string | null } | null }>,
    remoteOrder: { name: string; lineItems?: { nodes: Array<{ id: string; variant: { id: string } | null }> } },
  ): Promise<void> {
    try {
      const remoteNodes = remoteOrder.lineItems?.nodes ?? [];
      if (remoteNodes.length === 0) return;

      // We submitted the lines in `order.lineItems` order, so index ↔ index
      // holds — but only trust it when the counts agree. A mismatch means
      // Shopify merged, split or dropped something, and mislabelling a row is
      // worse than leaving it alone.
      if (remoteNodes.length !== localLines.length) {
        this.logger.warn(
          `Shopify returned ${remoteNodes.length} line item(s) for ${remoteOrder.name} but ${localLines.length} were pushed — ` +
          `leaving local line ids untouched.`,
        );
        return;
      }

      const remoteByVariantGid = new Map<string, { id: string }>();
      for (const node of remoteNodes) {
        if (node.variant?.id) remoteByVariantGid.set(node.variant.id, node);
      }

      const claimed = new Set<string>();
      const updates: Array<{ id: string; externalId: string }> = [];

      localLines.forEach((local, index) => {
        // Only rows still carrying a local id are candidates; a re-run must not
        // rewrite an id we already adopted.
        if (!local.externalId?.startsWith('manual_')) return;

        const variantExternalId = local.variant?.externalId;
        const hasShopifyVariant = !!variantExternalId && !variantExternalId.startsWith('manual_');
        const byVariant = hasShopifyVariant
          ? remoteByVariantGid.get(
            ShopifyGraphqlClient.toGid('ProductVariant', variantExternalId!),
          )
          : undefined;

        const match = byVariant ?? remoteNodes[index];
        if (!match || claimed.has(match.id)) return;
        claimed.add(match.id);
        updates.push({ id: local.id, externalId: ShopifyGraphqlClient.extractId(match.id) });
      });

      if (updates.length === 0) return;

      await this.prisma.$transaction(
        updates.map((u) =>
          this.prisma.orderLineItem.update({
            where: { id: u.id },
            data: { externalId: u.externalId },
          }),
        ),
      );
      this.logger.log(
        `Adopted ${updates.length} Shopify line-item id(s) for ${remoteOrder.name} — the order webhook will now update these rows instead of duplicating them.`,
      );
    } catch (err) {
      this.logger.warn(
        `Could not adopt Shopify line-item ids for ${remoteOrder.name}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  /** Fulfill every open fulfillment order on a just-created Shopify order. */
  private async fulfillEntireOrder(auth: ShopifyAuthContext, orderGid: string): Promise<void> {
    const res = await this.graphql.request<OrderFulfillmentOrdersResponse>(
      auth,
      ORDER_FULFILLMENT_ORDERS_QUERY,
      { id: orderGid },
    );
    for (const fo of res.order?.fulfillmentOrders?.nodes ?? []) {
      const createRes = await this.graphql.request<FulfillmentCreateResponse>(
        auth,
        FULFILLMENT_CREATE_MUTATION,
        {
          fulfillment: {
            lineItemsByFulfillmentOrder: [{ fulfillmentOrderId: fo.id }],
            notifyCustomer: false,
          },
        },
      );
      const errors = createRes.fulfillmentCreate?.userErrors ?? [];
      if (errors.length > 0) {
        this.logger.warn(
          `fulfillmentCreate for ${fo.id}: ${errors.map((e) => e.message).join('; ')}`,
        );
      }
    }
  }

  /**
   * Look up the shop's primary location once and cache on channel.metadata.
   * Returns null when the merchant's token lacks `read_locations` (so the
   * caller can degrade gracefully — order push without fulfillments,
   * product push without inventory seed).
   */
  private async resolveLocationId(
    channelId: string,
    shopDomain: string,
    token: string,
  ): Promise<number | null> {
    const channel = await this.prisma.channel.findUnique({
      where: { id: channelId },
      select: { metadata: true },
    });
    const cached = (channel?.metadata as any)?.shopifyLocationId;
    if (typeof cached === 'number') return cached;

    let nodes: LocationsResponse['locations']['nodes'];
    try {
      // Only the primary is wanted here, so a single page is enough — the
      // sort puts no guarantee on position, but `isPrimary` is unique and a
      // shop with >50 locations having its primary beyond the first page is
      // not a case worth a second round trip on the fulfillment hot path.
      // ShopifyLocationSyncService pages properly because it needs them all.
      const res = await this.graphql.request<LocationsResponse>(
        { shopDomain, accessToken: token },
        LOCATIONS_QUERY,
        { first: 50 },
      );
      nodes = res.locations?.nodes ?? [];
    } catch (err) {
      // Missing read_locations scope (or similar access errors) degrade
      // gracefully — order push without fulfillments, product push without
      // an inventory seed. Same behavior as the old REST 403 path.
      if (err instanceof ShopifyGraphqlError) {
        this.logger.warn(
          `Cannot read Shopify locations for channel ${channelId} (${err.code}). ` +
          `Ensure the app has the 'read_locations' scope to enable fulfillment at the primary location. ` +
          `Order/product push will continue without an explicit location.`,
        );
        return null;
      }
      throw err;
    }

    const primary =
      nodes.find((l) => l.isPrimary && l.isActive) ??
      nodes.find((l) => l.isActive) ??
      nodes[0];
    if (!primary) {
      this.logger.warn(`Shop ${shopDomain} has no active locations`);
      return null;
    }

    const numericId = Number(ShopifyGraphqlClient.extractId(primary.id));

    // Cache for next time
    const meta = (channel?.metadata as Prisma.JsonObject) ?? {};
    await this.prisma.channel.update({
      where: { id: channelId },
      data: {
        metadata: { ...meta, shopifyLocationId: numericId } as Prisma.InputJsonObject,
      },
    });

    return numericId;
  }

  /** Map our paymentMethod to a Shopify gateway label (display only). */
  private resolveGateway(metadata: Prisma.JsonValue): string {
    if (
      metadata &&
      typeof metadata === 'object' &&
      !Array.isArray(metadata) &&
      'paymentMethod' in metadata
    ) {
      const pm = (metadata as Record<string, unknown>).paymentMethod;
      if (typeof pm === 'string') return `manual_${pm.toLowerCase()}`;
    }
    return 'manual';
  }

  // ─── METADATA WRITERS ───
  // Atomic JSONB merges (H7). Reads are only used to compute the next
  // shopifySync.attempts value; the write never replaces the whole blob.

  private async recordSuccess(
    orderId: string,
    organizationId: string,
    shopifyOrderId: string,
    shopifyOrderName: string,
  ): Promise<void> {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, organizationId },
      select: { metadata: true },
    });
    const prev = this.readSyncMeta(order?.metadata);
    const next: ShopifySyncMetadata = {
      status: 'SYNCED',
      shopifyOrderId,
      shopifyOrderName,
      syncedAt: new Date().toISOString(),
      attempts: (prev?.attempts ?? 0) + 1,
    };
    await this.writeSyncMeta(orderId, organizationId, next);
  }

  /**
   * Record a failure on the order's metadata. `incrementAttempt=false` is for
   * pre-flight skips (no channel connected) where retrying won't help.
   */
  async recordFailure(
    orderId: string,
    organizationId: string,
    error: string,
    incrementAttempt = true,
  ): Promise<void> {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, organizationId },
      select: { metadata: true },
    });
    const prev = this.readSyncMeta(order?.metadata);
    const next: ShopifySyncMetadata = {
      status: 'FAILED',
      error,
      attempts: (prev?.attempts ?? 0) + (incrementAttempt ? 1 : 0),
      ...(prev?.shopifyOrderId
        ? { shopifyOrderId: prev.shopifyOrderId }
        : {}),
      ...(prev?.shopifyOrderName
        ? { shopifyOrderName: prev.shopifyOrderName }
        : {}),
    };
    await this.writeSyncMeta(orderId, organizationId, next);
  }

  private readSyncMeta(metadata: Prisma.JsonValue | null | undefined):
    | ShopifySyncMetadata
    | null {
    if (
      !metadata ||
      typeof metadata !== 'object' ||
      Array.isArray(metadata)
    ) {
      return null;
    }
    const m = (metadata as Record<string, unknown>).shopifySync;
    return (m as ShopifySyncMetadata) ?? null;
  }

  private async writeSyncMeta(
    orderId: string,
    organizationId: string,
    next: ShopifySyncMetadata,
  ): Promise<void> {
    await mergeJsonMetadata(this.prisma, 'orders', orderId, organizationId, {
      shopifySync: next,
    });
  }

  // ───────────────────────────────────────────────────────────────────────────
  // PRODUCT PUSH (CRM → Shopify)
  // ───────────────────────────────────────────────────────────────────────────

  /**
   * Push a single CRM-native product to Shopify, then rebadge the local
   * Product + variants + images from the MANUAL channel to the SHOPIFY channel
   * using the new Shopify IDs. After this completes, the existing read-
   * direction sync handles future updates.
   *
   * Supports:
   *   - Multiple variants (each with its own option1/2/3, sku, price, stock).
   *   - Product-level option types (Size, Color, …).
   *   - Multiple images (uploaded to /uploads/, sent to Shopify by `src` URL
   *     as productSet `files`).
   * Not carried over from the REST era: per-variant image linkage — merchants
   * can set variant images in Shopify Admin if needed.
   */
  async pushProduct(
    productId: string,
    orgId: string,
    priority: Priority = Priority.NORMAL,
  ): Promise<void> {
    const shopify = await this.findShopifyChannel(orgId);
    if (!shopify || shopify.status !== ChannelStatus.CONNECTED) {
      this.logger.warn(
        `Skipping product push for ${productId}: no connected SHOPIFY channel for org ${orgId}`,
      );
      await this.recordProductFailure(
        productId,
        orgId,
        'No connected Shopify channel.',
        false,
      );
      return;
    }

    const product = await this.prisma.product.findFirst({
      where: { id: productId, organizationId: orgId, deletedAt: null },
      include: {
        variants: { orderBy: { position: 'asc' } },
        images: { orderBy: { position: 'asc' } },
        channel: true,
      },
    });
    if (!product) {
      throw new NotFoundException(`Product ${productId} not found`);
    }

    if (product.variants.length === 0) {
      throw new Error(`Product ${product.id} has no variants to push`);
    }

    const { token, shopDomain } = await this.shopifyOAuth.getAccessToken(shopify.id);

    // Catalogue prices are bare decimals whose currency is whatever their
    // channel trades in. Pushing sends them to a store that may price in a
    // different one AND rebadges the product onto that store — so an
    // unconverted push does not merely mislabel, it re-denominates: a ₹120
    // counter-sale product became a $120 listing, ~95x its intended price.
    const convertPrice = await this.priceConverter(product, shopify, token, shopDomain);

    // Read the org's product settings once per push so the global
    // overrides flow through to Shopify's per-variant inventory fields.
    const productSettings = await this.orgSettings.getProductSettings(orgId);
    const oversellGlobally = productSettings.allowOversellGlobally === true;
    const trackGlobally = productSettings.trackQuantityGlobally === true;

    // Barcodes the CRM minted for label printing are internal codes, not GTINs.
    // The push serialises the whole variant row, so without this gate one would
    // land in the merchant's Shopify `barcode` field on the next unrelated push
    // — occupying the slot a real GTIN belongs in, and detached from whatever
    // action actually caused it. Opt-in per org; Shopify-sourced and
    // hand-entered barcodes are unaffected either way.
    const inventorySettings = await this.orgSettings.getInventorySettings(orgId);
    const pushGeneratedBarcodes = inventorySettings.pushGeneratedBarcodes === true;

    // SHOPIFY-channel product → push as an update (PUT). The CRM allows
    // editing synced products; this is the path that propagates those local
    // edits back to the Shopify store. New variants are also handled (POST);
    // image changes on synced products are still out of scope.
    if (product.channel.platform === ChannelPlatform.SHOPIFY) {
      await this.pushProductUpdate(
        product,
        orgId,
        shopify.id,
        shopDomain,
        token,
        oversellGlobally,
        trackGlobally,
        pushGeneratedBarcodes,
        priority,
      );
      // Throws when Shopify refuses one, which fails the push with Shopify's
      // own reason instead of reporting a sync that did not fully happen.
      await this.applyPendingLocationChanges(product, orgId, {
        shopDomain,
        accessToken: token,
      });
      await this.recordProductSuccess(productId, orgId, product.externalId);
      this.logger.log(
        `Pushed update for Shopify product "${product.title}" (${product.externalId}).`,
      );
      return;
    }

    // One-shot create via productSet — options, variants, images, per-variant
    // inventory quantities AND inventory-item fields (cost / HS code / country
    // of origin / weight / tracked) all ride in a single synchronous mutation.
    const auth: ShopifyAuthContext = {
      shopDomain,
      accessToken: token,
      channelId: shopify.id,
      priority,
    };
    // Where stock is held per location, the variant's quantity is a total over
    // locations some of which may not be on Shopify. Seeding it at the primary
    // would put stock there that is not there, so nothing is seeded; each
    // linked location's own figure is sent after the create, below.
    const warehousing = await this.inventoryLedger.isWarehousingEnabled(orgId);
    const locationId = warehousing
      ? null
      : await this.resolveLocationId(shopify.id, shopDomain, token);
    const input = this.buildProductSetInput(
      product,
      oversellGlobally,
      trackGlobally,
      pushGeneratedBarcodes,
      locationId,
      convertPrice,
    );

    const result = await this.graphql.request<ProductSetResponse>(auth, PRODUCT_SET_MUTATION, {
      input,
      synchronous: true,
    });
    ShopifyGraphqlClient.throwIfUserErrors(
      result.productSet?.userErrors,
      `productSet for "${product.title}"`,
    );
    const remote = result.productSet?.product;
    if (!remote?.id) {
      throw new Error('Shopify product create returned no id');
    }

    // Rebadge transaction: switch product + variants + images to SHOPIFY
    // channel/IDs. Variants are zip-aligned by index, which is safe because
    // Shopify preserves the order we sent. Media likewise zips by order.
    const remoteProductId = ShopifyGraphqlClient.extractId(remote.id);
    await this.prisma.$transaction(async (tx) => {
      await tx.product.update({
        where: { id: product.id },
        data: {
          channelId: shopify.id,
          externalId: remoteProductId,
          externalCreatedAt: new Date(),
        },
      });

      const remoteVariants = remote.variants.nodes;
      for (let i = 0; i < product.variants.length && i < remoteVariants.length; i++) {
        const localVariant = product.variants[i];
        const remoteVariant = remoteVariants[i];
        // The prices sent to Shopify are stored back, because this same
        // transaction rebadges the product onto the destination channel — and
        // a catalogue price is read in ITS channel's currency. Keeping the
        // pre-conversion number here would leave the local record claiming
        // "$120" for a listing Shopify holds at $1.26.
        const converted = {
          price: convertPrice(localVariant.price),
          compareAtPrice:
            localVariant.compareAtPrice != null
              ? convertPrice(localVariant.compareAtPrice)
              : null,
          cost: localVariant.cost != null ? convertPrice(localVariant.cost) : null,
        };

        await tx.productVariant.update({
          where: { id: localVariant.id },
          data: {
            externalId: ShopifyGraphqlClient.extractId(remoteVariant.id),
            inventoryItemId: remoteVariant.inventoryItem
              ? ShopifyGraphqlClient.extractId(remoteVariant.inventoryItem.id)
              : null,
            ...(converted.price != null ? { price: converted.price } : {}),
            ...(localVariant.compareAtPrice != null && converted.compareAtPrice != null
              ? { compareAtPrice: converted.compareAtPrice }
              : {}),
            ...(localVariant.cost != null && converted.cost != null
              ? { cost: converted.cost }
              : {}),
          },
        });
      }

      const remoteMedia = remote.media.nodes;
      for (let i = 0; i < product.images.length && i < remoteMedia.length; i++) {
        await tx.productImage.update({
          where: { id: product.images[i].id },
          data: { externalId: ShopifyGraphqlClient.extractId(remoteMedia[i].id) },
        });
      }
    });

    await this.recordProductSuccess(productId, orgId, remoteProductId);

    // Now that the rebadge above has persisted each inventoryItemId, send each
    // linked location its own stock — the same push an Inventory adjustment
    // makes, so stock at a location not linked to Shopify stays off it.
    // Legacy orgs were already seeded at the primary by productSet.
    if (warehousing) {
      await this.pushAvailability(orgId, product.variants.map((v) => v.id));
    }
    // Locations chosen before the product was ever on Shopify. The quantity
    // push above only stocks a location that holds something; this stocks the
    // empty ones the merchant ticked.
    await this.applyPendingLocationChanges(product, orgId, auth);

    this.logger.log(
      `Pushed CRM product "${product.title}" → Shopify product ${remoteProductId} (${product.variants.length} variants, ${product.images.length} images)`,
    );
  }

  /**
   * Build the ProductSetInput for a one-shot GraphQL product create. Handles
   * both single-variant (placeholder Title/Default Title option) and
   * multi-variant products.
   */
  private buildProductSetInput(
    product: {
      title: string;
      bodyHtml: string | null;
      vendor: string | null;
      productType: string | null;
      status: 'ACTIVE' | 'DRAFT' | 'ARCHIVED';
      tags: string[];
      options: Prisma.JsonValue;
      variants: Array<{
        price: any;
        sku: string | null;
        option1: string | null;
        option2: string | null;
        option3: string | null;
        compareAtPrice: any;
        requiresShipping: boolean;
        taxable: boolean;
        barcode: string | null;
        barcodeSource: string | null;
        weight: any;
        weightUnit: string | null;
        cost: any;
        hsCode: string | null;
        countryOfOrigin: string | null;
        inventoryQuantity: number;
        trackQuantity: boolean;
        continueSellingWhenOutOfStock: boolean;
      }>;
      images: Array<{ src: string; alt: string | null; position: number }>;
    },
    oversellGlobally: boolean,
    trackGlobally: boolean,
    pushGeneratedBarcodes: boolean,
    locationId: number | null,
    /**
     * Restates money in the destination store's currency — see
     * `priceConverter`. Passed in rather than resolved here because it needs an
     * async rate lookup and this builder is pure.
     */
    convertPrice: (value: Prisma.Decimal | number | string | null) => string | null,
  ): Record<string, unknown> {
    const optionNames = this.deriveOptionTypes(product);
    const hasRealOptions = optionNames.length > 0;
    // Shopify's placeholder for "no options" — mirrors what REST did
    // implicitly with option1: 'Default Title'.
    const effectiveOptions = hasRealOptions ? optionNames : ['Title'];
    const optionKeys = ['option1', 'option2', 'option3'] as const;

    const valuesForOption = (idx: number): string[] => {
      if (!hasRealOptions) return ['Default Title'];
      const distinct = new Set<string>();
      for (const v of product.variants) {
        const value = v[optionKeys[idx]];
        if (value) distinct.add(value);
      }
      return distinct.size > 0 ? [...distinct] : ['Default'];
    };

    const productOptions = effectiveOptions.map((name, i) => ({
      name,
      position: i + 1,
      values: valuesForOption(i).map((v) => ({ name: v })),
    }));

    const variants = product.variants.map((v) => ({
      optionValues: hasRealOptions
        ? effectiveOptions.map((name, i) => ({
            optionName: name,
            name: v[optionKeys[i]] ?? 'Default',
          }))
        : [{ optionName: 'Title', name: 'Default Title' }],
      // Money fields go through `convertPrice` — see `priceConverter`. Cost is
      // money too: leaving it unconverted would make every margin on the store
      // nonsense in the other direction.
      price: convertPrice(v.price)!,
      ...(v.compareAtPrice != null
        ? { compareAtPrice: convertPrice(v.compareAtPrice)! }
        : {}),
      ...(v.sku ? { sku: v.sku } : {}),
      ...(this.barcodeForPush(v, pushGeneratedBarcodes)),
      taxable: v.taxable,
      inventoryPolicy:
        oversellGlobally || v.continueSellingWhenOutOfStock ? 'CONTINUE' : 'DENY',
      inventoryItem: {
        tracked: trackGlobally || v.trackQuantity,
        requiresShipping: v.requiresShipping,
        ...(v.cost != null ? { cost: convertPrice(v.cost)! } : {}),
        ...(v.hsCode ? { harmonizedSystemCode: v.hsCode } : {}),
        ...(v.countryOfOrigin ? { countryCodeOfOrigin: v.countryOfOrigin } : {}),
        ...(v.weight
          ? {
              measurement: {
                weight: {
                  value: Number(v.weight),
                  unit: WEIGHT_UNIT_TO_GRAPHQL[v.weightUnit ?? ''] ?? 'KILOGRAMS',
                },
              },
            }
          : {}),
      },
      ...(locationId && v.inventoryQuantity > 0
        ? {
            inventoryQuantities: [
              {
                locationId: ShopifyGraphqlClient.toGid('Location', locationId),
                name: 'available',
                quantity: v.inventoryQuantity,
              },
            ],
          }
        : {}),
    }));

    return {
      title: product.title,
      ...(product.bodyHtml ? { descriptionHtml: sanitizeProductHtml(product.bodyHtml) } : {}),
      ...(product.vendor ? { vendor: product.vendor } : {}),
      ...(product.productType ? { productType: product.productType } : {}),
      status: product.status,
      tags: product.tags ?? [],
      productOptions,
      variants,
      ...(product.images.length > 0
        ? {
            files: product.images.map((img) => ({
              originalSource: img.src,
              ...(img.alt ? { alt: img.alt } : {}),
              contentType: 'IMAGE',
            })),
          }
        : {}),
    };
  }

  /**
   * Push CRM-side edits of an already-synced product back to Shopify (GraphQL):
   *   - productUpdate              — title / body / vendor / type / tags / status
   *   - productVariantsBulkCreate  — variants added locally (admin only)
   *   - productVariantsBulkUpdate  — pricing / sku / barcode / weight / policy /
   *                                  tracked / cost / HS code / country-of-origin
   *                                  (sku, cost, weight etc. live on inventoryItem)
   *   - inventorySetQuantities     — stock (available) per variant at the location
   *
   * Between productUpdate and the variant mutations, `reconcileProductOptions`
   * makes Shopify's option STRUCTURE match `Product.options` (create / add
   * values / delete / reorder) and writes Shopify's resulting per-variant
   * option assignment back to the CRM. Without that step a variant that names
   * a new option is rejected by productVariantsBulkCreate — and that rejection
   * used to be swallowed, so the product was stamped SYNCED with nothing
   * changed on Shopify. Every Shopify userError in this method now throws; the
   * processor records it as FAILED with the message.
   *
   * Vendors cannot add or restructure variants (enforced in the UI); they only
   * edit existing fields. Image changes on synced products are out of scope.
   */
  private async pushProductUpdate(
    product: {
      id: string;
      externalId: string;
      title: string;
      bodyHtml: string | null;
      vendor: string | null;
      productType: string | null;
      status: 'ACTIVE' | 'DRAFT' | 'ARCHIVED';
      tags: string[];
      options: Prisma.JsonValue;
      variants: Array<{
        id: string;
        externalId: string;
        inventoryItemId: string | null;
        title: string;
        option1: string | null;
        option2: string | null;
        option3: string | null;
        price: any;
        sku: string | null;
        compareAtPrice: any;
        barcode: string | null;
        barcodeSource: string | null;
        weight: any;
        weightUnit: string | null;
        cost: any;
        hsCode: string | null;
        countryOfOrigin: string | null;
        inventoryQuantity: number;
        trackQuantity: boolean;
        continueSellingWhenOutOfStock: boolean;
        requiresShipping: boolean;
        taxable: boolean;
      }>;
    },
    orgId: string,
    channelId: string,
    shopDomain: string,
    token: string,
    oversellGlobally: boolean,
    trackGlobally: boolean,
    pushGeneratedBarcodes: boolean,
    priority: Priority = Priority.NORMAL,
  ): Promise<void> {
    const auth: ShopifyAuthContext = { shopDomain, accessToken: token, channelId, priority };
    // The stock push below resolves its own target location(s) — per mapped
    // warehouse when the org runs multi-location, primary otherwise.
    const productGid = ShopifyGraphqlClient.toGid('Product', product.externalId);

    // Top-level product fields.
    const description = await this.descriptionUpdate(auth, productGid, product.bodyHtml);
    const updateRes = await this.graphql.request<ProductUpdatePushResponse>(
      auth,
      PRODUCT_UPDATE_MUTATION,
      {
        input: {
          id: productGid,
          title: product.title,
          ...description,
          vendor: product.vendor ?? null,
          productType: product.productType ?? null,
          status: product.status,
          tags: product.tags ?? [],
        },
      },
    );
    ShopifyGraphqlClient.throwIfUserErrors(
      updateRes.productUpdate?.userErrors,
      `productUpdate ${product.externalId}`,
    );

    // Option structure first: everything below names options by name, so
    // they must exist on Shopify before any variant is created. This may
    // rewrite option columns on existing rows and drop generated duplicates —
    // hence the reassignment.
    const reconciled = await this.reconcileProductOptions(auth, product, productGid);
    product.variants = reconciled.variants;
    const optionNames = reconciled.optionNames;

    type PushVariant = (typeof product.variants)[number];

    // Shared per-variant input — sku / cost / weight / HS code / country /
    // tracked all live on inventoryItem in the GraphQL bulk inputs.
    const sharedVariantInput = (v: PushVariant): Record<string, unknown> => ({
      price: v.price.toString(),
      compareAtPrice: v.compareAtPrice != null ? v.compareAtPrice.toString() : null,
      ...(this.barcodeForPush(v, pushGeneratedBarcodes)),
      taxable: v.taxable,
      inventoryPolicy:
        oversellGlobally || v.continueSellingWhenOutOfStock ? 'CONTINUE' : 'DENY',
      inventoryItem: {
        tracked: trackGlobally || v.trackQuantity,
        requiresShipping: v.requiresShipping,
        ...(v.sku ? { sku: v.sku } : {}),
        ...(v.cost != null ? { cost: Number(v.cost).toFixed(2) } : {}),
        ...(v.hsCode ? { harmonizedSystemCode: v.hsCode } : {}),
        ...(v.countryOfOrigin ? { countryCodeOfOrigin: v.countryOfOrigin } : {}),
        ...(v.weight
          ? {
              measurement: {
                weight: {
                  value: Number(v.weight),
                  unit: WEIGHT_UNIT_TO_GRAPHQL[v.weightUnit ?? ''] ?? 'KILOGRAMS',
                },
              },
            }
          : {}),
      },
    });

    const newLocal = product.variants.filter(
      (v) => !v.externalId || v.externalId.startsWith('manual_'),
    );
    const existing = product.variants.filter(
      (v) => v.externalId && !v.externalId.startsWith('manual_'),
    );

    // inventoryItemId per local variant id — sourced from the DB and topped up
    // from mutation responses; drives the stock push at the end.
    const inventoryItemIds = new Map<string, string>();
    for (const v of existing) {
      if (v.inventoryItemId) inventoryItemIds.set(v.id, v.inventoryItemId);
    }

    // Brand-new variants added locally (admin only — vendors can't add).
    // Errors are NOT caught here: a rejected create must fail the job so the
    // merchant sees "Sync failed" + Shopify's reason instead of a green badge.
    if (newLocal.length > 0) {
      const res = await this.graphql.request<ProductVariantsBulkCreateResponse>(
        auth,
        PRODUCT_VARIANTS_BULK_CREATE_MUTATION,
        {
          productId: productGid,
          variants: newLocal.map((v) => ({
            optionValues:
              optionNames.length > 0
                ? optionNames.map((name, i) => ({
                    optionName: name,
                    name: [v.option1, v.option2, v.option3][i] ?? 'Default',
                  }))
                : [{ optionName: 'Title', name: v.option1 ?? v.title ?? DEFAULT_VARIANT_TITLE }],
            ...sharedVariantInput(v),
          })),
        },
      );
      ShopifyGraphqlClient.throwIfUserErrors(
        res.productVariantsBulkCreate?.userErrors,
        `productVariantsBulkCreate ${product.externalId}`,
      );
      const created = res.productVariantsBulkCreate?.productVariants ?? [];
      for (let i = 0; i < newLocal.length && i < created.length; i++) {
        const rv = created[i];
        const invId = rv.inventoryItem
          ? ShopifyGraphqlClient.extractId(rv.inventoryItem.id)
          : null;
        await this.prisma.productVariant.update({
          where: { id: newLocal[i].id },
          data: {
            externalId: ShopifyGraphqlClient.extractId(rv.id),
            inventoryItemId: invId,
          },
        });
        if (invId) inventoryItemIds.set(newLocal[i].id, invId);
      }
    }

    // Existing variants — one bulk field-update call. Option assignment was
    // already settled by the reconcile above; this is fields only.
    if (existing.length > 0) {
      const res = await this.graphql.request<ProductVariantsBulkUpdateResponse>(
        auth,
        PRODUCT_VARIANTS_BULK_UPDATE_MUTATION,
        {
          productId: productGid,
          variants: existing.map((v) => ({
            id: ShopifyGraphqlClient.toGid('ProductVariant', v.externalId),
            ...sharedVariantInput(v),
          })),
        },
      );
      ShopifyGraphqlClient.throwIfUserErrors(
        res.productVariantsBulkUpdate?.userErrors,
        `productVariantsBulkUpdate ${product.externalId}`,
      );
      // Backfill inventoryItemIds from the response for variants where older
      // pulls didn't persist them.
      const returned = res.productVariantsBulkUpdate?.productVariants ?? [];
      const byExternalId = new Map(
        returned.map((rv) => [ShopifyGraphqlClient.extractId(rv.id), rv]),
      );
      for (const v of existing) {
        if (inventoryItemIds.has(v.id)) continue;
        const rv = byExternalId.get(v.externalId);
        const invId = rv?.inventoryItem
          ? ShopifyGraphqlClient.extractId(rv.inventoryItem.id)
          : null;
        if (invId) {
          inventoryItemIds.set(v.id, invId);
          await this.prisma.productVariant.update({
            where: { id: v.id },
            data: { inventoryItemId: invId },
          });
        }
      }
    }

    // Push current stock (available) — one mutation for every tracked variant,
    // at every mapped location when the org runs multi-location warehouses,
    // otherwise at the primary location as before.
    const tracked = product.variants.filter((v) => trackGlobally || v.trackQuantity);
    if (tracked.length > 0) {
      const invIdByVariant = await this.resolveInventoryItemIds(
        auth,
        tracked.map((v) => ({
          id: v.id,
          externalId: v.externalId,
          inventoryItemId: inventoryItemIds.get(v.id) ?? null,
        })),
      );
      const quantities = await this.buildAvailabilityQuantities(
        orgId,
        channelId,
        shopDomain,
        token,
        tracked,
        invIdByVariant,
      );
      if (quantities.length > 0) {
        await this.setInventoryQuantities(auth, quantities);
      }
    }
  }

  /**
   * Apply the location changes made in the CRM's "Edit locations" dialog to
   * Shopify — stock a variant at a location, or stop stocking it there — and
   * forget each one once Shopify agrees with it.
   *
   * Only explicit edits are applied; see pending-location-changes.ts for why
   * the two sides are never simply diffed.
   *
   * Shopify can refuse a removal (the location is the variant's only one, or
   * it has committed stock). A refused change stays pending and the push
   * fails with Shopify's reason, so the merchant sees why rather than a
   * product that claims to be synced.
   */
  private async applyPendingLocationChanges(
    product: { id: string; metadata: Prisma.JsonValue | null },
    orgId: string,
    auth: ShopifyAuthContext,
  ): Promise<void> {
    const pendingChanges = readPendingLocationChanges(product.metadata);
    if (pendingChanges.length === 0) return;

    // Re-read rather than trust the caller's copy: on a first push the
    // variants were loaded before Shopify assigned their ids.
    const variants = await this.prisma.productVariant.findMany({
      where: { productId: product.id, organizationId: orgId },
      select: { id: true, externalId: true, inventoryItemId: true },
    });
    const inventoryItemIdByVariant = await this.resolveInventoryItemIds(auth, variants);

    const changeKey = (change: PendingLocationChange) =>
      `${change.variantId}:${change.warehouseId}:${change.action}`;
    const settledChangeKeys = new Set<string>();
    const refusalMessages: string[] = [];

    for (const change of pendingChanges) {
      try {
        const refusalMessage = await this.applyLocationChange(
          change,
          inventoryItemIdByVariant.get(change.variantId),
          auth,
        );
        if (refusalMessage) refusalMessages.push(refusalMessage);
        else settledChangeKeys.add(changeKey(change));
      } catch (err) {
        refusalMessages.push(err instanceof Error ? err.message : String(err));
      }
    }

    // Drop only what was settled above. Anything else — a refusal, or a change
    // the merchant made while this push was running — stays for the next one.
    const stillPending = await this.prisma.$transaction((tx) =>
      mutatePendingLocationChanges(tx, product.id, orgId, (currentChanges) =>
        currentChanges.filter((change) => !settledChangeKeys.has(changeKey(change))),
      ),
    );

    if (refusalMessages.length > 0) {
      throw new Error(
        `Shopify did not accept ${refusalMessages.length} location change(s): ` +
        [...new Set(refusalMessages)].join('; '),
      );
    }
    if (stillPending.length > 0) {
      // recordProductSuccess would stamp SYNCED over a product that still has
      // changes waiting; failing here lets the retry pick them up.
      throw new Error('Locations were changed while this sync was running. Sync again to apply them.');
    }
  }

  /** One pending change. Returns Shopify's refusal, or null once it is settled. */
  private async applyLocationChange(
    change: PendingLocationChange,
    inventoryItemId: string | undefined,
    auth: ShopifyAuthContext,
  ): Promise<string | null> {
    const crmStockRow = await this.prisma.stockLevel.findFirst({
      where: { variantId: change.variantId, warehouseId: change.warehouseId, locationId: null },
      select: { id: true, available: true, reserved: true, qc: true, damaged: true },
    });
    const crmHoldsStock =
      !!crmStockRow &&
      (crmStockRow.available !== 0 ||
        crmStockRow.reserved !== 0 ||
        crmStockRow.qc !== 0 ||
        crmStockRow.damaged !== 0);

    // The CRM has moved on since this was recorded: nothing left to do.
    if (change.action === 'add' && !crmStockRow) return null;
    if (change.action === 'remove' && crmHoldsStock) return null;
    // Variant deleted, or not on Shopify: nothing there to change.
    if (!inventoryItemId) return null;

    const inventoryItemGid = ShopifyGraphqlClient.toGid('InventoryItem', inventoryItemId);
    const locationGid = ShopifyGraphqlClient.toGid('Location', change.shopifyLocationId);
    const levelLookup = await this.graphql.request<InventoryLevelAtLocationResponse>(
      auth,
      INVENTORY_LEVEL_AT_LOCATION_QUERY,
      { inventoryItemId: inventoryItemGid, locationId: locationGid },
    );
    const shopifyLevel = levelLookup.inventoryItem?.inventoryLevel ?? null;

    if (change.action === 'add') {
      // Already stocked there — and activating again with a quantity is an
      // error on Shopify's side, so do not send it.
      if (shopifyLevel) return null;
      const activation = await this.graphql.request<InventoryActivateResponse>(
        auth,
        INVENTORY_ACTIVATE_MUTATION,
        {
          inventoryItemId: inventoryItemGid,
          locationId: locationGid,
          available: Math.max(crmStockRow!.available, 0),
        },
      );
      const activationErrors = activation.inventoryActivate?.userErrors ?? [];
      if (activationErrors.length > 0 || !activation.inventoryActivate?.inventoryLevel) {
        return (
          activationErrors.map((e) => e.message).join('; ') ||
          'Shopify did not stock the item at the location.'
        );
      }
      this.logger.log(
        `Activated inventory item ${inventoryItemId} at location ${change.shopifyLocationId}`,
      );
      return null;
    }

    if (shopifyLevel) {
      // Stock arrived on Shopify after the location was unticked here.
      // Deactivating would discard it, and Shopify is the authority on its
      // own quantities — so the removal is dropped and the next pull brings
      // the location, with that stock, back into the CRM.
      const quantityHeldOnShopify = shopifyLevel.quantities.find((q) => q.quantity !== 0);
      if (quantityHeldOnShopify) {
        this.logger.warn(
          `Not removing inventory item ${inventoryItemId} from location ${change.shopifyLocationId}: ` +
          `Shopify holds ${quantityHeldOnShopify.quantity} ${quantityHeldOnShopify.name} there`,
        );
        return null;
      }
      const deactivation = await this.graphql.request<InventoryDeactivateResponse>(
        auth,
        INVENTORY_DEACTIVATE_MUTATION,
        { inventoryLevelId: shopifyLevel.id },
      );
      const deactivationErrors = deactivation.inventoryDeactivate?.userErrors ?? [];
      if (deactivationErrors.length > 0) {
        return deactivationErrors.map((e) => e.message).join('; ');
      }
      this.logger.log(
        `Deactivated inventory item ${inventoryItemId} at location ${change.shopifyLocationId}`,
      );
    }

    // A pull between the edit and this push puts the empty row back, because
    // Shopify still stocked the item then. It no longer does.
    if (crmStockRow) {
      await this.prisma.stockLevel.deleteMany({
        where: { id: crmStockRow.id, available: 0, reserved: 0, qc: 0, damaged: 0 },
      });
    }
    return null;
  }

  /**
   * Push the current sellable quantity (variant.inventoryQuantity — for
   * warehousing orgs the SUM of StockLevel.available) for specific variants to
   * the primary Shopify location. Runs as a `push-availability` queue job
   * after CRM-origin stock operations (adjustment, enable-seed, receipt,
   * return restock). Variants that never existed on Shopify (manual_ external
   * ids without an inventory item) are skipped — nothing to sync.
   */
  async pushAvailability(
    orgId: string,
    variantIds: string[],
    priority: Priority = Priority.NORMAL,
    warehouseId?: string,
  ): Promise<void> {
    if (variantIds.length === 0) return;
    const shopify = await this.findShopifyChannel(orgId);
    if (!shopify || shopify.status !== ChannelStatus.CONNECTED) {
      this.logger.log(
        `Skipping availability push for org ${orgId}: no connected Shopify channel`,
      );
      return;
    }
    const { token, shopDomain } = await this.shopifyOAuth.getAccessToken(shopify.id);
    const auth: ShopifyAuthContext = {
      shopDomain,
      accessToken: token,
      channelId: shopify.id,
      priority,
    };

    const variants = await this.prisma.productVariant.findMany({
      where: {
        id: { in: variantIds },
        organizationId: orgId,
        product: { deletedAt: null },
      },
      select: {
        id: true,
        externalId: true,
        inventoryItemId: true,
        inventoryQuantity: true,
      },
    });
    if (variants.length === 0) return;

    const invIdByVariant = await this.resolveInventoryItemIds(auth, variants);
    const quantities = await this.buildAvailabilityQuantities(
      orgId,
      shopify.id,
      shopDomain,
      token,
      variants,
      invIdByVariant,
      warehouseId,
    );

    if (quantities.length > 0) {
      await this.setInventoryQuantities(auth, quantities);
    }
  }

  /**
   * Send one location's stock to the Shopify location it is linked to, for
   * every tracked variant on Shopify — "keep Collabo's counts" when a location
   * that already holds stock is linked. A variant the location holds no row
   * for is sent as 0: that is Collabo's count there.
   */
  async pushWarehouseStock(
    orgId: string,
    warehouseId: string,
    priority: Priority = Priority.NORMAL,
  ): Promise<void> {
    const warehouse = await this.prisma.warehouse.findFirst({
      where: { id: warehouseId, organizationId: orgId },
      select: { shopifyLocationId: true },
    });
    if (!warehouse?.shopifyLocationId) return;
    // A location holding nothing has no counts worth keeping; sending its
    // zeros would wipe the Shopify location's stock instead.
    const holdsStock = await this.prisma.stockLevel.findFirst({
      where: {
        warehouseId,
        OR: [{ available: { not: 0 } }, { reserved: { not: 0 } }, { qc: { not: 0 } }, { damaged: { not: 0 } }],
      },
      select: { id: true },
    });
    if (!holdsStock) {
      this.logger.log(`Location ${warehouseId} holds no stock; keeping Shopify's counts instead.`);
      return;
    }
    const shopify = await this.findShopifyChannel(orgId);
    if (!shopify || shopify.status !== ChannelStatus.CONNECTED) return;
    const { token, shopDomain } = await this.shopifyOAuth.getAccessToken(shopify.id);
    const auth: ShopifyAuthContext = { shopDomain, accessToken: token, channelId: shopify.id, priority };
    const locationId = ShopifyGraphqlClient.toGid('Location', warehouse.shopifyLocationId);

    // Shopify keeps no count for an untracked item, so there is none to set.
    const trackGlobally = (await this.orgSettings.getProductSettings(orgId)).trackQuantityGlobally === true;
    // inventorySetQuantities takes at most 250 writes per call.
    const BATCH = 200;
    let cursor: string | undefined;
    let sent = 0;
    for (;;) {
      const variants = await this.prisma.productVariant.findMany({
        where: {
          organizationId: orgId,
          inventoryItemId: { not: null },
          ...(trackGlobally ? {} : { trackQuantity: true }),
          product: { deletedAt: null },
        },
        orderBy: { id: 'asc' },
        take: BATCH,
        ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
        select: { id: true, inventoryItemId: true },
      });
      if (variants.length === 0) break;
      const levels = await this.prisma.stockLevel.findMany({
        where: { warehouseId, locationId: null, variantId: { in: variants.map((v) => v.id) } },
        select: { variantId: true, available: true },
      });
      const available = new Map(levels.map((l) => [l.variantId, l.available]));
      // Strict: the pull that follows overwrites with Shopify's figures, so a
      // write that did not land must fail the job before that pull runs.
      await this.setInventoryQuantities(
        auth,
        variants.map((v) => ({
          inventoryItemId: ShopifyGraphqlClient.toGid('InventoryItem', v.inventoryItemId as string),
          locationId,
          quantity: available.get(v.id) ?? 0,
        })),
        { strict: true },
      );
      sent += variants.length;
      cursor = variants[variants.length - 1].id;
    }
    this.logger.log(
      `Sent ${sent} stock figure(s) of location ${warehouseId} to Shopify location ${warehouse.shopifyLocationId} (org ${orgId})`,
    );
  }

  /**
   * Inventory item ids for a set of variants, backfilling from Shopify for the
   * ones older pulls never persisted. Variants with no id (never pushed, or
   * `manual_` locals) are simply absent from the map.
   */
  private async resolveInventoryItemIds(
    auth: ShopifyAuthContext,
    variants: Array<{ id: string; externalId: string | null; inventoryItemId: string | null }>,
  ): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const v of variants) {
      let invId = v.inventoryItemId;
      if (!invId && v.externalId && !v.externalId.startsWith('manual_')) {
        invId = await this.backfillInventoryItemId(auth, v.id, v.externalId);
      }
      if (invId) out.set(v.id, invId);
    }
    return out;
  }

  /**
   * One `{ inventoryItem, location, quantity }` triple per mapped warehouse.
   *
   * **Warehousing is the switch**, not "does this org have mapped warehouses".
   * The latter is a proxy that reads the wrong thing: a stray warehouse row —
   * which the locations sync could once create for a legacy org — flipped this
   * into per-warehouse mode, where a legacy org has no stock_levels at all, so
   * it emitted nothing and stock sync stopped silently (no mutation, hence no
   * error). Testing the flag directly makes that unrepresentable.
   *
   *  - **Warehousing on, with mapped warehouses** → push each warehouse's own
   *    `available` to the location it mirrors. Pushing the org-wide total to
   *    the primary (as this did originally) left other locations untouched, so
   *    Shopify's displayed total became our number PLUS whatever they held.
   *  - **Warehousing on, nothing linked** → nothing. A Shopify location's
   *    stock syncs only once the merchant has decided what it shares stock
   *    with; until then it is Shopify's alone.
   *  - **Legacy orgs** → the previous behaviour exactly: the cached quantity
   *    at the primary location.
   *
   * `onlyWarehouseId` narrows the push to one location — a sale or restock
   * there says nothing new about the others.
   *
   * A variant with no stock row *at a mapped warehouse* emits nothing for that
   * location — symmetric with the pull, which treats an absent inventory level
   * as "not stocked here" rather than as zero. But a variant with no stock row
   * at ALL is not covered by the bucket model (created after the enable seed,
   * or trackQuantity:false so never seeded), and falls back to the primary
   * location — when that location is linked — so it keeps syncing rather than
   * silently dropping out.
   */
  private async buildAvailabilityQuantities(
    orgId: string,
    channelId: string,
    shopDomain: string,
    token: string,
    variants: Array<{ id: string; inventoryQuantity: number }>,
    invIdByVariant: Map<string, string>,
    onlyWarehouseId?: string,
  ): Promise<Array<{ inventoryItemId: string; locationId: string; quantity: number }>> {
    // The pre-multi-location behaviour, kept as a named helper because two
    // callers need it: whole-org fallback, and per-variant fallback below.
    const pushAtPrimary = async (subset: typeof variants) => {
      if (subset.length === 0) return [];
      const locationId = await this.resolveLocationId(channelId, shopDomain, token);
      if (!locationId) {
        this.logger.warn(
          `Skipping availability push for org ${orgId}: no resolvable Shopify location`,
        );
        return [];
      }
      return subset.flatMap((v) => {
        const invId = invIdByVariant.get(v.id);
        if (!invId) return [];
        return [
          {
            inventoryItemId: ShopifyGraphqlClient.toGid('InventoryItem', invId),
            locationId: ShopifyGraphqlClient.toGid('Location', locationId),
            quantity: v.inventoryQuantity,
          },
        ];
      });
    };

    const warehousing = await this.inventoryLedger.isWarehousingEnabled(orgId);
    if (!warehousing) return pushAtPrimary(variants);
    const mapped = await this.prisma.warehouse.findMany({
      where: {
        organizationId: orgId,
        shopifyLocationId: { not: null },
        isActive: true,
        ...(onlyWarehouseId ? { id: onlyWarehouseId } : {}),
      },
      select: { id: true, shopifyLocationId: true },
    });

    if (mapped.length === 0) return [];

    const locationByWarehouse = new Map(
      mapped.map((w) => [w.id, w.shopifyLocationId as string]),
    );
    const levels = await this.prisma.stockLevel.findMany({
      where: {
        variantId: { in: variants.map((v) => v.id) },
        warehouseId: { in: mapped.map((w) => w.id) },
        locationId: null,
      },
      select: { variantId: true, warehouseId: true, available: true },
    });

    const perLocation = levels.flatMap((level) => {
      const invId = invIdByVariant.get(level.variantId);
      const shopifyLocationId = locationByWarehouse.get(level.warehouseId);
      if (!invId || !shopifyLocationId) return [];
      return [
        {
          inventoryItemId: ShopifyGraphqlClient.toGid('InventoryItem', invId),
          locationId: ShopifyGraphqlClient.toGid('Location', shopifyLocationId),
          quantity: level.available,
        },
      ];
    });

    // A variant with NO stock row anywhere is outside the bucket model — it
    // was created after the enable seed, or has trackQuantity:false so the
    // seed skipped it. It used to push its cached quantity; without this it
    // would silently stop syncing the moment warehousing was switched on.
    //
    // "Anywhere" has to mean anywhere. Testing only the mapped rows read above
    // also caught a variant stocked solely at CRM-only (or deactivated)
    // locations, and wrote its org-wide total onto the primary Shopify
    // location — stock that is not there. Once "Edit locations" could take a
    // variant out of its last Shopify location, every sync of it did that.
    if (onlyWarehouseId) return perLocation;
    const variantsStockedAnywhere = await this.prisma.stockLevel.findMany({
      where: { variantId: { in: variants.map((v) => v.id) } },
      select: { variantId: true },
      distinct: ['variantId'],
    });
    const covered = new Set(variantsStockedAnywhere.map((level) => level.variantId));
    const uncovered = variants.filter((v) => !covered.has(v.id));
    if (uncovered.length > 0) {
      const primary = await this.resolveLocationId(channelId, shopDomain, token);
      if (primary && mapped.some((w) => w.shopifyLocationId === String(primary))) {
        perLocation.push(...(await pushAtPrimary(uncovered)));
      }
    }

    return perLocation;
  }

  /**
   * Set absolute available quantities in one mutation. Best-effort — a
   * failure is logged and never aborts the push.
   *
   * A write to a location the item is not stocked at is rejected by Shopify,
   * and the CRM stocks it there the moment a mapped warehouse holds a row for
   * it. So on ITEM_NOT_STOCKED_AT_LOCATION the pair is activated at that
   * location (with its quantity, in the same call) and the rest re-sent once.
   * A zero for an unstocked pair is dropped instead: "not stocked" already
   * reads as zero, and activating would plant empty levels at every location.
   */
  private async setInventoryQuantities(
    auth: ShopifyAuthContext,
    quantities: Array<{ inventoryItemId: string; locationId: string; quantity: number }>,
    // Throw instead of logging — for a caller whose next step must not run
    // unless every write landed. A rate limit then reaches the processor too.
    { strict = false }: { strict?: boolean } = {},
  ): Promise<void> {
    try {
      let errors = await this.sendInventoryQuantities(auth, quantities);

      const unstocked = errors.filter(isNotStockedError);
      if (unstocked.length > 0) {
        // Shopify reports the offending write as field ['input','quantities','<i>',…].
        // If any index is unreadable, treat every write as a candidate —
        // activating an already-stocked pair is a no-op.
        const indexes = unstocked.map((e) => Number(e.field?.[2]));
        const precise = indexes.every((i) => Number.isInteger(i) && quantities[i]);
        const candidates = precise ? new Set(indexes) : new Set(quantities.map((_, i) => i));

        const handled = new Set<number>();
        for (const i of candidates) {
          const q = quantities[i];
          // Only a write KNOWN to be unstocked may be dropped as zero; in the
          // imprecise case a zero may be a real write to a stocked location.
          if (q.quantity <= 0) {
            if (precise) handled.add(i);
            continue;
          }
          if (await this.activateInventoryAt(auth, q)) handled.add(i);
        }

        const remaining = quantities.filter((_, i) => !handled.has(i));
        errors = remaining.length > 0
          ? await this.sendInventoryQuantities(auth, remaining)
          : [];
        quantities = remaining;
      }

      if (errors.length > 0) {
        // Logged at ERROR, not WARN: a rejected push leaves Shopify holding a
        // number the CRM believes it changed, and the two only reconverge on
        // the next pull. The most common cause is an inventory item that is
        // not stocked at the target location, so the location list is named
        // here — that is the detail that makes it diagnosable, and it used to
        // be absent entirely.
        const locations = [...new Set(quantities.map((q) => q.locationId))].join(', ');
        const message =
          `inventorySetQuantities rejected ${errors.length} of ${quantities.length} quantity write(s) ` +
          `across location(s) ${locations}: ${errors.map((e) => e.message).join('; ')}`;
        if (strict) throw new Error(message);
        this.logger.error(message);
      } else {
        this.logger.log(`Inventory set for ${quantities.length} variant/location pair(s)`);
      }
    } catch (err) {
      if (strict) throw err;
      this.logger.error(
        `Inventory update failed for ${quantities.length} quantity write(s): ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  /** Retry the exact location move. Never overwrite a newer online stock count. */
  async pushPosStock(orgId: string, orderId: string, priority: Priority) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, organizationId: orgId, posSale: true, deletedAt: null },
      select: { metadata: true, cancelledAt: true },
    });
    type Movement = { variantId: string; before: number; after: number };
    type Pending = { warehouseId: string; shopifyLocationId: string; moves: Movement[] };
    const pending = (order?.metadata as { posStockPending?: Pending } | null)?.posStockPending;
    if (!pending || order?.cancelledAt) return;
    const [shopify, warehouse] = await Promise.all([
      this.findShopifyChannel(orgId),
      this.prisma.warehouse.findFirst({
        where: { id: pending.warehouseId, organizationId: orgId, isActive: true },
        select: { shopifyLocationId: true },
      }),
    ]);
    if (shopify?.status !== ChannelStatus.CONNECTED || warehouse?.shopifyLocationId !== pending.shopifyLocationId) {
      throw new Error('POS stock pending. Check Shopify and location mapping.');
    }
    const { token, shopDomain } = await this.shopifyOAuth.getAccessToken(shopify.id);
    const auth = { shopDomain, accessToken: token, channelId: shopify.id, priority };
    const variants = await this.prisma.productVariant.findMany({
      where: { id: { in: pending.moves.map(m => m.variantId) }, organizationId: orgId, product: { deletedAt: null } },
      select: { id: true, externalId: true, inventoryItemId: true },
    });
    const ids = await this.resolveInventoryItemIds(auth, variants);
    const quantities = pending.moves.map(m => {
      const invId = ids.get(m.variantId);
      if (!invId) throw new Error('POS stock pending. Match the variant to Shopify.');
      return {
        inventoryItemId: ShopifyGraphqlClient.toGid('InventoryItem', invId),
        locationId: ShopifyGraphqlClient.toGid('Location', pending.shopifyLocationId),
        changeFromQuantity: m.before, quantity: m.after,
      };
    });
    const response = await this.graphql.request<InventorySetQuantitiesResponse>(
      auth, `mutation PosStock($input: InventorySetQuantitiesInput!, $key: String!) {
        inventorySetQuantities(input: $input) @idempotent(key: $key) {
          inventoryAdjustmentGroup { createdAt }
          userErrors { field message code }
        }
      }`,
      { input: { name: 'available', reason: 'correction', quantities }, key: 'pos-stock-' + orderId },
    );
    const result = response.inventorySetQuantities;
    if (!result?.inventoryAdjustmentGroup || result.userErrors.length) {
      throw new Error('POS stock pending. Reconcile Shopify quantities before retrying. ' +
        (result?.userErrors ?? []).map(e => e.message).join(', '));
    }
    await mergeJsonMetadata(this.prisma, 'orders', orderId, orgId, {
      posStockPending: null, shopifyStockPushed: true, posStockConfirmedAt: result.inventoryAdjustmentGroup.createdAt,
    }, Prisma.sql`AND "cancelled_at" IS NULL`);
  }

  private async sendInventoryQuantities(
    auth: ShopifyAuthContext,
    quantities: Array<{ inventoryItemId: string; locationId: string; quantity: number }>,
  ): Promise<ShopifyUserError[]> {
    const res = await this.graphql.request<InventorySetQuantitiesResponse>(
      auth,
      INVENTORY_SET_QUANTITIES_MUTATION,
      {
        input: {
          name: 'available',
          reason: 'correction',
          ignoreCompareQuantity: true,
          quantities,
        },
      },
    );
    return res.inventorySetQuantities?.userErrors ?? [];
  }

  /** Stock an item at a location with its available quantity. True on success. */
  private async activateInventoryAt(
    auth: ShopifyAuthContext,
    q: { inventoryItemId: string; locationId: string; quantity: number },
  ): Promise<boolean> {
    const res = await this.graphql.request<InventoryActivateResponse>(
      auth,
      INVENTORY_ACTIVATE_MUTATION,
      { inventoryItemId: q.inventoryItemId, locationId: q.locationId, available: q.quantity },
    );
    const errors = res.inventoryActivate?.userErrors ?? [];
    if (errors.length > 0 || !res.inventoryActivate?.inventoryLevel) {
      this.logger.warn(
        `inventoryActivate failed for ${q.inventoryItemId} at ${q.locationId}: ` +
        (errors.map((e) => e.message).join('; ') || 'no inventory level returned'),
      );
      return false;
    }
    this.logger.log(
      `Activated ${q.inventoryItemId} at ${q.locationId} with available=${q.quantity}`,
    );
    return true;
  }

  /**
   * A function that restates a catalogue price in the destination store's
   * currency, or the identity when no conversion is needed.
   *
   * Pushing a product REBADGES it onto the destination channel (see the
   * rebadge transaction in `pushProduct`), so after the push its price is read
   * in that store's currency. Sending the number unchanged therefore does not
   * mislabel the price, it re-denominates it — a ₹120 counter-sale product
   * became a $120 listing.
   *
   * Unlike an order's rate, this is deliberately TODAY's rate and is not
   * stored: a catalogue price is a live figure being set now, not an
   * accounting fact being recorded about the past.
   *
   * Fails the push when a conversion is needed but the rate cannot be reached.
   * Publishing a wrong price to a live storefront is worse than not publishing.
   */
  private async priceConverter(
    product: { channel: { currency: string | null } | null; organizationId: string },
    shopify: { id: string; currency: string | null },
    token: string,
    shopDomain: string,
  ): Promise<(value: Prisma.Decimal | number | string | null) => string | null> {
    const identity = (value: Prisma.Decimal | number | string | null) =>
      value === null || value === undefined ? null : String(value);

    const target = await this.destinationCurrency(shopify, token, shopDomain);

    // The product's own channel says what its prices are denominated in; a
    // CRM-native product has none, and is priced in the org's currency — the
    // same rule `OrderService` applies to a counter sale.
    const org = await this.prisma.organization.findUnique({
      where: { id: product.organizationId },
      select: { currency: true },
    });
    const source = (product.channel?.currency ?? org?.currency ?? '').toUpperCase();

    // Unknown on either side means there is no pair to convert — pushing
    // unchanged is the only honest option, and is what already happens today.
    if (!target || !source || source === target) return identity;

    const rate = await this.fx.getRate(source, target, new Date());
    if (rate == null) {
      throw new Error(
        `Cannot push: ${source}→${target} exchange rate unavailable, and sending ` +
          `${source} prices to a ${target} store would publish wrong prices.`,
      );
    }

    this.logger.log(
      `Converting catalogue prices ${source}→${target} at ${rate} for push to ${shopDomain}`,
    );

    return (value) => {
      if (value === null || value === undefined) return null;
      const num = Number(value);
      if (!Number.isFinite(num)) return null;
      // 2dp is what Shopify stores for every currency this app serves.
      return (num * rate).toFixed(2);
    };
  }

  /**
   * The currency a Shopify store prices in.
   *
   * Prefers the value already learned from that store's orders, and otherwise
   * asks Shopify directly — a store that has never synced an order still has a
   * currency, and guessing it would be exactly the mistake this fixes. The
   * answer is cached back onto the channel so later pushes skip the call.
   */
  private async destinationCurrency(
    shopify: { id: string; currency: string | null },
    token: string,
    shopDomain: string,
  ): Promise<string | null> {
    if (shopify.currency) return shopify.currency.toUpperCase();

    try {
      const res = await this.graphql.request<ShopInfoResponse>(
        { shopDomain, accessToken: token },
        SHOP_INFO_QUERY,
      );
      const code = res?.shop?.currencyCode?.toUpperCase() ?? null;
      if (code) {
        // `currency: null` in the where clause keeps this fill-once: a store's
        // currency should not silently change under a running catalogue.
        await this.prisma.channel.updateMany({
          where: { id: shopify.id, currency: null },
          data: { currency: code },
        });
      }
      return code;
    } catch (err) {
      this.logger.warn(
        `Could not read shop currency for ${shopDomain}: ${(err as Error).message}`,
      );
      return null;
    }
  }

  /** Older product pulls didn't persist inventory_item_id. Fetch it from
   *  Shopify for an existing variant and cache it locally so inventory can be
   *  pushed. Best-effort → null on failure. */
  private async backfillInventoryItemId(
    auth: ShopifyAuthContext,
    variantId: string,
    variantExternalId: string,
  ): Promise<string | null> {
    try {
      const res = await this.graphql.request<VariantInventoryItemResponse>(
        auth,
        VARIANT_INVENTORY_ITEM_QUERY,
        { id: ShopifyGraphqlClient.toGid('ProductVariant', variantExternalId) },
      );
      const invGid = res.productVariant?.inventoryItem?.id;
      if (!invGid) return null;
      const invId = ShopifyGraphqlClient.extractId(invGid);
      await this.prisma.productVariant.update({
        where: { id: variantId },
        data: { inventoryItemId: invId },
      });
      return invId;
    } catch (err) {
      this.logger.warn(
        `Failed to resolve inventory_item_id for variant ${variantExternalId}: ${err}`,
      );
      return null;
    }
  }

  /**
   * The `descriptionHtml` part of a productUpdate: the stored description,
   * sanitised, or nothing when that is only the sanitised form of what
   * Shopify already holds.
   *
   * Descriptions pulled from Shopify are stored sanitised, so a push for an
   * unrelated edit (a price, say) would otherwise strip whatever markup the
   * merchant added in Shopify Admin, such as an embedded video.
   */
  private async descriptionUpdate(
    auth: ShopifyAuthContext,
    productGid: string,
    bodyHtml: string | null,
  ): Promise<{ descriptionHtml?: string | null }> {
    const local = bodyHtml == null ? null : sanitizeProductHtml(bodyHtml);
    const res = await this.graphql.request<ProductDescriptionResponse>(
      auth,
      PRODUCT_DESCRIPTION_QUERY,
      { id: productGid },
    );
    const remote = res.product?.descriptionHtml ?? '';
    if (sanitizeProductHtml(remote) === (local ?? '')) return {};
    return { descriptionHtml: local };
  }

  /**
   * Make Shopify's option structure match `Product.options`, then bring the
   * CRM's per-variant option columns in line with what Shopify did about it.
   *
   * Runs before any variant mutation on the update path, because those name
   * options by name and Shopify rejects a variant naming an option it does not
   * have. Mutations run in the order delete → create → add values → reorder,
   * each one failing the push on a userError.
   *
   * Returns the option names (in slot order) the variant mutations must use,
   * and the variant list the rest of the push should work from: option
   * columns of existing rows updated to Shopify's assignment, and generated
   * `manual_` rows that now duplicate an existing combination removed.
   */
  private async reconcileProductOptions<V extends OptionCarryingVariant>(
    auth: ShopifyAuthContext,
    product: {
      id: string;
      externalId: string;
      options: Prisma.JsonValue;
      variants: V[];
    },
    productGid: string,
  ): Promise<{ optionNames: string[]; variants: V[] }> {
    const snapshot = await this.graphql.request<ProductOptionsQueryResponse>(
      auth,
      PRODUCT_OPTIONS_QUERY,
      { id: productGid },
    );
    if (!snapshot.product) {
      throw new Error(
        `Shopify product ${product.externalId} no longer exists — cannot push local edits`,
      );
    }
    let remoteOptions: ShopifyLiveOption[] = withAllOptionValues(snapshot.product.options);
    let remoteVariants: ShopifyLiveVariantOptions[] = snapshot.product.variants.nodes;
    const adopt = (
      p:
        | { options: ShopifyLiveOption[]; variants: { nodes: ShopifyLiveVariantOptions[] } }
        | null
        | undefined,
    ) => {
      if (!p) return;
      remoteOptions = withAllOptionValues(p.options);
      remoteVariants = p.variants.nodes;
    };

    const local = this.localOptionsForPush(product, remoteOptions);
    const plan = planOptionReconcile(local, remoteOptions);
    const ctx = `product ${product.externalId}`;

    if (!isNoopPlan(plan)) {
      if (plan.toDelete.length > 0) {
        const res = await this.graphql.request<ProductOptionsDeleteResponse>(
          auth,
          PRODUCT_OPTIONS_DELETE_MUTATION,
          { productId: productGid, options: plan.toDelete, strategy: 'POSITION' },
        );
        ShopifyGraphqlClient.throwIfUserErrors(
          res.productOptionsDelete?.userErrors,
          `productOptionsDelete ${ctx}`,
        );
        adopt(res.productOptionsDelete?.product);
        this.logger.log(`Deleted ${plan.toDelete.length} option(s) on ${ctx}.`);
      }

      if (plan.toCreate.length > 0) {
        const res = await this.graphql.request<ProductOptionsCreateResponse>(
          auth,
          PRODUCT_OPTIONS_CREATE_MUTATION,
          { productId: productGid, options: plan.toCreate, variantStrategy: 'LEAVE_AS_IS' },
        );
        ShopifyGraphqlClient.throwIfUserErrors(
          res.productOptionsCreate?.userErrors,
          `productOptionsCreate ${ctx}`,
        );
        adopt(res.productOptionsCreate?.product);
        this.logger.log(
          `Created option(s) ${plan.toCreate.map((o) => `"${o.name}"`).join(', ')} on ${ctx}.`,
        );

        // Shopify replaces the Title/Default Title placeholder when a real
        // option arrives. If it survived anyway, remove it: DEFAULT strategy
        // suffices for a one-value option, and the pre-existing variant
        // already carries the new options' first values so nothing dangles.
        const leftover = remoteOptions.find(
          (o) =>
            o.name === 'Title' &&
            o.values.length === 1 &&
            o.values[0] === DEFAULT_VARIANT_TITLE &&
            !local.some((l) => l.name === 'Title'),
        );
        if (leftover) {
          const sweep = await this.graphql.request<ProductOptionsDeleteResponse>(
            auth,
            PRODUCT_OPTIONS_DELETE_MUTATION,
            { productId: productGid, options: [leftover.id], strategy: 'DEFAULT' },
          );
          ShopifyGraphqlClient.throwIfUserErrors(
            sweep.productOptionsDelete?.userErrors,
            `productOptionsDelete (Title placeholder) ${ctx}`,
          );
          adopt(sweep.productOptionsDelete?.product);
        }
      }

      for (const add of plan.valuesToAdd) {
        const res = await this.graphql.request<ProductOptionUpdateResponse>(
          auth,
          PRODUCT_OPTION_UPDATE_MUTATION,
          {
            productId: productGid,
            option: { id: add.optionId },
            optionValuesToAdd: add.values,
          },
        );
        ShopifyGraphqlClient.throwIfUserErrors(
          res.productOptionUpdate?.userErrors,
          `productOptionUpdate "${add.optionName}" ${ctx}`,
        );
        if (res.productOptionUpdate?.product) {
          remoteOptions = withAllOptionValues(res.productOptionUpdate.product.options);
        }
        this.logger.log(
          `Added value(s) ${add.values.map((v) => `"${v.name}"`).join(', ')} to option "${add.optionName}" on ${ctx}.`,
        );
      }

      if (plan.reorder) {
        const res = await this.graphql.request<ProductOptionsReorderResponse>(
          auth,
          PRODUCT_OPTIONS_REORDER_MUTATION,
          { productId: productGid, options: plan.reorder },
        );
        ShopifyGraphqlClient.throwIfUserErrors(
          res.productOptionsReorder?.userErrors,
          `productOptionsReorder ${ctx}`,
        );
        adopt(res.productOptionsReorder?.product);
      }
    }

    // Always, not only after a structural change: a push that failed after
    // the options landed leaves Shopify's assignment un-mirrored, and the
    // retry's plan is a no-op.
    const optionNames = local.map((o) => o.name);
    const variants = await this.adoptRemoteVariantOptions(product, optionNames, remoteVariants);
    return { optionNames, variants };
  }

  /**
   * The CRM's option definition in the shape the reconcile compares:
   * `Product.options` names + values, topped up with any value a variant
   * carries that the JSON forgot. JSON values come first, in their order,
   * because the FIRST value is what both sides assign to pre-existing
   * variants when an option is added.
   *
   * Legacy rows with no options JSON but real variant values only have
   * positional names ("Option 1"). For those, take Shopify's names by
   * position — otherwise the plan would be a destructive delete + create of
   * every real option on the store.
   */
  private localOptionsForPush(
    product: {
      options: Prisma.JsonValue;
      variants: Array<{ option1: string | null; option2: string | null; option3: string | null }>;
    },
    remoteOptions: ShopifyLiveOption[],
  ): LocalOption[] {
    const optionKeys = ['option1', 'option2', 'option3'] as const;
    let names = this.deriveOptionTypes(product);
    if (names.length === 0) return [];

    const stored = Array.isArray(product.options)
      ? (product.options.filter(
          (o) => o && typeof o === 'object' && !Array.isArray(o),
        ) as Array<Record<string, unknown>>)
      : null;

    if (!stored) {
      const remoteReal = isPlaceholderRemoteOptions(remoteOptions)
        ? []
        : [...remoteOptions].sort((a, b) => a.position - b.position);
      if (remoteReal.length < names.length) {
        throw new Error(
          `Product uses ${names.length} option slot(s) but has no option definitions; set its options in the CRM before syncing.`,
        );
      }
      names = names.map((_, i) => remoteReal[i].name);
    }

    return names.map((name, i) => {
      const entry = stored?.find((o) => o.name === name);
      const values = new Set<string>(
        Array.isArray(entry?.values)
          ? entry.values.filter((v): v is string => typeof v === 'string' && v.length > 0)
          : [],
      );
      for (const v of product.variants) {
        const value = v[optionKeys[i]];
        if (value && value !== DEFAULT_VARIANT_TITLE) values.add(value);
      }
      if (values.size === 0) values.add('Default');
      return { name, values: [...values] };
    });
  }

  /**
   * Write Shopify's per-variant option assignment back onto the CRM rows and
   * drop rows that can no longer exist.
   *
   * After productOptionsCreate(LEAVE_AS_IS) every pre-existing Shopify variant
   * carries the first value of each new option. The CRM's generator used to
   * leave that slot null on existing rows and create the full cartesian
   * product alongside — "S / Red" (no material) next to a generated
   * "S / Red / Cotton". Shopify has now made the original "S / Red / Cotton"
   * too, so the generated twin can never be created there; it is deleted here.
   * Variants Shopify itself removed (productOptionsDelete POSITION) go the
   * same way. A delete that anything still references fails the push with the
   * variant named — better than a silent divergence.
   *
   * Returned in the caller's original order.
   */
  private async adoptRemoteVariantOptions<V extends OptionCarryingVariant>(
    product: { externalId: string; variants: V[] },
    optionNames: string[],
    remoteVariants: ShopifyLiveVariantOptions[],
  ): Promise<V[]> {
    const remoteById = new Map(
      remoteVariants.map((rv) => [ShopifyGraphqlClient.extractId(rv.id), rv]),
    );
    const isManual = (v: V) => !v.externalId || v.externalId.startsWith('manual_');
    const tripleOf = (v: V) => `${v.option1 ?? ''}|${v.option2 ?? ''}|${v.option3 ?? ''}`;

    const kept = new Set<string>();
    const takenTriples = new Set<string>();

    for (const v of product.variants) {
      if (isManual(v)) continue;
      const rv = remoteById.get(v.externalId);
      if (!rv) {
        await this.deleteVariantRow(
          v,
          product.externalId,
          'no longer exists on Shopify after the option change',
        );
        continue;
      }
      const next: [string | null, string | null, string | null] = [null, null, null];
      for (let i = 0; i < optionNames.length && i < 3; i++) {
        next[i] = rv.selectedOptions.find((s) => s.name === optionNames[i])?.value ?? null;
      }
      const labels = next.filter(Boolean) as string[];
      const title =
        optionNames.length === 0 || labels.length === 0
          ? DEFAULT_VARIANT_TITLE
          : labels.join(' / ');
      if (optionNames.length === 0) next[0] = DEFAULT_VARIANT_TITLE;

      if (
        v.option1 !== next[0] ||
        v.option2 !== next[1] ||
        v.option3 !== next[2] ||
        v.title !== title
      ) {
        await this.prisma.productVariant.update({
          where: { id: v.id },
          data: { option1: next[0], option2: next[1], option3: next[2], title },
        });
        v.option1 = next[0];
        v.option2 = next[1];
        v.option3 = next[2];
        v.title = title;
      }
      takenTriples.add(tripleOf(v));
      kept.add(v.id);
    }

    for (const v of product.variants) {
      if (!isManual(v)) continue;
      const triple = tripleOf(v);
      if (takenTriples.has(triple)) {
        await this.deleteVariantRow(
          v,
          product.externalId,
          'duplicates a combination Shopify already assigned to an existing variant',
        );
        continue;
      }
      takenTriples.add(triple);
      kept.add(v.id);
    }

    return product.variants.filter((v) => kept.has(v.id));
  }

  private async deleteVariantRow(
    v: OptionCarryingVariant,
    productExternalId: string,
    reason: string,
  ): Promise<void> {
    try {
      await this.prisma.productVariant.delete({ where: { id: v.id } });
      this.logger.log(
        `Removed CRM variant "${v.title}" (${v.id}) of Shopify product ${productExternalId}: ${reason}.`,
      );
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2003') {
        throw new Error(
          `Variant "${v.title}" ${reason}, but orders or stock records still reference it so it cannot be removed automatically. Resolve it in the CRM and sync again.`,
        );
      }
      throw err;
    }
  }

  /**
   * Derive option type names from `Product.options` (preferred) or fall back
   * to inferring from variants when a multi-variant product was created
   * without an explicit options block.
   */
  private deriveOptionTypes(product: {
    options: Prisma.JsonValue;
    variants: Array<{ option1: string | null; option2: string | null; option3: string | null }>;
  }): string[] {
    if (Array.isArray(product.options)) {
      return product.options
        .filter((o) => o && typeof o === 'object' && !Array.isArray(o))
        .map((o) => (o as Record<string, unknown>).name as string)
        .filter(Boolean);
    }
    // Infer from variants — if any variant has option2 set, we have 2 options, etc.
    const has1 = product.variants.some((v) => v.option1 && v.option1 !== 'Default Title');
    const has2 = product.variants.some((v) => !!v.option2);
    const has3 = product.variants.some((v) => !!v.option3);
    if (!has1) return [];
    if (has3) return ['Option 1', 'Option 2', 'Option 3'];
    if (has2) return ['Option 1', 'Option 2'];
    return ['Option 1'];
  }

  /**
   * Push every CRM-only (MANUAL channel) product for the org. Called when a
   * Shopify store is freshly connected. Sequential to respect Shopify's
   * rate limits.
   */
  /**
   * Triggered by the channels-page "Push to Shopify" / "Sync Now" button.
   * Picks up two kinds of pending work in a single sweep:
   *
   *   1. MANUAL-channel products that have never been pushed (no shopifySync
   *      metadata) or last attempted FAILED → create on Shopify.
   *   2. SHOPIFY-channel products with status `OUT_OF_SYNC` (the user edited
   *      them locally) or `FAILED` (the previous push update failed) → push
   *      the local edits via the update path in `pushProduct`.
   *
   * Already-SYNCED and currently-PENDING products are left alone so we don't
   * race in-flight jobs or re-push unchanged data.
   */
  async planBulkProductPush(orgId: string): Promise<string[]> {
    // Pull every product for the org with its channel platform; filter in
    // app code because Prisma JSON-path queries against optional nested
    // fields are awkward, and the row count is bounded by the catalog size.
    const products = await this.prisma.product.findMany({
      where: { organizationId: orgId, deletedAt: null },
      include: { channel: { select: { platform: true } } },
    });

    const toPush = products.filter((p) => {
      const sync = this.readProductSyncMeta(p.metadata);
      const status = sync?.status;
      // Skip in-flight + already-good states regardless of channel.
      if (status === 'SYNCED') return false;
      // A PENDING claim nobody is working (queue was down, job lost) is not
      // in flight. Skipping it for ever left the product "Syncing" with no
      // way out; treat it like a failed attempt.
      const abandoned = isStalePendingSync(sync);
      if (status === 'PENDING' && !abandoned) return false;
      if (p.channel.platform === ChannelPlatform.MANUAL) {
        // MANUAL: push if never pushed or last attempt failed.
        return !status || status === 'FAILED' || abandoned;
      }
      if (p.channel.platform === ChannelPlatform.SHOPIFY) {
        // SHOPIFY-rebadged: push only when there's something to send.
        return status === 'OUT_OF_SYNC' || status === 'FAILED' || abandoned;
      }
      return false;
    });

    if (toPush.length === 0) {
      this.logger.log(`Org ${orgId} has no products pending Shopify push.`);
      return [];
    }

    this.logger.log(
      `Planning bulk push of ${toPush.length} pending product(s) for org ${orgId}.`,
    );
    return toPush.map((p) => p.id);
  }

  /**
   * List every unsynced offline (MANUAL channel) order that should be pushed
   * to the connected Shopify store. Mirror of `planBulkProductPush`: the
   * processor fans the ids out as one job each, so a large backlog no longer
   * holds a worker slot for its whole duration.
   */
  async planBulkOrderPush(orgId: string): Promise<string[]> {
    const manual = await this.prisma.channel.findFirst({
      where: { organizationId: orgId, platform: ChannelPlatform.MANUAL },
    });
    if (!manual) {
      this.logger.log(`Org ${orgId} has no MANUAL channel — nothing to bulk-push.`);
      return [];
    }

    const orders = await this.prisma.order.findMany({
      where: {
        organizationId: orgId,
        channelId: manual.id,
        deletedAt: null,
        ...PUSHABLE_ORDER_WHERE,
      },
      select: { id: true, metadata: true },
    });

    const unsynced = orders.filter((o) => !this.isAlreadySynced(o.metadata));
    if (unsynced.length === 0) {
      this.logger.log(`Org ${orgId} has no unsynced offline orders to push.`);
      return [];
    }

    this.logger.log(
      `Planning bulk push of ${unsynced.length} unsynced offline order(s) for org ${orgId}.`,
    );
    return unsynced.map((o) => o.id);
  }

  /** Returns true when metadata.shopifySync.status is exactly 'SYNCED'. */
  private isAlreadySynced(metadata: Prisma.JsonValue | null | undefined): boolean {
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
      return false;
    }
    const sync = (metadata as Prisma.JsonObject).shopifySync;
    if (!sync || typeof sync !== 'object' || Array.isArray(sync)) return false;
    return (sync as Prisma.JsonObject).status === 'SYNCED';
  }

  // ─── PRODUCT METADATA WRITERS ───

  private async recordProductSuccess(
    productId: string,
    organizationId: string,
    shopifyProductId: string,
  ): Promise<void> {
    const product = await this.prisma.product.findFirst({
      where: { id: productId, organizationId },
      select: { metadata: true },
    });
    const prev = this.readProductSyncMeta(product?.metadata);
    const next = {
      status: 'SYNCED' as const,
      shopifyProductId,
      syncedAt: new Date().toISOString(),
      attempts: (prev?.attempts ?? 0) + 1,
    };
    await this.writeProductSyncMeta(productId, organizationId, next);
  }

  async recordProductFailure(
    productId: string,
    organizationId: string,
    error: string,
    incrementAttempt = true,
  ): Promise<void> {
    const product = await this.prisma.product.findFirst({
      where: { id: productId, organizationId },
      select: { metadata: true },
    });
    const prev = this.readProductSyncMeta(product?.metadata);
    const next = {
      status: 'FAILED' as const,
      error,
      attempts: (prev?.attempts ?? 0) + (incrementAttempt ? 1 : 0),
      ...(prev?.shopifyProductId ? { shopifyProductId: prev.shopifyProductId } : {}),
    };
    await this.writeProductSyncMeta(productId, organizationId, next);
  }

  private readProductSyncMeta(metadata: Prisma.JsonValue | null | undefined):
    | { status: string; shopifyProductId?: string; error?: string; queuedAt?: string; attempts: number }
    | null {
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
    const m = (metadata as Record<string, unknown>).shopifySync;
    return (m as any) ?? null;
  }

  private async writeProductSyncMeta(
    productId: string,
    organizationId: string,
    next: object,
  ): Promise<void> {
    await mergeJsonMetadata(this.prisma, 'products', productId, organizationId, {
      shopifySync: next,
    });
  }
}
