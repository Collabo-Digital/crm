import { Prisma } from '@prisma/client';
import { MetaGraphError } from '../../../channel/meta-graph.types';
import { Priority, RateLimitedError } from '../../../rate-limit/rate-limit.types';
import { SAMPLE_INVOICE_PDF } from './sample-invoice-pdf';
import { TEMPLATE_PACK_VERSION, slotVersion, templatePack } from './template-pack';
import { TemplatePackService, slotState, utilityRestricted } from './template-pack.service';

/**
 * The pack job against an in-memory account: what it creates, in which
 * order and from which variant, what it adopts, when it stops, and what the
 * reconcile does with Meta's verdicts.
 */

const ORG = 'org_1';
const WABA = '1029';
const APP = 'https://app.example.com';
const CORE = templatePack(APP).filter((s) => s.set === 'core');
const PAYMENT = templatePack(APP).filter((s) => s.set === 'payment');
const STORE = templatePack(APP).filter((s) => s.set === 'online_store');

let seq = 0;
type Row = Record<string, any>;

function world(opts: {
    pack?: Row | null;
    channel?: Row | null;
    razorpay?: boolean;
    shopify?: boolean;
    rows?: Row[];
} = {}) {
    const rows: Row[] = [...(opts.rows ?? [])];
    let pack: Row | null = opts.pack === undefined
        ? { id: 'pack_1', organizationId: ORG, channelId: 'ch_wa', wabaId: WABA, autoActivate: true, origin: 'connect', version: 0, status: 'pending', stoppedReason: null, lastRunAt: null, settings: null }
        : opts.pack;
    const channel = opts.channel === undefined ? { id: 'ch_wa', metadata: {} } : opts.channel;
    const row = (patch: Row): Row => ({
        id: `tpl_${++seq}`, organizationId: ORG, wabaId: WABA, externalId: `M${seq}`, language: 'en', status: 'PENDING', category: 'UTILITY',
        requestedCategory: null, statusReason: null, rejectionInfo: null, qualityScore: null, packVersion: 1, packSource: 'collabo',
        libraryTemplateName: null, updatedAt: new Date(Date.now() + seq), ...patch,
    });
    const prisma = {
        templatePack: {
            findUnique: jest.fn(async ({ where }: any) => (pack && where.wabaId === pack.wabaId ? { ...pack } : null)),
            update: jest.fn(async ({ data }: any) => (pack = { ...pack!, ...data })),
        },
        channel: {
            findFirst: jest.fn(async ({ where }: any) => {
                if (where.platform === 'SHOPIFY') return opts.shopify ? { id: 'ch_shop' } : null;
                if (where.platform === 'WHATSAPP') return channel ? { ...channel, externalStoreId: WABA } : null;
                return null;
            }),
        },
        paymentAccount: { findFirst: jest.fn(async () => (opts.razorpay ? { id: 'pa_1' } : null)) },
        // The pack-settings statements (pack-settings.ts), applied to the in-memory row.
        $executeRaw: jest.fn(async (q: Prisma.Sql) => {
            if (!pack) return 0;
            const settings: Row = { ...(pack.settings ?? {}) };
            const v = q.values as any[];
            if (/jsonb_build_object/.test(q.sql)) settings[v[0]] = { ...(settings[v[0]] ?? {}), [v[3]]: JSON.parse(v[4]) };
            else if (/ - \?::text\[\]/.test(q.sql)) for (const key of v[0]) delete settings[key];
            else settings[v[0]] = JSON.parse(v[1]);
            pack = { ...pack, settings };
            return 1;
        }),
        messageTemplate: {
            findMany: jest.fn(async () => rows.filter((r) => r.packSlot)),
            findUnique: jest.fn(async ({ where }: any) => rows.find((r) => r.name === where.wabaId_name_language.name && r.language === where.wabaId_name_language.language) ?? null),
            count: jest.fn(async ({ where }: any) => rows.filter((r) => r.packSlot && where.status.in.includes(r.status)).length),
        },
    };
    const created: Array<{ via: 'library' | 'collabo'; name: string; fields: Row; draft?: Row; priority: Priority }> = [];
    const save = (name: string, fields: Row, status: string, category = 'UTILITY') => {
        const r = row({ name, ...fields, status, category });
        rows.push(r);
        return r;
    };
    const templates = {
        withAccountLock: jest.fn(async (_waba: string, fn: () => Promise<unknown>) => fn()),
        pull: jest.fn(async () => ({ synced: 0, removed: 0 })),
        channelFor: jest.fn(async () => ({ id: 'ch_wa', wabaId: WABA, metadata: {} })),
        createFromLibrary: jest.fn(async (_org: string, _ch: Row, t: Row, fields: Row, priority: Priority) => {
            created.push({ via: 'library', name: t.name, fields, priority });
            return save(t.name, fields, 'APPROVED');
        }),
        submit: jest.fn(async (_org: string, _ch: Row, draft: Row, o: Row) => {
            created.push({ via: 'collabo', name: draft.name, fields: o.pack, draft, priority: o.priority });
            return save(draft.name, o.pack, 'PENDING', draft.category);
        }),
        pullName: jest.fn(async (_org: string, _ch: Row, _name: string, _priority?: Priority): Promise<Row[]> => []),
        refreshStatus: jest.fn(async (_ch: Row, t: Row) => t),
    };
    const storage = {
        save: jest.fn(async () => ({ storageKey: `${ORG}/sample.pdf`, size: SAMPLE_INVOICE_PDF.length })),
        read: jest.fn(async () => SAMPLE_INVOICE_PDF),
    };
    const jobs = { ensure: jest.fn(), reconcile: jest.fn(), reconcileIn: jest.fn(), reconcileLater: jest.fn(), managedSync: jest.fn() };
    const service = new TemplatePackService(prisma as any, templates as any, storage as any, jobs as any, { get: () => APP } as any);
    service.spacingMs = 0;
    jest.spyOn(service['logger'], 'warn').mockImplementation(() => undefined);
    jest.spyOn(service['logger'], 'log').mockImplementation(() => undefined);
    return { service, prisma, templates, storage, jobs, created, rows, row, pack: () => pack };
}

