import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { UserRole } from '@prisma/client';

import { EmailService } from '../email/email.service';
import { PrismaService } from '../prisma/prisma.service';
import { SUBSCRIBE_BY_REMINDER_DAYS } from './entitlements';

const DAY_MS = 24 * 60 * 60 * 1000;
const REMINDER_DAYS_ASCENDING = [...SUBSCRIBE_BY_REMINDER_DAYS].sort((fewer, more) => fewer - more);
const EARLIEST_REMINDER_DAYS = REMINDER_DAYS_ASCENDING[REMINDER_DAYS_ASCENDING.length - 1];

/**
 * The reminder due with `daysLeft` until the subscribe-by date: the nearest
 * reminder day not below it (2 days left: the 3-day reminder). Null: too early.
 */
export function reminderDueFor(daysLeft: number): number | null {
    return REMINDER_DAYS_ASCENDING.find((reminderDays) => daysLeft <= reminderDays) ?? null;
}

interface WorkspaceToRemind {
    id: string;
    name: string;
    timezone: string;
    subscribeBy: Date | null;
    subscribeByReminderDays: number | null;
    members: { user: { email: string } }[];
}

/**
 * Emails the owner of a workspace that has never subscribed, 14, 3 and 1 day
 * before its subscribe-by date. Each reminder goes once: it is claimed in the
 * database before it is sent, so a second server or a re-run finds it taken.
 * A failed email is released and tried again the next day; a missed day is
 * caught up the next day.
 */
@Injectable()
export class SubscribeByReminders {
    private readonly logger = new Logger(SubscribeByReminders.name);

    constructor(
        private readonly prisma: PrismaService,
        private readonly email: EmailService,
        private readonly config: ConfigService,
    ) { }

    // 04:00 UTC is 09:30 in India.
    @Cron('0 4 * * *')
    async sendDueReminders(now = new Date()): Promise<void> {
        if (this.config.get<boolean>('billing.required') !== true) return;
        const workspacesToRemind = await this.prisma.organization.findMany({
            where: {
                externalSubscriptionId: null,
                deletedAt: null,
                subscribeBy: { gt: now, lte: new Date(now.getTime() + EARLIEST_REMINDER_DAYS * DAY_MS) },
            },
            select: {
                id: true,
                name: true,
                timezone: true,
                subscribeBy: true,
                subscribeByReminderDays: true,
                members: { where: { role: UserRole.OWNER, isActive: true }, select: { user: { select: { email: true } } }, take: 1 },
            },
        });
        for (const workspace of workspacesToRemind) {
            await this.remind(workspace, now).catch((err) =>
                this.logger.error(`Subscribe-by reminder for org ${workspace.id} failed: ${err instanceof Error ? err.message : err}`),
            );
        }
    }

    private async remind(workspace: WorkspaceToRemind, now: Date): Promise<void> {
        const subscribeBy = workspace.subscribeBy;
        if (!subscribeBy) return;
        const daysLeft = Math.ceil((subscribeBy.getTime() - now.getTime()) / DAY_MS);
        const dueReminderDays = reminderDueFor(daysLeft);
        const previousReminderDays = workspace.subscribeByReminderDays;
        const isAlreadySent = previousReminderDays !== null && dueReminderDays !== null && previousReminderDays <= dueReminderDays;
        if (dueReminderDays === null || isAlreadySent) return;
        const ownerEmail = workspace.members[0]?.user.email;
        if (!ownerEmail) return;

        // Only while nothing changed since it was read: the same date, still not subscribed, not reminded by another run.
        const { count: claimedCount } = await this.prisma.organization.updateMany({
            where: { id: workspace.id, subscribeBy, externalSubscriptionId: null, subscribeByReminderDays: previousReminderDays },
            data: { subscribeByReminderDays: dueReminderDays },
        });
        if (claimedCount === 0) return;

        const isSent = await this.email.sendSubscribeByReminder({
            to: ownerEmail,
            workspaceName: workspace.name,
            subscribeBy,
            daysLeft,
            timeZone: workspace.timezone,
        });
        if (!isSent) {
            // Released, so the next run tries again.
            await this.prisma.organization.updateMany({
                where: { id: workspace.id, subscribeByReminderDays: dueReminderDays },
                data: { subscribeByReminderDays: previousReminderDays },
            });
        }
    }
}
