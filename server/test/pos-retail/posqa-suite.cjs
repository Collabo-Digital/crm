const { createRequire } = require('node:module'),
    { randomUUID } = require('node:crypto'),
    assert = require('node:assert/strict');
const use = createRequire(process.cwd() + '/package.json');
const load = (n) => use('./dist/src/' + n);
assert.equal(
    process.env.DATABASE_URL,
    'postgresql://pos_test@127.0.0.1:57471/postgres',
);
const db = new (use('@prisma/client').PrismaClient)({
    datasourceUrl: process.env.DATABASE_URL + '?connection_limit=25',
});
const cfg = {
    get: (k) =>
        k === 'frontendUrl' ? 'https://local.invalid' : 'local-test-only',
};
const mk = (path, cls, ...args) =>
    new (load(path + '.service')[cls + 'Service'])(...args);
const settings = mk(
    'organization-settings/organization-settings',
    'OrganizationSettings',
    db,
    {},
);
const ledger = mk(
    'inventory/inventory-ledger',
    'InventoryLedger',
    db,
    settings,
);
const staff = mk('pos/pos-staff', 'PosStaff', db, {}, cfg);
const cat = mk(
    'pos/pos-catalog',
    'PosCatalog',
    db,
    settings,
    ledger,
    {},
    staff,
);
const calc = mk('gst/gst-calculator', 'GstCalculator');
const resolver = mk('gst/tax-resolver', 'TaxResolver', db);
const events = { order: async () => {}, invoiceIssued: async () => {} };
const inv = mk(
    'invoice/invoice',
    'Invoice',
    db,
    mk('gst/gst', 'Gst', db),
    calc,
    resolver,
    mk('invoice/invoice-number', 'InvoiceNumber', db),
    events,
    {},
);
const pushes = [],
    shop = { findShopifyChannel: async () => ({ status: 'CONNECTED' }) },
    queue = {
        getJob: async () => null,
        add: async (name, data) => {
            pushes.push({ name, data });
            return { id: 'test' };
        },
    };
const loyalty = { recomputeForCustomer: async () => {} };
const orders = mk(
    'order/order',
    'Order',
    db,
    calc,
    resolver,
    inv,
    { enqueueOrderPush: async () => true },
    shop,
    {},
    {},
    settings,
    loyalty,
    ledger,
    {},
    queue,
    events,
);
const receipts = mk('pos/pos-receipt', 'PosReceipt', db, settings, cat, cfg);
const bills = mk(
    'pos/pos-bill',
    'PosBill',
    db,
    {},
    receipts,
    staff,
    settings,
    loyalty,
    inv,
    {},
    cfg,
    {},
);
const pos = mk(
    'pos/pos-sale',
    'PosSale',
    db,
    orders,
    cat,
    staff,
    {},
    bills,
    inv,
    events,
    shop,
    {},
    {},
);
const reports = mk('pos/reports/pos-reports', 'PosReports', db);
const { SaleSchema, CollectPaymentSchema } = load('pos/pos-requests.schema');
const ts = use('typescript'),
    fs = require('fs'),
    clientPath = process.cwd() + '/../client/app/lib/pos-cart.ts';
