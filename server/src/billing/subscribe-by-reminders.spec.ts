import { ConfigService } from '@nestjs/config';

import { reminderDueFor, SubscribeByReminders } from './subscribe-by-reminders';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-01T04:00:00.000Z');
const daysFromNow = (days: number) => new Date(NOW.getTime() + days * DAY_MS);

describe('reminderDueFor', () => {
    it.each([
        [20, null],
        [15, null],
        [14, 14],
        [10, 14],
        [4, 14],
        [3, 3],
        [2, 3],
        [1, 1],
    ])('with %i days left, the reminder due is %p', (daysLeft, dueReminderDays) => {
        expect(reminderDueFor(daysLeft)).toBe(dueReminderDays);
    });
});

describe('SubscribeByReminders', () => {
    function build(options: { workspaces?: Array<Record<string, unknown>>; isPaywallOn?: boolean; isSent?: boolean; claimedCount?: number } = {}) {
        const prisma = {
            organization: {
                findMany: jest.fn().mockResolvedValue(options.workspaces ?? []),
                updateMany: jest.fn().mockResolvedValue({ count: options.claimedCount ?? 1 }),
            },
        };
        const email = { sendSubscribeByReminder: jest.fn().mockResolvedValue(options.isSent ?? true) };
        const config = new ConfigService({ billing: { required: options.isPaywallOn ?? true } });
        return { reminders: new SubscribeByReminders(prisma as never, email as never, config), prisma, email };
    }
    const workspace = (extra: Record<string, unknown>) => ({
        id: 'org_1',
        name: 'ZZ Shop',
        timezone: 'Asia/Kolkata',
        subscribeBy: daysFromNow(14),
        subscribeByReminderDays: null,
        members: [{ user: { email: 'owner@example.test' } }],
        ...extra,
    });

    it('looks only at live workspaces that never subscribed, with a date in the next 14 days', async () => {
        const { reminders, prisma } = build();
        await reminders.sendDueReminders(NOW);

        expect(prisma.organization.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { externalSubscriptionId: null, deletedAt: null, subscribeBy: { gt: NOW, lte: daysFromNow(14) } },
            }),
        );
    });

    it('emails the owner the reminder that is due, claiming it first', async () => {
        const subscribeBy = daysFromNow(13.5);
        const { reminders, prisma, email } = build({ workspaces: [workspace({ subscribeBy })] });
        await reminders.sendDueReminders(NOW);

        expect(prisma.organization.updateMany).toHaveBeenCalledWith({
            where: { id: 'org_1', subscribeBy, externalSubscriptionId: null, subscribeByReminderDays: null },
            data: { subscribeByReminderDays: 14 },
        });
        expect(email.sendSubscribeByReminder).toHaveBeenCalledWith({
            to: 'owner@example.test',
            workspaceName: 'ZZ Shop',
            subscribeBy,
            daysLeft: 14,
            timeZone: 'Asia/Kolkata',
        });
        expect(prisma.organization.updateMany.mock.invocationCallOrder[0]).toBeLessThan(email.sendSubscribeByReminder.mock.invocationCallOrder[0]);
    });

    it('sends each reminder once', async () => {
        const { reminders, prisma, email } = build({ workspaces: [workspace({ subscribeBy: daysFromNow(10), subscribeByReminderDays: 14 })] });
        await reminders.sendDueReminders(NOW);

        expect(prisma.organization.updateMany).not.toHaveBeenCalled();
        expect(email.sendSubscribeByReminder).not.toHaveBeenCalled();
    });

    it('moves on to the next reminder once it is due', async () => {
        const { reminders, prisma, email } = build({ workspaces: [workspace({ subscribeBy: daysFromNow(2.5), subscribeByReminderDays: 14 })] });
        await reminders.sendDueReminders(NOW);

        expect(prisma.organization.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { subscribeByReminderDays: 3 } }));
        expect(email.sendSubscribeByReminder).toHaveBeenCalledWith(expect.objectContaining({ daysLeft: 3 }));
    });

    it('sends nothing when another run claimed it first', async () => {
        const { reminders, email } = build({ workspaces: [workspace({})], claimedCount: 0 });
        await reminders.sendDueReminders(NOW);

        expect(email.sendSubscribeByReminder).not.toHaveBeenCalled();
    });

    it('releases a reminder whose email did not go, so the next run tries again', async () => {
        const { reminders, prisma } = build({ workspaces: [workspace({ subscribeBy: daysFromNow(3), subscribeByReminderDays: 14 })], isSent: false });
        await reminders.sendDueReminders(NOW);

        expect(prisma.organization.updateMany).toHaveBeenLastCalledWith({
            where: { id: 'org_1', subscribeByReminderDays: 3 },
            data: { subscribeByReminderDays: 14 },
        });
    });

    it('skips a workspace without an owner, and carries on with the next after one fails', async () => {
        const { reminders, prisma, email } = build({
            workspaces: [workspace({ id: 'org_no_owner', members: [] }), workspace({ id: 'org_broken' }), workspace({ id: 'org_ok' })],
        });
        prisma.organization.updateMany.mockRejectedValueOnce(new Error('database blip')).mockResolvedValue({ count: 1 });
        await reminders.sendDueReminders(NOW);

        expect(email.sendSubscribeByReminder).toHaveBeenCalledTimes(1);
        expect(prisma.organization.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: 'org_ok' }) as unknown }));
    });

    it('does nothing while the paywall is off', async () => {
        const { reminders, prisma } = build({ isPaywallOn: false, workspaces: [workspace({})] });
        await reminders.sendDueReminders(NOW);

        expect(prisma.organization.findMany).not.toHaveBeenCalled();
    });
});
