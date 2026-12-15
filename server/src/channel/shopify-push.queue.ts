import { createHash } from 'crypto';
import type { JobsOptions, Queue } from 'bullmq';

export const SHOPIFY_PUSH_QUEUE = 'shopify-push';

/**
 * Fields every push job carries for the outbound rate limiter and BullMQ
 * ordering. `priority` uses the Priority enum values (1 interactive,
 * 5 normal, 10 bulk) and MUST be set on every add: BullMQ treats an unset
 * priority as 0, the highest, so a forgotten field would let a background job
 * jump ahead of a user's click.
 */
interface PushJobBase {
  priority?: number;
  /// Links the per-item jobs a planner fanned out back to that planner run.
  bulkRunId?: string;
}

/**
 * Discriminated union of every kind of push job. The processor switches on
 * `type` and dispatches to the right service method.
 */
export type ShopifyPushJobData =
  | (PushJobBase & {
      type: 'order';
      orderId: string;
      organizationId: string;
    })
  | (PushJobBase & {
      type: 'product';
      productId: string;
      organizationId: string;
    })
  | (PushJobBase & {
      /**
       * PLANNER: lists the products that need pushing and fans them out as one
       * `product` job each at bulk priority. Used to be a loop inside the
       * worker, which held the only push slot for the whole catalogue and
       * starved every other tenant's single-item pushes.
       */
      type: 'bulk-products';
      organizationId: string;
    })
  | (PushJobBase & {
      /** PLANNER for unsynced offline orders — see `bulk-products`. */
      type: 'bulk-orders';
      organizationId: string;
    })
  | (PushJobBase & {
      /**
       * Absolute `available` push for specific variants after a CRM-origin
       * stock operation (adjustment, enable-seed, receipt, return restock).
       * Enqueued by InventoryModule directly on this queue — deliberately NOT
       * via ShopifyPushEnqueuer, to keep InventoryModule free of a
       * ChannelModule import (ChannelModule imports InventoryModule for the
       * ledger; the queue name is the cycle-free seam between them).
       */
      type: 'push-availability';
      organizationId: string;
      variantIds: string[];
      /**
       * Only this location's figure: a sale or restock that moved stock at
       * one location says nothing new about the others, and re-sending theirs
       * would overwrite any change Shopify made since.
       */
      warehouseId?: string;
      posOrderId?: string;
    })
  | (PushJobBase & {
      /**
       * Refresh the store's Shopify locations, then reconcile per-location
       * stock into the locations linked to them. Enqueued by InventoryModule
       * at the end of the warehousing enable flow, for the same reason as
       * `push-availability` above: the queue name is the cycle-free seam, so
       * the inventory side can reach ChannelModule without importing it.
       *
       * Named for its effect, not its direction — this one pulls. It rides
       * this queue because the seam is what matters, not the verb.
       */
      type: 'sync-locations';
      organizationId: string;
      /**
       * The enable flow only: link every undecided Shopify location as the
       * old sync did (the primary to the default location, each other one to
       * a warehouse of its own) and record those links as decided.
       */
      autoLink?: boolean;
      /**
       * Locations just linked with "keep Collabo's counts": their stock is
       * sent to their Shopify location BEFORE the pull, which would otherwise
       * overwrite it with Shopify's.
       */
      pushWarehouseIds?: string[];
    });

/**
 * Stable job ids so a repeat enqueue while the previous job is still live is a
 * no-op. Hyphens only: BullMQ reserves ":" and rejects ids containing it.
 */
export const pushJobId = {
  order: (orderId: string) => `push-order-${orderId}`,
  product: (productId: string) => `push-product-${productId}`,
  availability: (orgId: string, variantIds: string[], warehouseId?: string) =>
    `push-availability-${orgId}-${createHash('sha1')
      .update([...new Set(variantIds)].sort().join(',') + (warehouseId ? `@${warehouseId}` : ''))
      .digest('hex')
      .slice(0, 12)}`,
  locations: (orgId: string) => `sync-locations-${orgId}`,
};

/**
 * Default retry policy for every push job. Rate-limit parking does not consume
 * an attempt (see parkIfRateLimited); these are for real failures.
 */
export const PUSH_JOB_OPTS = {
  attempts: 5,
  backoff: { type: 'exponential' as const, delay: 10_000 },
  removeOnComplete: { age: 60 * 60 * 24 * 7 }, // 7 days
  removeOnFail: { age: 60 * 60 * 24 * 30 }, // 30 days for inspection
};

/**
 * Add a push job under a stable id, replacing a finished one with that id.
 *
 * BullMQ silently returns the existing job for any id it still holds, and
 * PUSH_JOB_OPTS keep finished jobs for 7 to 30 days, so a plain `add` with a
 * stable id does nothing for that long after the first run. A live job
 * (waiting, delayed, parked or active) is left alone and its state returned;
 * 'added' means a new job was queued.
 *
 * A plain function on the queue handle so InventoryModule and OrderModule can
 * share it without importing ChannelModule (see `push-availability`).
 */
export async function addDedupedPushJob(
  queue: Pick<Queue<ShopifyPushJobData>, 'getJob' | 'add'>,
  name: string,
  data: ShopifyPushJobData,
  opts: JobsOptions & { jobId: string },
): Promise<string> {
  const existing = await queue.getJob(opts.jobId);
  if (existing) {
    const state = await existing.getState();
    if (state !== 'completed' && state !== 'failed') return state;
    await existing.remove();
  }
  await queue.add(name, data, opts);
  return 'added';
}

/**
 * Queue an absolute availability push for these variants after a CRM-origin
 * stock change.
 *
 * The job reads stock when it runs, so one still waiting already carries this
 * change. One already running may have read the stock before it, so a single
 * follow-up job is queued behind it; otherwise this change would sit unpushed
 * until the next sync reverted it from Shopify. Returns 'active' only when
 * both are running, i.e. this change is not yet covered by any job.
 */
export async function addAvailabilityPush(
  queue: Pick<Queue<ShopifyPushJobData>, 'getJob' | 'add'>,
  orgId: string,
  variantIds: string[],
  priority: number,
  warehouseId?: string,
  posOrderId?: string,
): Promise<string> {
  const ids = [...new Set(variantIds)];
  const data: ShopifyPushJobData = {
    type: 'push-availability',
    organizationId: orgId,
    variantIds: ids,
    priority,
    ...(warehouseId ? { warehouseId } : {}),
    ...(posOrderId ? { posOrderId } : {}),
  };
  const jobId = posOrderId ? 'pos-stock-' + posOrderId : pushJobId.availability(orgId, ids, warehouseId);
  const outcome = await addDedupedPushJob(queue, 'push-availability', data, {
    ...PUSH_JOB_OPTS,
    jobId,
    priority,
  });
  if (posOrderId || outcome !== 'active') return outcome;
  return addDedupedPushJob(queue, 'push-availability', data, {
    ...PUSH_JOB_OPTS,
    jobId: `${jobId}-next`,
    priority,
  });
}
