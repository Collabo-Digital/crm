import { Prisma } from '@prisma/client';
import { AutomationService } from './automation.service';

describe('AutomationService: a sheet trigger going live', () => {
    const steps = [
        { id: 't', type: 'trigger', config: { channel: 'whatsapp', event: 'sheet_row', sheetId: 'sh1', phoneField: 'Phone' } },
        { id: 'n', type: 'add_note', config: { text: 'New lead {{sheet.phone}}' } },
    ];
    function service(watchedByOthers: number) {
        const row = {
            id: 'a1',
            organizationId: 'o',
            status: 'PAUSED',
            version: 1,
            publishedVersionId: 'v1',
            definition: { steps },
            settings: { oncePerContact: 'ever' },
            platform: 'WHATSAPP',
            channelId: 'ch',
            triggers: [{ triggerType: 'crm.sheet.row', subjectId: 'sh1' }],
            publishedVersion: null,
        };
        const db = {
            automation: { findFirst: jest.fn(async () => row), update: jest.fn(async () => ({})) },
            automationTrigger: { count: jest.fn(async () => watchedByOthers), updateMany: jest.fn(async () => ({})), deleteMany: jest.fn(), upsert: jest.fn() },
            automationVersion: { create: jest.fn(async () => ({ id: 'v2' })) },
            googleSheet: { updateMany: jest.fn(async () => ({ count: 1 })), findMany: jest.fn(async () => [{ id: 'sh1' }]) },
            channelMedia: { findMany: jest.fn(async () => []), findUnique: jest.fn(async () => null) },
            $executeRaw: jest.fn(),
        };
        const prisma = { ...db, $transaction: jest.fn(async (arg: unknown) => (typeof arg === 'function' ? arg(db) : Promise.all(arg as unknown[]))) };
        const s = new AutomationService(prisma as never, {} as never, { assertCanActivateAutomation: jest.fn() } as never);
        jest.spyOn(s, 'findOne').mockResolvedValue({} as never);
        return { s, db };
    }
    const viewer = { userId: 'u1' };

    it.each(['resume', 'publish'] as const)('on %s, reads an unwatched sheet from its end, so rows added meanwhile start nothing', async (how) => {
        const { s, db } = service(0);
        await s[how]('a1', 'o', viewer);
        expect(db.automationTrigger.count).toHaveBeenCalledWith({ where: expect.objectContaining({ triggerType: 'crm.sheet.row', subjectId: 'sh1', isActive: true }) });
        expect(db.googleSheet.updateMany).toHaveBeenCalledWith({ where: { id: 'sh1', organizationId: 'o' }, data: { seenRows: null } });
    });

    it.each(['resume', 'publish'] as const)('on %s, keeps the place of a sheet another live automation reads', async (how) => {
        const { s, db } = service(1);
        await s[how]('a1', 'o', viewer);
        expect(db.googleSheet.updateMany).not.toHaveBeenCalled();
    });
});

describe('AutomationService: the recommended pack’s system paths', () => {
    const steps = [
        { id: 'pk_trigger', type: 'trigger', config: { channel: 'whatsapp', event: 'order_fulfilled', skipPos: true } },
        { id: 'pk_send', type: 'send_message', config: { kind: 'template', templateSlot: 'order_shipped' } },
    ];
    function service(definition: unknown = { steps }) {
        const row = {
            id: 'a1', organizationId: 'o', status: 'DRAFT', version: 0, publishedVersionId: null, definition, settings: { oncePerContact: 'ever' },
            platform: 'WHATSAPP', channelId: 'ch', triggers: [], publishedVersion: null,
        };
        const db = {
            automation: { findFirst: jest.fn(async () => row), update: jest.fn(async () => ({})), create: jest.fn(async () => ({ id: 'a_new' })), updateMany: jest.fn(async () => ({ count: 0 })) },
            automationTrigger: { count: jest.fn(async () => 0), updateMany: jest.fn(), deleteMany: jest.fn(), upsert: jest.fn() },
            automationVersion: { create: jest.fn(async () => ({ id: 'v1' })) },
            channelMedia: { findMany: jest.fn(async () => []), findUnique: jest.fn(async () => null) },
            $executeRaw: jest.fn(),
        };
        const prisma = { ...db, $transaction: jest.fn(async (arg: unknown) => (typeof arg === 'function' ? arg(db) : Promise.all(arg as unknown[]))) };
        return { s: new AutomationService(prisma as never, {} as never, { assertCanActivateAutomation: jest.fn() } as never), db };
    }

    it('makes a draft nobody owns, checked like a saved draft', async () => {
        const { s, db } = service();
        await expect(s.createSystem('o', { packKey: 'order_shipped', name: 'Order shipped', description: 'd', channelId: 'ch', steps: steps as never, activateWhenReady: true })).resolves.toEqual({ id: 'a_new' });
        expect(db.automation.create).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ organizationId: 'o', ownerUserId: null, status: 'DRAFT', packKey: 'order_shipped', activateWhenReady: true, platform: 'WHATSAPP' }),
        }));
        await expect(s.createSystem('o', { packKey: 'x', name: 'x', description: 'x', channelId: 'ch', steps: [{ id: 'n', type: 'add_note', config: {} }] as never, activateWhenReady: false })).rejects.toThrow('first step must be the trigger');
        db.automation.create.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' }));
        await expect(s.createSystem('o', { packKey: 'order_shipped', name: 'x', description: 'x', channelId: 'ch', steps: steps as never, activateWhenReady: true })).resolves.toBeNull();
    });

    it('publishes with nobody behind it, still refusing a draft with issues', async () => {
        const { s, db } = service();
        await expect(s.publishSystem('a1', 'o', { steps })).resolves.toEqual([]);
        expect(db.automationVersion.create).toHaveBeenCalledWith({ data: expect.objectContaining({ publishedByUserId: null, version: 1 }) });
        expect(db.automation.update).toHaveBeenCalledWith({ where: { id: 'a1' }, data: expect.objectContaining({ status: 'ACTIVE', activateWhenReady: false }) });
        expect(db.automationTrigger.upsert).toHaveBeenCalledWith(expect.objectContaining({ create: expect.objectContaining({ triggerType: 'crm.order.fulfilled', config: expect.objectContaining({ skipPos: true }) }) }));

        const brokenDraft = { steps: [steps[0], { id: 'pk_send', type: 'send_message', config: { kind: 'template', templateSlot: 'gone' } }] };
        const broken = service(brokenDraft);
        await expect(broken.s.publishSystem('a1', 'o', brokenDraft)).resolves.toEqual([expect.objectContaining({ code: 'template_slot_unknown' })]);
        expect(broken.db.automationVersion.create).not.toHaveBeenCalled();
    });

    it('publishes only the draft it was asked to, and saves over only the draft it read', async () => {
        // The merchant saved an edit after the sync read the draft: it stays a draft.
        const { s, db } = service({ steps: [steps[0], { id: 'pk_send', type: 'send_message', config: { kind: 'template', templateId: 'tpl_mine' } }] });
        await expect(s.publishSystem('a1', 'o', { steps })).resolves.toBeNull();
        expect(db.automationVersion.create).not.toHaveBeenCalled();

        const save = service();
        await expect(save.s.saveSystemDefinition('a1', 'o', steps as never, { steps: [] })).resolves.toBeNull();
        expect(save.db.automation.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ definition: { equals: { steps: [] } } }) }));
    });
});