const refusal = (message: string, subcode?: number) => new MetaGraphError(message, 'API_ERROR', 100, subcode, 400, { message, error_user_msg: message });

describe('the ensure job', () => {
    it('does nothing where no pack row exists', async () => {
        const w = world({ pack: null });
        await w.service.ensure(ORG, WABA, 'shopify');
        expect(w.templates.withAccountLock).not.toHaveBeenCalled();
        expect(w.created).toHaveLength(0);
        expect(w.jobs.managedSync).not.toHaveBeenCalled();
    });

    it('creates the core set in order, under the account lock, after syncing first', async () => {
        const w = world();
        await w.service.ensure(ORG, WABA, 'connect');
        expect(w.templates.withAccountLock).toHaveBeenCalledWith(WABA, expect.any(Function), expect.any(Number));
        expect(w.templates.pull).toHaveBeenCalledWith(ORG, expect.objectContaining({ wabaId: WABA }), { adopt: true });
        expect(w.templates.pull.mock.invocationCallOrder[0]).toBeLessThan(w.templates.createFromLibrary.mock.invocationCallOrder[0]);
        // Each at its slot's version: the till's bill is at 2.
        expect(w.created.map((c) => c.name)).toEqual(CORE.map((s) => (s.key === 'store_bill' ? 'collabo_store_bill_v2' : `collabo_${s.key}_v1`)));
        expect(w.created.find((c) => c.fields.packSlot === 'store_bill')!.fields.packVersion).toBe(2);
        expect(w.created.every((c) => c.priority === Priority.NORMAL)).toBe(true);
    });

    it('takes Meta’s library first where it fits, and Collabo’s wording otherwise', async () => {
        const w = world();
        await w.service.ensure(ORG, WABA, 'connect');
        const via = Object.fromEntries(w.created.map((c) => [c.fields.packSlot, c.via]));
        expect(via).toMatchObject({ order_confirmed: 'library', order_delivered: 'library', order_cancelled: 'library', order_shipped: 'collabo', cod_confirm: 'collabo' });
        const cancelled = w.templates.createFromLibrary.mock.calls.find((c) => c[2].name === 'collabo_order_cancelled_v1')!;
        expect(cancelled[2]).toMatchObject({ libraryTemplateName: 'order_canceled_3', buttonInputs: [{ type: 'URL', url: { base_url: `${APP}/t/{{1}}` } }] });
        expect(cancelled[3]).toEqual({ packSlot: 'order_cancelled', packVersion: 1, packSource: 'library', libraryTemplateName: 'order_canceled_3' });
    });

    it('saves Collabo’s templates with the pack fields, no starter and no author', async () => {
        const w = world();
        await w.service.ensure(ORG, WABA, 'connect');
        const [, , draft, o] = w.templates.submit.mock.calls.find((c) => c[2].name === 'collabo_cod_confirm_v1')!;
        expect(draft).toMatchObject({ language: 'en', category: 'UTILITY', parameterFormat: 'NAMED' });
        expect(o).toEqual({ createdById: null, starterKey: null, priority: Priority.NORMAL, pack: { packSlot: 'cod_confirm', packVersion: 1, packSource: 'collabo', libraryTemplateName: null } });
    });

    it('submits the GST invoice and the till’s bill with the bundled sample PDF, saved once in the organization’s storage', async () => {
        const w = world();
        await w.service.ensure(ORG, WABA, 'connect');
        expect(w.storage.save).toHaveBeenCalledTimes(1);
        expect(w.storage.save).toHaveBeenCalledWith(ORG, SAMPLE_INVOICE_PDF, 'application/pdf');
        const sample = { format: 'DOCUMENT', storageKey: `${ORG}/sample.pdf`, mime: 'application/pdf', filename: 'sample-invoice.pdf' };
        expect(w.created.find((c) => c.fields.packSlot === 'gst_invoice')!.draft!.header).toEqual(sample);
        const bill = w.created.find((c) => c.fields.packSlot === 'store_bill')!;
        expect(bill.draft!.header).toEqual(sample);
        expect(bill.draft!.buttons).toEqual([expect.objectContaining({ type: 'URL', text: 'View bill', url: `${APP}/b/{{1}}` })]);
    });

    it('falls back to Collabo’s wording when Meta refuses a library template', async () => {
        const w = world();
        w.templates.createFromLibrary.mockImplementationOnce(async () => { throw refusal('The template is not available in the library.'); });
        await w.service.ensure(ORG, WABA, 'connect');
        const confirmed = w.created.filter((c) => c.fields.packSlot === 'order_confirmed');
        expect(confirmed.map((c) => [c.via, c.name])).toEqual([['collabo', 'collabo_order_confirmed_v1']]);
    });

    it('adds the payment set with Razorpay and the store set with a connected Shopify store', async () => {
        const w = world({ razorpay: true, shopify: true });
        await w.service.ensure(ORG, WABA, 'razorpay');
        expect(w.created.map((c) => c.fields.packSlot)).toEqual([...CORE, ...PAYMENT, ...STORE].map((s) => s.key));
        expect(w.created.find((c) => c.fields.packSlot === 'cart_reminder_1')!.draft).toMatchObject({ category: 'MARKETING' });
    });

    it('skips slots the account already has, and is ready once every slot has a template, whatever its status', async () => {
        const w = world();
        const rejected = w.row({ name: 'collabo_review_request_v1', packSlot: 'review_request', status: 'REJECTED' });
        const live = CORE.filter((s) => s.key !== 'review_request').map((s) =>
            w.row({ name: `collabo_${s.key}_v${slotVersion(s)}`, packSlot: s.key, packVersion: slotVersion(s), status: 'PENDING' }));
        w.rows.push(rejected, ...live);
        // Its one replacement is used already.
        w.pack()!.settings = { replaced: { review_request: 1 } };
        await w.service.ensure(ORG, WABA, 'backfill');
        expect(w.created).toHaveLength(0);
        expect(w.pack()).toMatchObject({ status: 'ready', version: TEMPLATE_PACK_VERSION });
        expect(w.pack()!.lastRunAt).toBeInstanceOf(Date);
        expect(w.jobs.managedSync).toHaveBeenCalledWith(ORG);
        expect(w.jobs.reconcileLater).toHaveBeenCalledWith(ORG, WABA);
    });

    it('brings an account set up at pack version 1 without an online store up to version 3 with the till’s bill alone, its version 1 left as it is', async () => {
        const w = world({ pack: {
            id: 'pack_1', organizationId: ORG, channelId: 'ch_wa', wabaId: WABA, autoActivate: false, origin: 'backfill', version: 1, status: 'ready',
            stoppedReason: null, lastRunAt: null, settings: { sampleInvoice: `${ORG}/sample.pdf` },
        } });
        // Every template the pack made at version 1, whatever Meta made of them since.
        w.rows.push(...CORE.map((s) => w.row({ name: `collabo_${s.key}_v1`, packSlot: s.key, status: s.key === 'cod_confirm' ? 'PENDING' : 'APPROVED' })));
        expect(TEMPLATE_PACK_VERSION).toBe(3);
        await w.service.ensure(ORG, WABA, 'backfill');
        expect(w.created.map((c) => c.name)).toEqual(['collabo_store_bill_v2']);
        expect(w.created[0]).toMatchObject({ via: 'collabo', fields: { packSlot: 'store_bill', packVersion: 2, packSource: 'collabo', libraryTemplateName: null }, priority: Priority.BULK });
        // The sample saved for the GST invoice is reused.
        expect(w.created[0].draft!.header).toEqual({ format: 'DOCUMENT', storageKey: `${ORG}/sample.pdf`, mime: 'application/pdf', filename: 'sample-invoice.pdf' });
        expect(w.storage.save).not.toHaveBeenCalled();
        expect(w.rows.find((r) => r.name === 'collabo_store_bill_v1')).toMatchObject({ status: 'APPROVED', packVersion: 1 });
        expect(w.pack()).toMatchObject({ status: 'ready', version: 3 });

        // Started again: nothing more.
        w.created.length = 0;
        await w.service.ensure(ORG, WABA, 'backfill');
        expect(w.created).toHaveLength(0);
    });

    it('makes the till’s bill at version 2 where Meta turned down or refused version 1, and leaves it alone once refused at 2', async () => {
        const others = (w: ReturnType<typeof world>) =>
            w.rows.push(...CORE.filter((s) => s.key !== 'store_bill').map((s) => w.row({ name: `collabo_${s.key}_v1`, packSlot: s.key, status: 'APPROVED' })));

        const rejected = world();
        others(rejected);
        rejected.rows.push(rejected.row({ name: 'collabo_store_bill_v1', packSlot: 'store_bill', status: 'REJECTED' }));
        await rejected.service.ensure(ORG, WABA, 'backfill');
        expect(rejected.created.map((c) => c.name)).toEqual(['collabo_store_bill_v2']);

        const refusedAt1 = world();
        others(refusedAt1);
        refusedAt1.pack()!.settings = { refused: { store_bill: { version: 1, reason: 'No', at: 'x' } } };
        await refusedAt1.service.ensure(ORG, WABA, 'backfill');
        expect(refusedAt1.created.map((c) => c.name)).toEqual(['collabo_store_bill_v2']);

        const refusedAt2 = world();
        others(refusedAt2);
        refusedAt2.pack()!.settings = { refused: { store_bill: { version: 2, reason: 'No', at: 'x' } } };
        await refusedAt2.service.ensure(ORG, WABA, 'backfill');
        expect(refusedAt2.created).toHaveLength(0);
        expect(refusedAt2.pack()).toMatchObject({ status: 'ready', version: 3 });
        const slot = (await refusedAt2.service.view(ORG)).slots.find((x) => x.slot === 'store_bill')!;
        expect(slot).toMatchObject({ state: 'attention', template: null, reason: 'Meta did not accept this template: No' });
    });

    it('runs at bulk priority for the start-up backfill', async () => {
        const w = world();
        await w.service.ensure(ORG, WABA, 'backfill');
        expect(w.created.every((c) => c.priority === Priority.BULK)).toBe(true);
    });

    it('adopts a name Meta already holds when it is the pack’s own template', async () => {
        const w = world();
        w.templates.createFromLibrary.mockImplementationOnce(async () => { throw refusal('Content in This Language Already Exists', 2388024); });
        w.templates.pullName.mockImplementationOnce(async (): Promise<Row[]> => {
            const adopted = w.row({ name: 'collabo_order_confirmed_v1', packSlot: 'order_confirmed', packSource: 'library', libraryTemplateName: 'order_confirmed', status: 'APPROVED' });
            w.rows.push(adopted);
            return [adopted];
        });
        await w.service.ensure(ORG, WABA, 'connect');
        expect(w.templates.pullName).toHaveBeenCalledWith(ORG, expect.objectContaining({ wabaId: WABA }), 'collabo_order_confirmed_v1', Priority.NORMAL);
        expect(w.created.filter((c) => c.fields.packSlot === 'order_confirmed')).toHaveLength(0);
    });

    it('moves to the next version for a name taken by something else, at Meta or here', async () => {
        const w = world();
        w.rows.push(w.row({ name: 'collabo_cod_confirm_v1', packSlot: null }));
        w.templates.createFromLibrary.mockImplementationOnce(async () => { throw refusal('Content in This Language Already Exists', 2388024); });
        await w.service.ensure(ORG, WABA, 'connect');
        expect(w.created.find((c) => c.fields.packSlot === 'order_confirmed')).toMatchObject({ name: 'collabo_order_confirmed_v2', fields: { packVersion: 2 } });
        expect(w.created.find((c) => c.fields.packSlot === 'cod_confirm')).toMatchObject({ name: 'collabo_cod_confirm_v2', fields: { packVersion: 2 } });
    });

    it('stops at Meta’s rate limit, keeps what it made, and tries again in an hour', async () => {
        const w = world();
        w.templates.submit
            .mockImplementationOnce(async (_o: string, _c: Row, draft: Row, o: Row) => {
                w.created.push({ via: 'collabo', name: draft.name, fields: o.pack, priority: o.priority });
                return w.row({ name: draft.name, ...o.pack });
            })
            .mockImplementationOnce(async () => { throw new RateLimitedError({ platform: 'meta', kind: 'buc', id: WABA }, Date.now() + 60_000, 'BREAKER', 80007); });
        await w.service.ensure(ORG, WABA, 'connect');
        expect(w.created.map((c) => c.fields.packSlot)).toEqual(['order_confirmed', 'cod_confirm']);
        expect(w.jobs.ensure).toHaveBeenCalledWith(ORG, WABA, 'connect', 3600_000);
        expect(w.pack()).toMatchObject({ status: 'running', version: 0 });
    });

    it('treats Meta’s template-creation limit as a rate limit too', async () => {
        const w = world();
        w.templates.createFromLibrary.mockImplementationOnce(async () => { throw refusal('You can only create 100 message templates per hour.'); });
        await w.service.ensure(ORG, WABA, 'connect');
        expect(w.created).toHaveLength(0);
        expect(w.jobs.ensure).toHaveBeenCalledWith(ORG, WABA, 'connect', 3600_000);
    });

    it('stops the pack at Meta’s limit on the number of templates', async () => {
        const w = world();
        w.templates.createFromLibrary.mockImplementationOnce(async () => { throw refusal('The maximum number of message templates has been reached for this account.'); });
        await w.service.ensure(ORG, WABA, 'connect');
        expect(w.pack()).toMatchObject({ status: 'stopped', stoppedReason: expect.stringMatching(/limit on message templates/) });
        expect(w.created).toHaveLength(0);
    });

    it('stops with a plain reason when WhatsApp is disconnected, or Meta restricts utility templates', async () => {
        const off = world({ channel: null });
        await off.service.ensure(ORG, WABA, 'backfill');
        expect(off.pack()).toMatchObject({ status: 'stopped', stoppedReason: expect.stringMatching(/WhatsApp is not connected/) });

        const restricted = world({ channel: { id: 'ch_wa', metadata: { accountRestrictions: [{ restriction_type: 'RESTRICTED_UTILITY_TEMPLATES', expiration: Date.now() / 1000 + 3600 }] } } });
        await restricted.service.ensure(ORG, WABA, 'connect');
        expect(restricted.pack()).toMatchObject({ status: 'stopped', stoppedReason: expect.stringMatching(/restricting utility templates/) });
        expect(restricted.created).toHaveLength(0);
    });

    it('stops the run on a request that got no answer, for the next attempt to adopt what Meta made', async () => {
        const w = world();
        w.templates.createFromLibrary.mockImplementationOnce(async () => { throw new MetaGraphError('timed out', 'TIMEOUT'); });
        await expect(w.service.ensure(ORG, WABA, 'connect')).rejects.toThrow('timed out');
        expect(w.created).toHaveLength(0);
    });

    it('creates one template at a time, a little apart', async () => {
        const w = world();
        w.service.spacingMs = 40;
        const at: number[] = [];
        w.templates.createFromLibrary.mockImplementation(async (_o: string, _c: Row, t: Row, fields: Row) => {
            at.push(Date.now());
            return (w.rows.push(w.row({ name: t.name, ...fields, status: 'APPROVED' })), w.rows[w.rows.length - 1]);
        });
        w.templates.submit.mockImplementation(async (_o: string, _c: Row, draft: Row, o: Row) => {
            at.push(Date.now());
            return (w.rows.push(w.row({ name: draft.name, ...o.pack })), w.rows[w.rows.length - 1]);
        });
        await w.service.ensure(ORG, WABA, 'connect');
        expect(at).toHaveLength(CORE.length);
        for (let i = 1; i < at.length; i++) expect(at[i] - at[i - 1]).toBeGreaterThanOrEqual(35);
    });
});