const client = {};
new Function(
    'require',
    'exports',
    ts.transpileModule(fs.readFileSync(clientPath, 'utf8'), {
        compilerOptions: {
            module: ts.ModuleKind.CommonJS,
            target: ts.ScriptTarget.ES2022,
        },
    }).outputText,
)(createRequire(clientPath), client);
const user = 't' + randomUUID().slice(0, 8);
async function fixture(inclusive = true) {
    const org = (
        await db.organization.create({
            data: {
                name: 'Test store',
                slug: 'posqa-' + randomUUID(),
                currency: 'INR',
                timezone: 'Asia/Kolkata',
                gstEnabled: true,
            },
        })
    ).id;
    const base = { organizationId: org };
    await db.organizationSettings.create({
        data: {
            ...base,
            taxSettings: { pricesIncludeTax: inclusive },
            inventorySettings: { warehousingEnabled: true },
            productSettings: {
                trackQuantityGlobally: true,
                allowOversellGlobally: false,
            },
            posSettings: { autoSendBill: false },
        },
    });
    const chan = await db.channel.create({
        data: {
            ...base,
            platform: 'SHOPIFY',
            name: 'Test Shopify',
            status: 'CONNECTED',
            currency: 'INR',
        },
    });
    const reg = await db.organizationGstin.create({
        data: {
            ...base,
            legalName: 'Test store',
            stateCode: '32',
            stateName: 'Kerala',
            isDefault: true,
            gstin: '32ABCDE1234F1Z5',
            address: {
                address1: 'Test road',
                city: 'Kochi',
                province: 'Kerala',
                zip: '682001',
            },
        },
    });
    const stockSites = await Promise.all(
        ['Kochi', 'Thrissur'].map((name, i) =>
            db.warehouse.create({
                data: {
                    ...base,
                    name,
                    code: 'S' + i,
                    kind: 'STORE',
                    gstinId: reg.id,
                    isDefault: !i,
                    shopifyLocationId: org + i,
                },
            }),
        ),
    );
    const [s, t] = stockSites.map((a) => a.id);
    const product = await db.product.create({
        data: {
            ...base,
            title: 'Test cotton kurta',
            externalId: 'KURTA',
            channelId: chan.id,
            status: 'ACTIVE',
            gstRate: 5,
            hsnCode: '6204',
        },
    });
    async function item(externalId, price, stock = 50, rate = 5) {
        const v = await db.productVariant.create({
            data: {
                ...base,
                productId: product.id,
                externalId,
                sku: externalId,
                barcode: '8900' + externalId,
                title: 'Size ' + externalId,
                price,
                inventoryQuantity: stock + 9,
                trackQuantity: true,
                gstRate: rate,
                taxable: true,
                continueSellingWhenOutOfStock: false,
            },
        });
        await db.stockLevel.createMany({
            data: [
                { ...base, warehouseId: s, variantId: v.id, available: stock },
                { ...base, warehouseId: t, variantId: v.id, available: 9 },
            ],
        });
        return v.id;
    }
    const v = await item('42', 1000);
    const input = (params = {}) =>
        SaleSchema.parse({
            clientSaleId: randomUUID(),
            storeId: s,
            lines: [{ variantId: v, quantity: 1 }],
            payments: [],
            ...params,
        });
    const sell = (params = {}) => pos.createSale(org, user, input(params));
    const collect = (id, p) =>
        pos.collectPayment(org, user, id, CollectPaymentSchema.parse(p));
    const stock = async (id, store = s) =>
        (
            await db.stockLevel.findFirstOrThrow({
                where: { warehouseId: store, variantId: id },
            })
        ).available;
    return { org, s, t, v, input, sell, collect, stock, item, base };
}
const pay = (amount, method = 'UPI', reference) => ({
    method,
    amount,
    reference,
});
const observations = {};
const log = (name, data) => {
    observations[name] = data;
    console.log('CHECK', name, JSON.stringify(data));
};
const criteria = {
    'payment UUID': (x) => x.entries === 2 && x.due === 600 && x.replays === 5,
    'changed quote': (x) => x.bills === 0 && x.stock === 50 && x.rejected,
    'tax boundaries': (x) =>
        JSON.stringify(x) === JSON.stringify([5, 5, 18, 5, 5, 18]),
    'return ledger': (x) =>
        x.credit === 1000 &&
        x.refund === 200 &&
        x.duplicateRefused &&
        x.stock === 50,
    'queue recovery': (x) =>
        x.requeued &&
        x.before === 50 &&
        x.after === 49 &&
        x.unconfirmed &&
        x.acknowledged,
    'barcode ambiguous': (x) => x.error?.includes('Multiple products'),
    'retry changed cart': (x) => x.error?.includes('different details'),
    'rare scan': (x) => x.gst === 5,
    recall: (x) => x.due === 800 && x.hidden && x.settled,
    'fresh tills': (x) =>
        x.every(
            ({ n, saved, stock, invoices }) =>
                n === saved && stock === 50 - n && invoices === n,
        ),
    ...(process.env.POS_VOLUME === '1000'
        ? {
              '1000 workspaces': (x) =>
                  x.success === 1000 &&
                  x.invoices === 1000 &&
                  x.stock === 49000,
          }
        : {}),
    split: (x) =>
        x.total === 1000 &&
        x.change === 100 &&
        x.status === 'PAID' &&
        x.receipt.cgst === 23.81 &&
        x.receipt.sgst === 23.81 &&
        x.stock[0] === 49 &&
        x.stock[1] === 9 &&
        x.pushed,
    barcode: (x) => x[0] === 1 && x[1] === 49,
    'barcode exact': (x) => x.correct,
    'replayed partial': (x) => x[1] === 800 && x[2] === 1,
    'same new sale retry': (x) =>
        x.a.success === 3 && x.a.uniqueBills === 1 && x.stockMoved === 1,
    'last piece': (x) => x.a.success === 1 && x.left === 0 && x.other === 9,
    'last payment twice': (x) => x.success === 1 && x.fail === 1,
    discount: (x) => x[0] === 1700 && x[2] === 'PAID',
    'blocked ₹50000 walk-in': (x) => x.error?.includes('name and address'),
    'buyer details ₹50000': (x) => x[0] === 50000 && x[2] === 'Kochi',
    'GST exclusive': (x) => x.actual === x.preview && x.balance === 0,
    'today cash on prior-day bill': (x) => x.today === 1000 && x.prior === 0,
    'cancel and restock': (x) => x.restocked === 1 && x.publicBalance === 0,
    'cancelled QR': (x) => x.publicBalance === 0 && x.receiptQr !== 'upi',
    'mark paid and collect': (x) =>
        x.receiptDue === 0 &&
        x.acceptedAdditional === 0 &&
        x.report.paid === 1000,
    'apparel 6204 after ₹600 off': (x) => x[1]?.[0]?.rate === 5,
    'cross-workspace': (x) => x.fail === 1 && x.why?.[0]?.includes('store'),
    'price and discount approval': (x) =>
        x.fail === 2 && x.why.every((s) => s.includes('PIN')),
    '58 and 80 reprints': (x) =>
        x[0] === 80 && x[1] === 58 && !x[2].printedBefore && x[3].printedBefore,
    '8 checkouts at once': (x) => x.a.success === 8 && x.stockMoved === 8,
    '3x10 tills same store': (x) =>
        x.jobs.every((j) => j.a.success === 10) &&
        x.invoices === 30 &&
        x.left === 20,
    '3x10 separate stores': (x) => x.every((j) => j.a.success === 10),
    '5 tills, first day, initial channel=false': (x) =>
        x.every((j) => j.saved === 5 && j.stockMoved === 5 && j.invoices === 5),
    '5 tills, first day, initial channel=true': (x) =>
        x.every((j) => j.saved === 5 && j.stockMoved === 5 && j.invoices === 5),
    'line manager dialog mismatch': (x) =>
        x[0] === 'discount' && x[1] !== 'PAID',
    'inventory queue downtime': (x) =>
        x.remaining === 49 && x.status === 'PAID' && x.flag !== true,
    'public buyer masking': (x) => x.phoneMasked && !x.asksForBalance,
};
async function main() {
    await db.user.create({
        data: {
            id: user,
            email: user + '@example.invalid',
            password: 'n/a',
            firstName: 'Test',
            lastName: 'Till',
        },
    });
    const { org, s, t, v, input, sell, collect, stock, item, base } =
        await fixture();
    const sale = await sell({
        payments: [
            pay(600, 'UPI'),
            { method: 'CASH', tendered: 500, amount: 400 },
        ],
    });
    const receipt = await receipts.receipt(org, sale.orderId);
    log('split', {
        total: sale.total,
        paid: sale.paid,
        change: sale.change,
        status: sale.financialStatus,
        invoice: sale.invoiceNumber,
        receipt: receipt.totals,
        stock: [await stock(v), await stock(v, t)],
        pushed: pushes.some((p) => p.data.warehouseId === s),
    });
    const check = async (label, fn) => {
        try {
            log(label, await fn());
        } catch (e) {
            log(label, {
                error: e.message.slice(-360),
                type: e.constructor.name,
            });
        }
    };
    const race = async (n, fn) => {
        const rows = await Promise.allSettled(
            Array.from({ length: n }, (_, i) => fn(i)),
        );
        const ok = rows
            .filter((a) => a.status === 'fulfilled')
            .map((a) => a.value);
        return {
            success: ok.length,
            uniqueBills: new Set(ok.map((a) => a.orderId)).size,
            fail: rows.length - ok.length,
            why: [
                ...new Set(
                    rows
                        .filter((a) => a.status === 'rejected')
                        .map(
                            (a) =>
                                a.reason.code || a.reason.message.slice(-115),
                        ),
                ),
            ],
        };
    };
    await check('barcode', async () => {
        const result = await cat.products(org, {
            storeId: s,
            search: '890042',
        });
        return [result.length, result[0].stockAtStore, result[0].price];
    });
    await check('replayed partial', async () => {
        const row = await sell(),
            p = pay(200, 'UPI', 'SIM123456789');
        const first = await collect(row.orderId, p),
            second = await collect(row.orderId, p).catch((e) => {
                if (!/duplicate|already recorded/i.test(e.message)) throw e;
                return pos.result(org, row.orderId);
            });
        return [
            first.balanceDue,
            second.balanceDue,
            await db.orderPayment.count({ where: { orderId: row.orderId } }),
        ];
    });
    await check('same new sale retry', async () => {
        const before = await stock(v),
            cart = input({ payments: [pay(1000)] });
        const a = await race(3, () => sell(cart));
        return { a, stockMoved: before - (await stock(v)) };
    });
    await check('last piece', async () => {
        const id = await item('44', 1000, 1);
        const a = await race(2, () =>
            sell({
                lines: [{ variantId: id, quantity: 1 }],
                payments: [pay(1000)],
            }),
        );
        return { a, left: await stock(id), other: await stock(id, t) };
    });
    await check('last payment twice', async () => {
        const { orderId } = await sell();
        return race(2, () => collect(orderId, pay(1000)));
    });
    await check('discount', async () => {
        const a = await sell({
            lines: [
                {
                    variantId: v,
                    quantity: 2,
                    discount: { type: 'percent', value: 10 },
                },
            ],
            cartDiscount: { type: 'amount', value: 100 },
            payments: [pay(1700, 'CARD')],
        });
        return [a.total, a.paid, a.financialStatus];
    });
    await check('blocked ₹50000 walk-in', () =>
        sell({
            lines: [
                {
                    custom: { title: 'Test', unitPrice: 50000, gstRate: 5 },
                    quantity: 1,
                },
            ],
        }),
    );
    await check('buyer details ₹50000', async () => {
        const a = await sell({
            lines: [
                {
                    custom: { title: 'Test', unitPrice: 50000, gstRate: 5 },
                    quantity: 1,
                },
            ],
            customer: {
                name: 'Test Buyer',
                address: {
                    address1: '1 Test',
                    city: 'Kochi',
                    zip: '682001',
                    stateCode: '32',
                },
            },
            payments: [pay(50000, 'CARD')],
        });
        const bill = await db.invoice.findUnique({
            where: { id: a.invoiceId },
        });
        return [a.payable, bill.buyerName, bill.buyerAddress?.city];
    });
    await check('GST exclusive', async () => {
        const f = await fixture(false);
        const [a] = await cat.products(f.org, {
            storeId: f.s,
            search: '890042',
        });
        const preview = client.cartTotals(
            [
                {
                    quantity: 1,
                    unitPrice: a.price,
                    discount: null,
                    gstRate: a.gstRate,
                },
            ],
            null,
            true,
            (await cat.setup(f.org, f.s)).pricesIncludeTax,
        );
        const cart = f.input();
        const quote = await pos.quote(f.org, user, cart);
        assert.equal(quote.payable, preview.payable);
        const r = await f.sell({
            ...cart,
            quoteId: quote.quoteId,
            payments: [pay(quote.payable)],
        });
        assert.equal(
            (await receipts.receipt(f.org, r.orderId)).pricesIncludeTax,
            false,
        );
        return {
            preview: preview.payable,
            actual: r.payable,
            paid: r.paid,
            balance: r.balanceDue,
            status: r.financialStatus,
        };
    });
    await check('today cash on prior-day bill', async () => {
        const f = await fixture();
        const a = await f.sell();
        const old = new Date('2026-08-10T06:00:00Z');
        await db.order.update({
            where: { id: a.orderId },
            data: { externalCreatedAt: old, createdAt: old },
        });
        await f.collect(a.orderId, pay(1000, 'CASH'));
        const today = await reports.getSummary(f.org, {}),
            then = await reports.getSummary(f.org, {
                from: '2026-08-10',
                to: '2026-08-10',
            });
        return { today: today.totals.paid, prior: then.totals.paid };
    });
    await check('cancel and restock', async () => {
        const a = await sell({ payments: [pay(200)] });
        const before = await stock(v);
        await orders.cancel(a.orderId, org, user, {
            reason: 'CUSTOMER',
            refund: true,
            restock: true,
        });
        const rec = await receipts.receipt(org, a.orderId);
        const pub = await bills.publicBill(a.billUrl.split('/').pop());
        const iv = await db.invoice.findUnique({ where: { id: a.invoiceId } });
        return {
            restocked: (await stock(v)) - before,
            invoice: iv?.status,
            balance: rec.balanceDue,
            cancelled: rec.cancelledAt,
            publicBalance: pub?.balanceDue,
            publicFields: Object.keys(pub || {}),
        };
    });
    await check('8 checkouts at once', async () => {
        const before = await stock(v);
        const a = await race(8, () => sell({ payments: [pay(1000, 'CASH')] }));
        return { a, stockMoved: before - (await stock(v)) };
    });
    await check('cancelled QR', async () => {
        const f = await fixture();
        await db.organizationSettings.update({
            where: { organizationId: f.org },
            data: {
                posSettings: { upiId: 'test@bank' },
                invoiceSettings: { receiptQr: 'upi-when-due' },
            },
        });
        const a = await f.sell({ payments: [pay(200)] });
        await orders.cancel(a.orderId, f.org, user, {
            reason: 'CUSTOMER',
            refund: true,
            restock: true,
        });
        const b = await bills.publicBill(a.billUrl.split('/').pop());
        const o = await db.order.findUnique({ where: { id: a.orderId } });
        return {
            orderStatus: o.financialStatus,
            publicBalance: b.balanceDue,
            receiptQr: b.qr?.kind,
            qrAmount: b.qr?.amount,
            refundStatusOnBill: b.order.financialStatus ?? null,
        };
    });
    await check('mark paid and collect', async () => {
        const f = await fixture();
        const a = await f.sell({ payments: [pay(200)] });
        const status = (await orders.markPaid(a.orderId, f.org, user))
            .financialStatus;
        const b = await bills.publicBill(a.billUrl.split('/').pop());
        const z = await reports.getSummary(f.org, {});
        const c = await f.collect(a.orderId, pay(800)).catch((e) => {
            if (!/paid in full|already paid/i.test(e.message)) throw e;
            return { paid: b.paid };
        });
        return {
            status,
            receiptDue: b.balanceDue,
            report: z.totals,
            acceptedAdditional: c.paid - b.paid,
        };
    });
    await check('apparel 6204 after ₹600 off', async () => {
        const f = await fixture(false);
        const id = await f.item('46', 3000, 3, 18);
        const a = await f.sell({
            lines: [
                {
                    variantId: id,
                    quantity: 1,
                    discount: { type: 'amount', value: 600 },
                },
            ],
        });
        const r = await receipts.receipt(f.org, a.orderId);
        return [r.totals, r.gstSummary];
    });
    await check('cross-workspace', async () => {
        const f = await fixture();
        return await race(1, () =>
            f.sell({ storeId: s, lines: [{ variantId: v, quantity: 1 }] }),
        );
    });
    await check('price and discount approval', async () => {
        const f = await fixture();
        await cat.updateSettings(f.org, {
            discountApprovalPercent: 10,
            priceOverrideNeedsApproval: true,
        });
        return await race(2, (i) =>
            f.sell(
                i
                    ? {
                          lines: [
                              { variantId: f.v, quantity: 1, unitPrice: 500 },
                          ],
                      }
                    : { cartDiscount: { type: 'percent', value: 12 } },
            ),
        );
    });
    await check('58 and 80 reprints', async () => {
        const f = await fixture();
        const a = await f.sell({ payments: [pay(1000)] });
        const old = await receipts.receipt(f.org, a.orderId);
        await cat.updateSettings(f.org, { receiptWidth: 58 });
        const real = await receipts.receipt(f.org, a.orderId);
        return [
            old.width,
            real.width,
            await receipts.markPrinted(f.org, a.orderId),
            await receipts.markPrinted(f.org, a.orderId),
        ];
    });
    await check('3x10 tills same store', async () => {
        const f = await fixture();
        const jobs = [];
        for (let k = 0; k < 3; k++) {
            const start = performance.now();
            const a = await race(10, () => f.sell({ payments: [pay(1000)] }));
            jobs.push({ a, ms: Math.round(performance.now() - start) });
        }
        return {
            jobs,
            left: await f.stock(f.v),
            invoices: await db.invoice.count({ where: f.base }),
        };
    });
    await check('3x10 separate stores', async () => {
        const fs = await Promise.all(
            Array.from({ length: 10 }, () => fixture()),
        );
        const jobs = [];
        for (let k = 0; k < 3; k++) {
            const start = performance.now();
            const a = await race(10, (i) =>
                fs[i].sell({ payments: [pay(1000)] }),
            );
            jobs.push({ a, ms: Math.round(performance.now() - start) });
        }
        return jobs;
    });
    for (const preseed of [false, true]) {
        const list = [];
        for (let k = 0; k < 4; k++) {
            const f = await fixture();
            if (preseed)
                await load('channel/ensure-manual-channel').ensureManualChannel(
                    db,
                    f.org,
                );
            const res = await race(5, () => f.sell({ payments: [pay(1000)] }));
            list.push({
                saved: res.success,
                failed: res.fail,
                stockMoved: 50 - (await f.stock(f.v)),
                invoices: await db.invoice.count({ where: f.base }),
                wrongTxnState: res.why.some((x) =>
                    x.includes('end of transaction'),
                ),
            });
        }
        log('5 tills, first day, initial channel=' + preseed, list);
    }
    await check('line manager dialog mismatch', async () => {
        const f = await fixture();
        const second = await f.item('S', 100, 3);
        const settings = await cat.updateSettings(f.org, {
            discountApprovalPercent: 10,
        });
        const discount = { type: 'percent', value: 50 };
        const preview = client.approvalNeeded(
            [
                {
                    key: 'a',
                    quantity: 1,
                    unitPrice: 100,
                    listPrice: 100,
                    discount,
                },
                {
                    key: 'b',
                    quantity: 1,
                    unitPrice: 1000,
                    listPrice: 1000,
                    discount: null,
                },
            ],
            null,
            settings,
        );
        const sale = await f
            .sell({
                lines: [
                    { variantId: f.v, quantity: 1 },
                    { variantId: second, quantity: 1, discount },
                ],
                payments: [pay(1050)],
            })
            .catch((e) => {
                if (!/manager/i.test(e.message)) throw e;
                return { financialStatus: 'NEEDS APPROVAL' };
            });
        return [preview?.reason, sale.financialStatus];
    });
    await check('rare scan', async () => {
        const f = await fixture();
        const [a] = await cat.products(f.org, {
            storeId: f.s,
            search: '890042',
        });
        return { sku: a.sku, price: a.price, gst: a.gstRate ?? null };
    });
    await check('retry changed cart', async () => {
        const cart = input({ payments: [pay(1000)] });
        const first = await sell(cart);
        const second = await sell({
            ...cart,
            lines: [{ variantId: v, quantity: 2 }],
            payments: [pay(2000)],
        });
        return {
            same: first.orderId === second.orderId,
            confirmation: second.paid,
        };
    });
    await check('inventory queue downtime', async () => {
        const f = await fixture();
        const original = queue.add;
        queue.add = async () => {
            throw Error('simulated queue outage');
        };
        try {
            const saved = await f.sell({ payments: [pay(1000)] });
            const row = await db.order.findUnique({
                where: { id: saved.orderId },
            });
            return {
                remaining: await f.stock(f.v),
                status: saved.financialStatus,
                flag: row.metadata.shopifyStockPushed,
                shopifySync: row.metadata.shopifySync ?? null,
            };
        } finally {
            queue.add = original;
        }
    });
    await check('barcode exact', async () => {
        const a = await cat.scan(org, '890042', s);
        return { correct: a.variantId === v };
    });
    await check('barcode ambiguous', async () => {
        const f = await fixture();
        const v2 = await f.item('48', 1600);
        await db.productVariant.update({
            where: { id: v2 },
            data: { barcode: '890042' },
        });
        const num = await db.productVariant.count({
            where: { organizationId: f.org, barcode: '890042' },
        });
        const result = await cat.scan(f.org, '890042', f.s);
        return { matches: num, selectedSku: result.sku, price: result.price };
    });
    await check('payment UUID', async () => {
        const f = await fixture();
        const a = await f.sell();
        const payment = { ...pay(200, 'CASH'), clientPaymentId: randomUUID() };
        const replay = await race(5, () => f.collect(a.orderId, payment));
        await assert.rejects(
            f.collect(a.orderId, { ...payment, amount: 210 }),
            /different details/,
        );
        const next = await f.collect(a.orderId, {
            ...payment,
            clientPaymentId: randomUUID(),
        });
        return {
            entries: await db.orderPayment.count({
                where: { orderId: a.orderId },
            }),
            due: next.balanceDue,
            replays: replay.success,
        };
    });
    await check('changed quote', async () => {
        const f = await fixture(false);
        const cart = f.input();
        const q = await pos.quote(f.org, user, cart);
        await db.productVariant.update({
            where: { id: f.v },
            data: { price: 1350 },
        });
        await assert.rejects(
            f.sell({ ...cart, quoteId: q.quoteId, payments: [pay(q.payable)] }),
            /price or tax changed/,
        );
        return {
            bills: await db.order.count({ where: f.base }),
            stock: await f.stock(f.v),
            rejected: true,
        };
    });
    await check('tax boundaries', async () => {
        const values = [];
        for (const [price, inclusive, quantity] of [
            [2499, false, 1],
            [2500, false, 1],
            [2501, false, 1],
            [2500, false, 3],
            [2625, true, 1],
            [2951.18, true, 1],
        ]) {
            const f = await fixture(inclusive);
            const a = await f.sell({
                lines: [{ variantId: f.v, quantity, unitPrice: price }],
            });
            const r = await receipts.receipt(f.org, a.orderId);
            const invoice = await db.invoice.findUniqueOrThrow({
                where: { id: a.invoiceId },
                include: { lineItems: true },
            });
            assert.equal(
                Number(invoice.lineItems[0].gstRate),
                r.gstSummary[0].rate,
            );
            values.push(r.gstSummary[0].rate);
        }
        return values;
    });
    await check('return ledger', async () => {
        const f = await fixture();
        const a = await f.sell({ payments: [pay(200)] });
        const cancel = () =>
            orders.cancel(a.orderId, f.org, user, {
                refund: true,
                reason: 'CUSTOMER',
                restock: true,
            });
        await cancel();
        await assert.rejects(cancel(), /already cancelled/);
        const credit = await db.invoice.findFirstOrThrow({
            where: { creditNoteForId: a.invoiceId, status: 'CREDIT_NOTE' },
        });
        const refund = await db.orderRefund.findFirstOrThrow({
            where: { orderId: a.orderId },
        });
        const report = await reports.getSummary(f.org, {});
        assert.equal(report.totals.paid, 200);
        assert.equal(report.refunds, 200);
        assert.equal(report.netCollections, 0);
        return {
            credit: Number(credit.grandTotal),
            refund: Number(refund.amount),
            duplicateRefused: true,
            stock: await f.stock(f.v),
        };
    });
    await check('recall', async () => {
        const f = await fixture();
        const a = await f.sell({ payments: [pay(200)] });
        const bill = await pos.recall(f.org, a.orderId);
        await assert.rejects(pos.recall(org, a.orderId), /no open balance/);
        await f.collect(a.orderId, pay(800));
        await assert.rejects(pos.recall(f.org, a.orderId), /no open balance/);
        return { due: bill.balanceDue, hidden: true, settled: true };
    });
    await check('queue recovery', async () => {
        const f = await fixture();
        const original = queue.add;
        queue.add = async () => {
            throw Error('network down');
        };
        let sale;
        try {
            sale = await f.sell({ payments: [pay(1000)] });
        } finally {
            queue.add = original;
        }
        const id = sale.orderId;
        await db.order.update({
            where: { id },
            data: { createdAt: new Date(Date.now() - 3 * 60000) },
        });
        await db.productVariant.update({
            where: { id: f.v },
            data: { inventoryItemId: '456' },
        });
        await orders.retryPosStock();
        const requeued = pushes.some(
            (p) => p.data.posOrderId === id && p.data.warehouseId === f.s,
        );
        const sent = [];
        const graphql = {
            request: async (_, mutation, variables) => {
                assert.match(mutation, /@idempotent/);
                assert.equal(variables.key, 'pos-stock-' + id);
                sent.push(variables.input.quantities[0]);
                return {
                    inventorySetQuantities:
                        sent.length === 1
                            ? {
                                  inventoryAdjustmentGroup: null,
                                  userErrors: [
                                      { message: 'Stock changed online' },
                                  ],
                              }
                            : {
                                  inventoryAdjustmentGroup: {
                                      createdAt: new Date().toISOString(),
                                  },
                                  userErrors: [],
                              },
                };
            },
        };
        const worker = mk(
            'channel/shopify-push',
            'ShopifyPush',
            db,
            {
                getAccessToken: async () => ({
                    token: 'mock',
                    shopDomain: 'example.invalid',
                }),
            },
            graphql,
            {},
            {},
            {},
        );
        await assert.rejects(
            worker.pushPosStock(f.org, id, 1),
            /Stock changed online/,
        );
        const read = async () =>
            (await db.order.findUniqueOrThrow({ where: { id } })).metadata;
        const pending = await read();
        assert.deepEqual((await reports.getSummary(f.org, {})).pendingStock, [
            id,
        ]);
        await worker.pushPosStock(f.org, id, 1);
        await worker.pushPosStock(f.org, id, 1);
        const confirmed = await read();
        assert.deepEqual(
            (await reports.getSummary(f.org, {})).pendingStock,
            [],
        );
        assert.equal(sent.length, 2);
        return {
            requeued,
            before: sent[0].changeFromQuantity,
            after: sent[0].quantity,
            unconfirmed:
                !!pending.posStockPending &&
                pending.shopifyStockPushed !== true,
            acknowledged:
                confirmed.shopifyStockPushed && !confirmed.posStockPending,
        };
    });
    await check('fresh tills', async () => {
        const counts = [];
        for (const n of [2, 5, 10]) {
            const f = await fixture();
            const results = await race(n, () =>
                f.sell({ payments: [pay(1000)] }),
            );
            counts.push({
                n,
                saved: results.success,
                stock: await f.stock(f.v),
                invoices: await db.invoice.count({ where: f.base }),
                why: results.why,
            });
        }
        return counts;
    });
    if (process.env.POS_VOLUME === '1000')
        await check('1000 workspaces', async () => {
            const elapsed = [],
                started = Date.now();
            let next = 0,
                success = 0;
            const orgIds = [],
                stores = [];
            const errors = new Set();
            await Promise.all(
                Array.from({ length: 10 }, async () => {
                    while (next++ < 1000) {
                        try {
                            const f = await fixture();
                            const cart = f.input();
                            const start = Date.now();
                            const quote = await pos.quote(f.org, user, cart);
                            const saved = await f.sell({
                                ...cart,
                                quoteId: quote.quoteId,
                                payments: [pay(quote.payable)],
                            });
                            elapsed.push(Date.now() - start);
                            assert.equal(saved.balanceDue, 0);
                            orgIds.push(f.org);
                            stores.push(f.s);
                            success++;
                        } catch (err) {
                            errors.add(err.code || err.message.slice(-90));
                        }
                    }
                }),
            );
            const invoices = await db.invoice.count({
                where: { organizationId: { in: orgIds } },
            });
            const levels = await db.stockLevel.findMany({
                where: { warehouseId: { in: stores } },
                select: { available: true },
            });
            const stock = levels.reduce((sum, row) => sum + row.available, 0);
            assert.equal(levels.filter((l) => l.available !== 49).length, 0);
            const bills = await db.order.groupBy({
                by: ['organizationId'],
                where: { organizationId: { in: orgIds } },
                _count: { _all: true },
            });
            assert.equal(
                bills.filter((row) => row._count._all === 1).length,
                1000,
            );
            const issued = await db.invoice.groupBy({
                by: ['organizationId'],
                where: { organizationId: { in: orgIds } },
                _count: { _all: true },
            });
            assert.equal(
                issued.filter((row) => row._count._all === 1).length,
                1000,
            );
            elapsed.sort((a, b) => a - b);
            return {
                success,
                invoices,
                stock,
                workers: 10,
                ms: Date.now() - started,
                p95: elapsed[949],
                errors: Array.from(errors),
            };
        });
    await check('public buyer masking', async () => {
        const f = await fixture();
        const a = await f.sell({
            payments: [pay(1000)],
            customer: { phone: '9876501234', name: 'Synthetic Buyer' },
        });
        const b = await bills.publicBill(a.billUrl.split('/').pop());
        return {
            phoneMasked:
                !b.customer?.phone?.includes('9876501234') &&
                !!b.customer?.phone?.includes('•'),
            asksForBalance: b.balanceDue > 0,
        };
    });
}
main()
    .then(() => {
        const report = Object.entries(criteria).map(([test, rule]) => {
            let passed = false;
            try {
                passed = !!rule(observations[test]);
            } catch {}
            return { test, passed };
        });
        console.log(
            'Pilot acceptance checks',
            JSON.stringify(report.filter((t) => !t.passed).map((t) => t.test)),
        );
        console.log(
            report.filter((t) => t.passed).length,
            'passed of',
            report.length,
        );
        if (report.some((t) => !t.passed)) process.exitCode = 2;
    })
    .catch((e) => {
        console.error(e.stack?.slice(-1900) || e);
        process.exitCode = 1;
    })
    .finally(() => db.$disconnect());
