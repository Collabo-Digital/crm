import {
    Body,
    ConflictException,
    Controller,
    ForbiddenException,
    Get,
    Header,
    NotFoundException,
    Param,
    Patch,
    Post,
    Query,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, UserRole } from '@prisma/client';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { NoOrgRequired } from '../auth/decorators/no-org-required.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { SuperAdmin } from '../auth/decorators/super-admin.decorator';
import type { SessionPayload } from '../auth/interfaces/jwt-payload.interface';
import { PrismaService } from '../prisma/prisma.service';
import { RazorpayService } from './razorpay.service';
import { TeamSandbox, TestSetup } from './team-sandbox';
import { checkoutReadiness } from './workspace-checkout.service';
import { pricingPlan } from './pricing';
import { SubscriptionLedger } from './subscription-ledger';

class RequestPlan {
    @IsIn(['BASIC', 'GROWTH']) plan: 'BASIC' | 'GROWTH';
}
class QueueUpdate {
    @IsIn(['CONTACTED', 'CLOSED', 'NEW']) status: 'CONTACTED' | 'CLOSED' | 'NEW';
    @IsInt() @Min(1) revision: number;
}
class ReportQuery {
    @IsIn(['requests', 'payments', 'subscriptions', 'attention']) view:
        | 'requests'
        | 'payments'
        | 'subscriptions'
        | 'attention' = 'requests';
    @IsOptional() @IsString() @MaxLength(96) search?: string;
    @Type(() => Number) @IsInt() @Min(1) @Max(100000) page = 1;
}

const receiptFields = {
    id: true,
    invoiceId: true,
    amount: true,
    refunded: true,
    paidAt: true,
} as const;
const requestFields = {
    id: true,
    plan: true,
    status: true,
    revision: true,
    requestedAt: true,
} as const;

@Controller('billing/collections')
@Roles(UserRole.OWNER)
export class OwnerCollectionsController {
    constructor(
        private db: PrismaService,
        private ledger: SubscriptionLedger,
    ) {}

    private async owner(u: SessionPayload) {
        if (!u.orgId || !u.sub || !u.emailVerified || u.role !== 'OWNER' || u.impersonatedBy)
            throw new ForbiddenException('Verified owner required');
        const member = await this.db.organizationMember.findFirst({
            where: {
                organizationId: u.orgId,
                userId: u.sub,
                role: 'OWNER',
                isActive: true,
                user: { deletedAt: null, emailVerified: true },
                organization: { deletedAt: null },
            },
            select: { organizationId: true },
        });
        if (!member) throw new ForbiddenException('Owner access has changed');
        return member.organizationId;
    }

    @Get()
    @Header('Cache-Control', 'private, no-store')
    async list(@CurrentUser() u: SessionPayload) {
        const organizationId = await this.owner(u);
        const mode = this.ledger.mode() ?? 'live';
        const [request, receipts] = await Promise.all([
            this.db.subscriptionRequest.findUnique({
                where: { organizationId },
                select: requestFields,
            }),
            this.db.subscriptionPayment.findMany({
                where: { contract: { organizationId, mode } },
                select: {
                    ...receiptFields,
                    contract: { select: { plan: true } },
                },
                orderBy: [{ paidAt: 'desc' }, { id: 'desc' }],
                take: 12,
            }),
        ]);
        return { request, receipts, mode };
    }

