import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';
import { AdminService } from './admin.service';

describe('AdminService', () => {
    let service: AdminService;

    beforeEach(async () => {
        const module: TestingModule = await Test.createTestingModule({
            providers: [
                AdminService,
                { provide: PrismaService, useValue: {} },
                { provide: RedisService, useValue: {} },
            ],
        }).compile();

        service = module.get<AdminService>(AdminService);
    });

    it('should be defined', () => {
        expect(service).toBeDefined();
    });
});

describe('AdminService.getUserDetail, plan exceptions', () => {
    function serviceForWorkspace(entitlementOverrides: unknown) {
        const organization = {
            name: 'ZZ Shop', slug: 'zz-shop', type: 'ORGANIZATION', billingPlan: 'BASIC', subscriptionStatus: 'ACTIVE',
            externalSubscriptionId: 'sub_1', currentPeriodEnd: null, trialEndsAt: null, subscribeBy: null, entitlementOverrides,
        };
        const user = { id: 'user_1', memberships: [{ organizationId: 'org_1', role: 'OWNER', isActive: true, organization }] };
        const prisma = { user: { findUnique: jest.fn().mockResolvedValue(user) } };
        return new AdminService(prisma as never, {} as never);
    }

    it('reports each workspace’s exceptions, keeping only what the catalogue knows', async () => {
        const detail = await serviceForWorkspace({ limits: { teamMembers: 8, unknownKey: 1 }, features: { broadcasts: true, unknownKey: true } }).getUserDetail('user_1');
        expect(detail.memberships[0].entitlementOverrides).toEqual({ limits: { teamMembers: 8 }, features: { broadcasts: true } });
    });

    it('reports none for a workspace that follows its plan', async () => {
        const detail = await serviceForWorkspace(null).getUserDetail('user_1');
        expect(detail.memberships[0].entitlementOverrides).toBeNull();
    });
});