describe('never the same wording twice', () => {
    it('a slot with no library variant whose wording Meta rejected gets nothing more', async () => {
        const w = world();
        w.rows.push(w.row({ name: 'collabo_cod_confirm_v1', packSlot: 'cod_confirm', status: 'REJECTED' }));
        await w.service.ensure(ORG, WABA, 'manual');
        expect(w.created.filter((c) => c.fields.packSlot === 'cod_confirm')).toHaveLength(0);
    });

    it('a rejected slot with an unused library variant is replaced from it once, at the next version', async () => {
        const w = world();
        w.rows.push(w.row({ name: 'collabo_order_shipped_v1', packSlot: 'order_shipped', status: 'REJECTED' }));
        await w.service.ensure(ORG, WABA, 'manual');
        const shipped = w.created.filter((c) => c.fields.packSlot === 'order_shipped');
        expect(shipped.map((c) => [c.via, c.name])).toEqual([['library', 'collabo_order_shipped_v2']]);
        // Spent at the slot's version, 1.
        expect(w.pack()!.settings.replaced).toEqual({ order_shipped: 1 });
        // Merged into its own key in Postgres, never a read-modify-write of the settings.
        const sql = w.prisma.$executeRaw.mock.calls.map((c) => c[0] as Prisma.Sql).find((q) => q.values[0] === 'replaced')!;
        expect(sql.sql.replace(/\s+/g, ' ')).toMatch(/UPDATE "template_packs" SET "settings" = jsonb_set\(/);
        expect(sql.values.slice(0, 5)).toEqual(['replaced', 'replaced', 'replaced', 'order_shipped', '1']);

        // The replacement is rejected too: nothing more, from either job.
        w.rows.find((r) => r.name === 'collabo_order_shipped_v2')!.status = 'REJECTED';
        w.created.length = 0;
        await w.service.ensure(ORG, WABA, 'manual');
        await w.service.reconcile(ORG, WABA);
        expect(w.created.filter((c) => c.fields.packSlot === 'order_shipped')).toHaveLength(0);
    });

    it('keeps the slot’s one replacement for the next run when Meta’s rate limit stops it', async () => {
        const w = world();
        w.rows.push(w.row({ name: 'collabo_order_shipped_v1', packSlot: 'order_shipped', status: 'REJECTED' }));
        w.templates.createFromLibrary
            .mockImplementationOnce(async (_o: string, _c: Row, t: Row, fields: Row) => (w.rows.push(w.row({ name: t.name, ...fields, status: 'APPROVED' })), w.rows[w.rows.length - 1]))
            .mockImplementationOnce(async () => { throw new RateLimitedError({ platform: 'meta', kind: 'buc', id: WABA }, Date.now() + 60_000, 'BREAKER', 80007); });
        await w.service.ensure(ORG, WABA, 'manual');
        expect(w.jobs.ensure).toHaveBeenCalledWith(ORG, WABA, 'manual', 3600_000);
        expect(w.pack()!.settings?.replaced?.order_shipped).toBeUndefined();
        w.created.length = 0;
        await w.service.ensure(ORG, WABA, 'manual');
        expect(w.created.filter((c) => c.fields.packSlot === 'order_shipped').map((c) => [c.via, c.name])).toEqual([['library', 'collabo_order_shipped_v2']]);
        expect(w.pack()!.settings.replaced).toEqual({ order_shipped: 1 });
    });

    it('a replacement spent at the slot’s version stays spent when the pack version moves on', async () => {
        const w = world({ pack: {
            id: 'pack_1', organizationId: ORG, channelId: 'ch_wa', wabaId: WABA, autoActivate: false, origin: 'backfill', version: 1, status: 'ready',
            stoppedReason: null, lastRunAt: null, settings: { replaced: { order_shipped: 1 } },
        } });
        // Collabo's wording rejected, and its library replacement deleted since: the slot has had its one replacement.
        w.rows.push(
            w.row({ name: 'collabo_order_shipped_v1', packSlot: 'order_shipped', status: 'REJECTED' }),
            w.row({ name: 'collabo_order_shipped_v2', packSlot: 'order_shipped', packVersion: 2, packSource: 'library', libraryTemplateName: 'order_shipped', status: 'DELETED' }),
        );
        await w.service.ensure(ORG, WABA, 'backfill');
        await w.service.reconcile(ORG, WABA);
        expect(w.created.filter((c) => c.fields.packSlot === 'order_shipped')).toHaveLength(0);
    });
});

describe('the reconcile job', () => {
    const full = (w: ReturnType<typeof world>, patch: Record<string, Row> = {}) =>
        w.rows.push(...CORE.map((s) => w.row({ name: `collabo_${s.key}_v1`, packSlot: s.key, status: 'APPROVED', ...(patch[s.key] ?? {}) })));

    it('re-reads every pack template still with Meta, and always lets the automations follow', async () => {
        const w = world();
        full(w, { cod_confirm: { status: 'PENDING' }, order_shipped: { status: 'PAUSED' } });
        await w.service.reconcile(ORG, WABA);
        expect(w.templates.refreshStatus.mock.calls.map((c) => c[1].packSlot).sort()).toEqual(['cod_confirm', 'order_shipped']);
        expect(w.created).toHaveLength(0);
        expect(w.jobs.managedSync).toHaveBeenCalledWith(ORG);
    });

    it('replaces a rejected template from an unused library variant, once', async () => {
        const w = world();
        full(w, { order_shipped: { status: 'REJECTED', rejectionInfo: { reason: 'Too promotional' } } });
        await w.service.reconcile(ORG, WABA);
        expect(w.created.map((c) => [c.via, c.name])).toEqual([['library', 'collabo_order_shipped_v2']]);
        w.rows.find((r) => r.name === 'collabo_order_shipped_v2')!.status = 'REJECTED';
        await w.service.reconcile(ORG, WABA);
        expect(w.created).toHaveLength(1);
    });

    it('replaces a utility template Meta approved as marketing when a library variant is left, and keeps it otherwise', async () => {
        const w = world();
        full(w, { order_shipped: { category: 'MARKETING', requestedCategory: 'UTILITY' }, out_for_delivery: { category: 'MARKETING', requestedCategory: 'UTILITY' } });
        await w.service.reconcile(ORG, WABA);
        expect(w.created.map((c) => c.name)).toEqual(['collabo_order_shipped_v2']);
    });

    it('leaves a paused template alone, and a disabled one is handled as rejected', async () => {
        const w = world();
        full(w, { order_shipped: { status: 'DISABLED' }, order_delivered: { status: 'PAUSED' } });
        await w.service.reconcile(ORG, WABA);
        expect(w.created.map((c) => c.name)).toEqual(['collabo_order_shipped_v2']);
    });

    it('stops the pack when Meta reports its template limit', async () => {
        const w = world();
        full(w, { optin_confirmed: { status: 'LIMIT_EXCEEDED' } });
        await w.service.reconcile(ORG, WABA);
        expect(w.pack()).toMatchObject({ status: 'stopped', stoppedReason: expect.stringMatching(/limit on message templates/) });
        expect(w.jobs.managedSync).toHaveBeenCalledWith(ORG);
    });
});

describe('a slot left alone until Repair', () => {
    const refusedByMeta = () => {
        const err = new MetaGraphError('(#100) Invalid parameter', 'API_ERROR', 100, 2388072, 400, {
            message: '(#100) Invalid parameter',
            error_user_msg: 'The body text reads as promotional for a utility template.',
        });
        return err;
    };

    it('records the slot Meta refused every variant of with Meta’s words, and counts it as handled', async () => {
        const w = world();
        w.templates.submit.mockImplementation(async (_o: string, _c: Row, draft: Row, o: Row) => {
            if (o.pack.packSlot === 'cod_confirm') throw refusedByMeta();
            w.created.push({ via: 'collabo', name: draft.name, fields: o.pack, draft, priority: o.priority });
            return (w.rows.push(w.row({ name: draft.name, ...o.pack })), w.rows[w.rows.length - 1]);
        });
        await w.service.ensure(ORG, WABA, 'connect');
        expect(w.pack()!.settings.refused).toEqual({
            cod_confirm: { version: 1, reason: 'The body text reads as promotional for a utility template.', at: expect.any(String) },
        });
        expect(w.pack()).toMatchObject({ status: 'ready', version: TEMPLATE_PACK_VERSION });

        const before = w.templates.submit.mock.calls.length;
        await w.service.ensure(ORG, WABA, 'backfill');
        expect(w.templates.submit.mock.calls.length).toBe(before);

        const slot = (await w.service.view(ORG)).slots.find((x) => x.slot === 'cod_confirm')!;
        expect(slot).toMatchObject({ state: 'attention', template: null, reason: 'Meta did not accept this template: The body text reads as promotional for a utility template.' });
    });

    it('Repair tries a refused or deleted slot again', async () => {
        const w = world({ pack: {
            id: 'pack_1', organizationId: ORG, channelId: 'ch_wa', wabaId: WABA, autoActivate: false, origin: 'backfill', version: 1, status: 'ready',
            stoppedReason: null, lastRunAt: null,
            settings: { refused: { cod_confirm: { version: TEMPLATE_PACK_VERSION, reason: 'No', at: 'x' } }, removed: { order_shipped: true }, requeues: 5, replaced: { review_request: 1 }, cartDiscount: { code: 'SAVE', text: '10%', validDays: 3 } },
        } });
        await w.service.start(ORG);
        expect(w.pack()!.settings).toEqual({ replaced: { review_request: 1 }, cartDiscount: { code: 'SAVE', text: '10%', validDays: 3 } });
        expect(w.jobs.ensure).toHaveBeenCalledWith(ORG, WABA, 'manual');
        await w.service.ensure(ORG, WABA, 'manual');
        expect(w.created.map((c) => c.fields.packSlot)).toEqual(expect.arrayContaining(['cod_confirm', 'order_shipped']));
    });

    it('a slot the merchant deleted is made by neither ensure nor reconcile, and the pack is ready without it', async () => {
        const w = world();
        w.pack()!.settings = { removed: { order_shipped: true } };
        await w.service.ensure(ORG, WABA, 'shopify');
        expect(w.created.some((c) => c.fields.packSlot === 'order_shipped')).toBe(false);
        expect(w.pack()).toMatchObject({ status: 'ready' });
        const slot = (await w.service.view(ORG)).slots.find((x) => x.slot === 'order_shipped')!;
        expect(slot).toMatchObject({ state: 'not_created', reason: 'You deleted this template. Choose Repair to create it again.' });

        // An older version Meta rejected is not replaced either.
        w.rows.push(w.row({ name: 'collabo_order_shipped_v1', packSlot: 'order_shipped', status: 'REJECTED' }));
        w.created.length = 0;
        await w.service.reconcile(ORG, WABA);
        expect(w.created).toHaveLength(0);
    });

    it('stops with Meta’s auth refusal at the sync, instead of failing five times', async () => {
        const w = world();
        w.templates.pull.mockRejectedValueOnce(new MetaGraphError('Error validating access token', 'AUTH_FAILED', 190, undefined, 401));
        await expect(w.service.ensure(ORG, WABA, 'connect')).resolves.toBeUndefined();
        expect(w.pack()).toMatchObject({ status: 'stopped', stoppedReason: expect.stringMatching(/no longer accepts Collabo's access/) });
        expect(w.created).toHaveLength(0);
    });

    it('saves the sample invoice PDF once, and again only when the file is gone', async () => {
        const w = world();
        const pack = w.pack() as any;
        const settings: Row = {};
        expect(await w.service['sampleInvoice'](pack, settings)).toBe(`${ORG}/sample.pdf`);
        expect(await w.service['sampleInvoice'](pack, settings)).toBe(`${ORG}/sample.pdf`);
        expect(w.storage.save).toHaveBeenCalledTimes(1);
        expect(w.pack()!.settings.sampleInvoice).toBe(`${ORG}/sample.pdf`);
        w.storage.read.mockRejectedValueOnce(new Error('File not found'));
        await w.service['sampleInvoice'](pack, settings);
        expect(w.storage.save).toHaveBeenCalledTimes(2);
    });
});

describe('names already used', () => {
    it('adopts a row of ours a plain sync saved without pack fields, instead of making a duplicate', async () => {
        const w = world();
        w.rows.push(w.row({ name: 'collabo_cod_confirm_v1', packSlot: null, status: 'APPROVED' }));
        w.templates.pullName.mockImplementation(async (_o: string, _c: Row, name: string): Promise<Row[]> => {
            const held = w.rows.find((r) => r.name === name)!;
            Object.assign(held, { packSlot: 'cod_confirm', packVersion: 1, packSource: 'collabo' });
            return [held];
        });
        await w.service.ensure(ORG, WABA, 'connect');
        expect(w.templates.pullName).toHaveBeenCalledWith(ORG, expect.anything(), 'collabo_cod_confirm_v1', Priority.NORMAL);
        expect(w.created.filter((c) => c.fields.packSlot === 'cod_confirm')).toHaveLength(0);
    });

    it('moves past a name another app’s template holds (one it does not adopt)', async () => {
        const w = world();
        w.rows.push(w.row({ name: 'collabo_order_shipped_v1', packSlot: null, status: 'APPROVED' }));
        w.templates.pullName.mockImplementation(async (_o: string, _c: Row, name: string): Promise<Row[]> => [w.rows.find((r) => r.name === name)!]);
        await w.service.ensure(ORG, WABA, 'connect');
        expect(w.created.filter((c) => c.fields.packSlot === 'order_shipped').map((c) => c.name)).toEqual(['collabo_order_shipped_v2']);
    });
});

describe('a day of Meta’s limits', () => {
    const limited = () => new RateLimitedError({ platform: 'meta', kind: 'buc', id: WABA }, Date.now() + 60_000, 'BREAKER', 80007);

    it('counts each hourly retry, and a run that finishes starts the count again', async () => {
        const w = world();
        w.pack()!.settings = { requeues: 3 };
        w.templates.createFromLibrary.mockImplementationOnce(async () => { throw limited(); });
        await w.service.ensure(ORG, WABA, 'connect');
        expect(w.pack()!.settings.requeues).toBe(4);
        expect(w.jobs.ensure).toHaveBeenCalledWith(ORG, WABA, 'connect', 3600_000);
        await w.service.ensure(ORG, WABA, 'connect');
        expect(w.pack()!.settings.requeues).toBeUndefined();
    });

    it('stops with a plain reason after a day of them', async () => {
        const w = world();
        w.pack()!.settings = { requeues: 24 };
        w.templates.createFromLibrary.mockImplementationOnce(async () => { throw limited(); });
        await w.service.ensure(ORG, WABA, 'connect');
        expect(w.pack()).toMatchObject({ status: 'stopped', stoppedReason: expect.stringMatching(/limiting new templates .* for a day/) });
        expect(w.jobs.ensure).not.toHaveBeenCalled();
    });
});

describe('what the templates page shows', () => {
    it('a state per slot of the sets that apply, the pack, and the counts', async () => {
        const w = world({ razorpay: true });
        w.rows.push(
            w.row({ name: 'collabo_order_confirmed_v1', packSlot: 'order_confirmed', status: 'APPROVED', packSource: 'library', libraryTemplateName: 'order_confirmed' }),
            w.row({ name: 'collabo_cod_confirm_v1', packSlot: 'cod_confirm', status: 'PENDING' }),
            w.row({ name: 'collabo_order_shipped_v1', packSlot: 'order_shipped', status: 'REJECTED', rejectionInfo: { reason: 'INVALID_FORMAT', recommendation: 'Fix it' } }),
            w.row({ name: 'collabo_out_for_delivery_v1', packSlot: 'out_for_delivery', status: 'APPROVED', category: 'MARKETING', requestedCategory: 'UTILITY' }),
            w.row({ name: 'collabo_order_delivered_v1', packSlot: 'order_delivered', status: 'PAUSED' }),
        );
        const view = await w.service.view(ORG);
        expect(view.pack).toMatchObject({ status: 'pending', origin: 'connect', autoActivate: true, version: 0, cartDiscount: null });
        expect(view.sets).toEqual(['core', 'payment']);
        expect(view.slots.map((s) => s.slot)).toEqual([...CORE, ...PAYMENT].map((s) => s.key));
        const by = Object.fromEntries(view.slots.map((s) => [s.slot, s]));
        expect(by.order_confirmed).toMatchObject({ state: 'approved', template: { source: 'library', status: 'APPROVED', packVersion: 1 } });
        expect(by.cod_confirm.state).toBe('pending');
        expect(by.order_shipped).toMatchObject({ state: 'attention', template: { rejectionInfo: { reason: 'INVALID_FORMAT', recommendation: 'Fix it' } } });
        expect(by.out_for_delivery).toMatchObject({ state: 'attention', template: { category: 'MARKETING', requestedCategory: 'UTILITY' } });
        expect(by.order_delivered.state).toBe('paused');
        expect(by.payment_link).toMatchObject({ state: 'not_created', template: null, set: 'payment', title: 'Payment link' });
        expect(view.counts).toEqual({ total: CORE.length + PAYMENT.length, approved: 1, pending: 1, attention: 2 });
    });

    it('no pack row: the slots, and nothing to report about a pack', async () => {
        const view = await world({ pack: null }).service.view(ORG);
        expect(view.pack).toBeNull();
        expect(view.slots.every((s) => s.state === 'not_created')).toBe(true);
    });

    it('setting it up by hand makes a pack whose automations wait for the merchant, and queues it', async () => {
        const w = world({ pack: null });
        (w.prisma.templatePack as any).create = jest.fn(async () => ({}));
        await w.service.start(ORG);
        expect((w.prisma.templatePack as any).create).toHaveBeenCalledWith({ data: { organizationId: ORG, channelId: 'ch_wa', wabaId: WABA, autoActivate: false, origin: 'manual' } });
        expect(w.jobs.ensure).toHaveBeenCalledWith(ORG, WABA, 'manual');
    });
});

describe('pack helpers', () => {
    it('reads a utility restriction only while it lasts', () => {
        const now = Date.now();
        expect(utilityRestricted({ accountRestrictions: [{ restriction_type: 'RATE_LIMITED_UTILITY_TEMPLATE_MESSAGING' }] }, now)).toBe(true);
        expect(utilityRestricted({ accountRestrictions: [{ restriction_type: 'RESTRICTED_UTILITY_TEMPLATES', expiration: now / 1000 - 60 }] }, now)).toBe(false);
        expect(utilityRestricted({ accountRestrictions: [{ restriction_type: 'RESTRICTED_BIZ_INITIATED_MESSAGING' }] }, now)).toBe(false);
        expect(utilityRestricted(null, now)).toBe(false);
    });

    it('shows the approved template a slot sends with over a newer one in review', () => {
        const w = world();
        const sending = w.row({ name: 'collabo_order_shipped_v1', packSlot: 'order_shipped', status: 'APPROVED' });
        const review = w.row({ name: 'collabo_order_shipped_v2', packSlot: 'order_shipped', packVersion: 2, status: 'PENDING' });
        expect(slotState([sending, review] as any, { key: 'order_shipped', category: 'UTILITY' })).toEqual({ state: 'approved', template: sending });
    });

    it('counts a refusal at the slot’s own version only', () => {
        const refused = (version: number) => ({ refused: { store_bill: { version, reason: 'No', at: 'x' } } });
        const bill = templatePack(APP).find((s) => s.key === 'store_bill')!;
        expect(slotState([], bill, refused(1)).state).toBe('not_created');
        expect(slotState([], bill, refused(2)).state).toBe('attention');
        expect(slotState([], { key: 'cod_confirm', category: 'UTILITY' }, { refused: { cod_confirm: { version: 1, reason: 'No', at: 'x' } } }).state).toBe('attention');
    });
});