    @Post('request')
    async request(@CurrentUser() u: SessionPayload, @Body() body: RequestPlan) {
        const organizationId = await this.owner(u);
        return this.db.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT id FROM organizations WHERE id = ${organizationId} FOR UPDATE`;
            const org = await tx.organization.findUniqueOrThrow({
                where: { id: organizationId },
                select: {
                    deletedAt: true,
                    billingProvider: true,
                    billingPlan: true,
                    billingCurrency: true,
                    subscriptionStatus: true,
                    externalSubscriptionId: true,
                },
            });
            if (
                org.deletedAt ||
                org.billingProvider === 'MANUAL' ||
                org.billingPlan === 'ADVANCE' ||
                (org.billingCurrency && org.billingCurrency !== 'INR') ||
                ((org.externalSubscriptionId || org.subscriptionStatus) &&
                    !['CANCELLED', 'EXPIRED', 'COMPLETED'].includes(org.subscriptionStatus ?? ''))
            )
                throw new ConflictException('Check the existing subscription first.');
            const prior = await tx.subscriptionRequest.findUnique({
                where: { organizationId },
                select: requestFields,
            });
            if (prior?.plan === body.plan && ['NEW', 'CONTACTED'].includes(prior.status)) return prior;
            const data = {
                plan: body.plan,
                requestedBy: u.sub,
                requestedAt: new Date(),
                handledBy: null,
                status: 'NEW',
            };
            return tx.subscriptionRequest.upsert({
                where: { organizationId },
                create: { organizationId, ...data },
                update: { ...data, revision: { increment: 1 } },
                select: requestFields,
            });
        });
    }
}

const live = { mode: 'live' } as const;

@Controller('admin/collections')
@SuperAdmin()
@NoOrgRequired()
export class AdminCollectionsController {
    constructor(
        private db: PrismaService,
        private config: ConfigService,
        private gateway?: RazorpayService,
        private sandbox?: TeamSandbox,
    ) {}

    private async staff(u: SessionPayload) {
        const allow = this.config.get<string[]>('superAdminEmails') ?? [];
        if (
            !u?.isSuperAdmin ||
            !u.emailVerified ||
            u.impersonatedBy ||
            !u.sub ||
            !u.email ||
            !allow.includes(u.email.toLowerCase())
        )
            throw new ForbiddenException('Verified platform admin required');
        const staff = await this.db.user.findFirst({
            where: {
                id: u.sub,
                email: u.email,
                isSuperAdmin: true,
                emailVerified: true,
                deletedAt: null,
            },
            select: { id: true },
        });
        if (!staff) throw new ForbiddenException('Admin access changed');
    }

    @Get('sandbox')
    @Header('Cache-Control', 'private, no-store')
    async testHistory(@CurrentUser() u: SessionPayload) {
        await this.staff(u);
        return this.sandbox!.list(u.sub);
    }

    @Post('sandbox/setup')
    @Header('Cache-Control', 'private, no-store')
    async setup(@CurrentUser() u: SessionPayload, @Body() keys: TestSetup) {
        await this.staff(u);
        return this.sandbox!.configure(u.sub, keys);
    }

    @Post('sandbox/start')
    @Header('Cache-Control', 'private, no-store')
    async simulate(@CurrentUser() u: SessionPayload, @Body() body: RequestPlan) {
        await this.staff(u);
        return this.sandbox!.start(u.sub, body.plan);
    }

    @Post('sandbox/:id/check')
    async checkTest(@CurrentUser() u: SessionPayload, @Param('id') id: string) {
        await this.staff(u);
        return this.sandbox!.check(u.sub, id);
    }

    @Patch('requests/:id')
    async update(@CurrentUser() u: SessionPayload, @Param('id') id: string, @Body() change: QueueUpdate) {
        await this.staff(u);
        const result = await this.db.subscriptionRequest.updateMany({
            where: {
                id,
                revision: change.revision,
                status: { in: ['NEW', 'CONTACTED', 'CLOSED'] },
                organization: { deletedAt: null },
            },
            data: {
                revision: { increment: 1 },
                handledBy: u.sub,
                status: change.status,
            },
        });
        if (!result.count) throw new ConflictException('Request changed. Reload the queue.');
        return { ok: true };
    }

    @Post('subscriptions/:id/reconcile')
    async reconcile(@CurrentUser() u: SessionPayload, @Param('id') id: string) {
        await this.staff(u);
        const contract = await this.db.billingContract.findFirst({
            where: { id, ...live },
            select: { organizationId: true },
        });
        if (!contract) throw new NotFoundException('Unknown subscription');
        const now = new Date();
        await this.db.$transaction([
            this.db.billingContract.updateMany({
                where: { id, ...live },
                data: { syncAt: now },
            }),
            this.db.organization.updateMany({
                where: {
                    id: contract.organizationId,
                    externalSubscriptionId: id,
                    subscriptionCheckAt: { not: null },
                    deletedAt: null,
                },
                data: { subscriptionCheckAt: now },
            }),
        ]);
        return { queued: true };
    }

    @Get()
    @Header('Cache-Control', 'private, no-store')
    async report(@CurrentUser() u: SessionPayload, @Query() query: ReportQuery) {
        await this.staff(u);
        const now = new Date();
        const ist = new Date(now.valueOf() + 19800000);
        const monthStart = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), 1) - 19800000);
        const review: Prisma.BillingContractWhereInput = {
            ...live,
            OR: [
                { status: { in: ['PENDING', 'PAUSED', 'HALTED'] } },
                { failures: { gt: 0 } },
                {
                    status: 'CREATED',
                    createdAt: { lt: new Date(now.valueOf() - 3600000) },
                },
            ],
        };
        const active = {
            ...live,
            status: 'ACTIVE',
            paidCycles: { gt: 0 },
        } as const;
        const money = {
            _sum: { amount: true, refunded: true },
            _count: true,
        } as const;
        const [total, month, groups, attention, open, syncFailures] = await Promise.all([
            this.db.subscriptionPayment.aggregate({
                ...money,
                where: { contract: live },
            }),
            this.db.subscriptionPayment.aggregate({
                ...money,
                where: { contract: live, paidAt: { gte: monthStart } },
            }),
            this.db.billingContract.groupBy({
                by: ['plan'],
                where: active,
                _count: true,
            }),
            this.db.billingContract.count({ where: review }),
            this.db.subscriptionRequest.count({
                where: {
                    status: { in: ['NEW', 'CONTACTED'] },
                    organization: { deletedAt: null },
                },
            }),
            this.db.billingContract.count({
                where: { ...live, failures: { gt: 0 } },
            }),
        ]);
        const ready = await checkoutReadiness(this.config, this.gateway);
        const summary = {
            asOf: now,
            mode: ready.mode ?? 'off',
            readiness: ready.flags,
            monthStart,
            total: {
                gross: total._sum.amount ?? 0,
                refunded: total._sum.refunded ?? 0,
                count: total._count,
            },
            month: {
                gross: month._sum.amount ?? 0,
                refunded: month._sum.refunded ?? 0,
                count: month._count,
            },
            active: groups.reduce((n, g) => n + g._count, 0),
            mrr: groups.reduce((n, g) => n + g._count * (pricingPlan(g.plan).price?.INR ?? 0) * 100, 0),
            attention,
            open,
            syncFailures,
        };
        const take = 25;
        const page = query.page ?? 1;
        const paging = { take, skip: (page - 1) * take };
        const q = query.search?.trim();
        const match = q ? { contains: q, mode: 'insensitive' as const } : undefined;
        const orgFilter: Prisma.OrganizationWhereInput = {
            deletedAt: null,
            ...(match
                ? {
                      OR: [
                          { name: match },
                          { slug: match },
                          { id: q },
                          {
                              members: {
                                  some: {
                                      role: 'OWNER',
                                      isActive: true,
                                      user: { email: match },
                                  },
                              },
                          },
                      ],
                  }
                : {}),
        };
        const orgSelect = {
            id: true,
            name: true,
            slug: true,
            members: {
                where: {
                    role: 'OWNER' as const,
                    isActive: true,
                    user: { emailVerified: true, deletedAt: null },
                },
                take: 1,
                select: { user: { select: { email: true } } },
            },
        } as const;
        if (query.view === 'requests') {
            const where: Prisma.SubscriptionRequestWhereInput = {
                organization: orgFilter,
            };
            const [count, items] = await Promise.all([
                this.db.subscriptionRequest.count({ where }),
                this.db.subscriptionRequest.findMany({
                    where,
                    ...paging,
                    orderBy: [{ requestedAt: 'desc' }, { id: 'asc' }],
                    select: {
                        ...requestFields,
                        organization: { select: orgSelect },
                    },
                }),
            ]);
            return { summary, count, items };
        }
        const matches = match
            ? (
                  await this.db.organization.findMany({
                      where: orgFilter,
                      select: { id: true },
                  })
              ).map((x) => x.id)
            : [];
        const filter: Prisma.BillingContractWhereInput = match
            ? { OR: [{ organizationId: { in: matches } }, { id: q }] }
            : {};
        const attach = async <T extends { organizationId: string }>(rows: T[]) => {
            const orgs = await this.db.organization.findMany({
                where: {
                    id: { in: rows.map((x) => x.organizationId) },
                    deletedAt: null,
                },
                select: orgSelect,
            });
            const byId = new Map(orgs.map((o) => [o.id, o]));
            return rows.map((r) => ({
                ...r,
                organization: byId.get(r.organizationId) ?? null,
            }));
        };
        if (query.view === 'payments') {
            const where: Prisma.SubscriptionPaymentWhereInput = {
                contract: live,
                ...(q
                    ? {
                          OR: [{ id: q }, { invoiceId: q }, { contract: filter }],
                      }
                    : {}),
            };
            const [count, items] = await Promise.all([
                this.db.subscriptionPayment.count({ where }),
                this.db.subscriptionPayment.findMany({
                    where,
                    ...paging,
                    orderBy: [{ paidAt: 'desc' }, { id: 'desc' }],
                    select: {
                        ...receiptFields,
                        contract: {
                            select: {
                                id: true,
                                plan: true,
                                organizationId: true,
                            },
                        },
                    },
                }),
            ]);
            return {
                summary,
                count,
                items: await attach(
                    items.map(({ contract, ...row }) => ({
                        ...row,
                        contractId: contract.id,
                        organizationId: contract.organizationId,
                        plan: contract.plan,
                    })),
                ),
            };
        }
        const where: Prisma.BillingContractWhereInput = {
            AND: [query.view === 'attention' ? review : live, filter],
        };
        const [count, items] = await Promise.all([
            this.db.billingContract.count({ where }),
            this.db.billingContract.findMany({
                where,
                ...paging,
                orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
                select: {
                    id: true,
                    organizationId: true,
                    plan: true,
                    status: true,
                    paidCycles: true,
                    nextCharge: true,
                    syncedAt: true,
                    failures: true,
                    createdAt: true,
                },
            }),
        ]);
        return { summary, count, items: await attach(items) };
    }
}