describe('AutomationService: the plan\u2019s active automation limit', () => {
    function service(row: Record<string, unknown>, options: { isOverLimit?: boolean } = {}) {
        const db = {
            automation: { findFirst: jest.fn().mockResolvedValue({ ...row, triggers: [], publishedVersion: null }), update: jest.fn().mockResolvedValue({}) },
            automationTrigger: { count: jest.fn().mockResolvedValue(0), updateMany: jest.fn().mockResolvedValue({}), deleteMany: jest.fn(), upsert: jest.fn() },
            automationVersion: { create: jest.fn().mockResolvedValue({ id: 'v2' }) },
            channelMedia: { findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn().mockResolvedValue(null) },
            $executeRaw: jest.fn(),
        };
        type RunInTransaction = (transaction: typeof db) => unknown;
        const prisma = {
            ...db,
            $transaction: jest.fn((work: RunInTransaction | unknown[]) => (typeof work === 'function' ? work(db) : Promise.all(work))),
        };
        const limitReached = new Error('Plan limit reached: your plan allows 3 active automations.');
        const entitlements = {
            assertCanActivateAutomation: options.isOverLimit ? jest.fn().mockRejectedValue(limitReached) : jest.fn().mockResolvedValue(undefined),
        };
        const s = new AutomationService(prisma as never, {} as never, entitlements as never);
        jest.spyOn(s, 'findOne').mockResolvedValue({} as never);
        return { s, db, entitlements };
    }
    const steps = [{ id: 't', type: 'trigger', config: { channel: 'whatsapp', event: 'order_fulfilled' } }, { id: 'n', type: 'add_note', config: { text: 'x' } }];
    const automationRow = (extra: Record<string, unknown>) => ({
        id: 'a1', organizationId: 'o', status: 'DRAFT', version: 0, publishedVersionId: null, packKey: null,
        definition: { steps }, settings: { oncePerContact: 'ever' }, platform: 'WHATSAPP', channelId: 'ch', ...extra,
    });
    const viewer = { userId: 'u1' };

    it.each([
        ['publishing a draft', 'publish', { status: 'DRAFT' }],
        ['resuming a paused one', 'resume', { status: 'PAUSED', publishedVersionId: 'v1' }],
    ] as const)('refuses %s when the plan\u2019s limit is reached, and changes nothing', async (_caseName, action, extra) => {
        const { s, db, entitlements } = service(automationRow(extra), { isOverLimit: true });

        await expect(s[action]('a1', 'o', viewer)).rejects.toThrow('Plan limit reached');
        expect(entitlements.assertCanActivateAutomation).toHaveBeenCalledWith('o');
        expect(db.automation.update).not.toHaveBeenCalled();
        expect(db.automationVersion.create).not.toHaveBeenCalled();
    });

    it('does not count publishing a live automation again', async () => {
        const { s, entitlements } = service(automationRow({ status: 'ACTIVE', version: 1, publishedVersionId: 'v1' }), { isOverLimit: true });

        await s.publish('a1', 'o', viewer);
        expect(entitlements.assertCanActivateAutomation).not.toHaveBeenCalled();
    });

    it.each(['publish', 'resume'] as const)('never counts a built-in automation on %s', async (action) => {
        const builtInRow = automationRow({ packKey: 'order_shipped', status: action === 'resume' ? 'PAUSED' : 'DRAFT', publishedVersionId: action === 'resume' ? 'v1' : null });
        const { s, entitlements } = service(builtInRow, { isOverLimit: true });

        await s[action]('a1', 'o', viewer);
        expect(entitlements.assertCanActivateAutomation).not.toHaveBeenCalled();
    });
});
