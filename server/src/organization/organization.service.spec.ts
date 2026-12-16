import { Test, TestingModule } from '@nestjs/testing';
import { BillingService } from '../billing/billing.service';
import { ChannelService } from '../channel/channel.service';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';
import { OrganizationService } from './organization.service';

import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { PATH_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { WorkspaceActivationGuard } from '../auth/guards/org-required.guard';
import { IS_PUBLIC_KEY } from '../auth/decorators/public.decorator';
import { NO_ORG_REQUIRED_KEY } from '../auth/decorators/no-org-required.decorator';
import { PAID_SETUP, UpdateOnboardingSchema } from './onboarding-data';

describe('OrganizationService', () => {
  let service: OrganizationService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        OrganizationService,
        { provide: PrismaService, useValue: {} },
        { provide: BillingService, useValue: {} },
        { provide: RedisService, useValue: {} },
        { provide: ChannelService, useValue: {} },
      ],
    }).compile();

    service = module.get<OrganizationService>(OrganizationService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});

describe('Paid workspace activation', () => {
  const paid = {
    onboardingData: PAID_SETUP, onboardingStatus: 'COMPLETED',
    billingProvider: 'RAZORPAY', externalSubscriptionId: 'sub_fixture',
    subscriptionStatus: 'ACTIVE', subscriptionPaidAt: new Date(),
    currentPeriodEnd: new Date(Date.now() + 86400000),
  };
  const draft = { ...paid, onboardingStatus: 'IN_PROGRESS', subscriptionPaidAt: null };
  const findUnique = jest.fn();
  const guard = new WorkspaceActivationGuard(new Reflector(), { organization: { findUnique } } as unknown as PrismaService);
  function request(controller = 'products', action = '/', orgId?: string, meta?: string) {
    class Controller { handle() {} }
    Reflect.defineMetadata(PATH_METADATA, controller, Controller);
    Reflect.defineMetadata(PATH_METADATA, action, Controller.prototype.handle);
    if (meta) Reflect.defineMetadata(meta, true, Controller);
    return {
      getClass: () => Controller,
      getHandler: () => Controller.prototype.handle,
      switchToHttp: () => ({ getRequest: () => ({ user: { orgId: 'current' }, params: { orgId } }) }),
    } as unknown as ExecutionContext;
  }
  beforeEach(() => { findUnique.mockReset().mockResolvedValue(draft); });

  it.each([null, 'CREATED', 'AUTHENTICATED', 'PENDING', 'PAUSED', 'HALTED', 'CANCELLED', 'EXPIRED', 'COMPLETED'])(
    'blocks live actions for status %s even with an old payment', async (subscriptionStatus) => {
      findUnique.mockResolvedValue({ ...paid, subscriptionStatus });
      await expect(guard.canActivate(request())).rejects.toThrow(ForbiddenException);
    },
  );
  it.each([
    { billingProvider: 'MANUAL' }, { externalSubscriptionId: null }, { subscriptionPaidAt: null },
    { currentPeriodEnd: new Date(0) }, { onboardingStatus: 'IN_PROGRESS' }, { deletedAt: new Date() },
  ])('does not accept incomplete proof %j', async (change) => {
    findUnique.mockResolvedValue({ ...paid, ...change });
    await expect(guard.canActivate(request())).rejects.toThrow(ForbiddenException);
  });
  it('permits a completed paid workspace and preserves prior access', async () => {
    findUnique.mockResolvedValueOnce(paid).mockResolvedValueOnce({ ...draft, onboardingData: {} });
    await expect(guard.canActivate(request())).resolves.toBe(true);
    await expect(guard.canActivate(request())).resolves.toBe(true);
  });
  it('checks the target for requests across memberships', async () => {
    findUnique.mockResolvedValueOnce(paid).mockResolvedValueOnce(draft);
    await expect(guard.canActivate(request('organizations/:orgId/members', 'invite', 'other'))).rejects.toThrow(ForbiddenException);
  });
  it('preserves authenticated setup, recovery and public callbacks', async () => {
    for (const args of [['billing/usage'], ['billing/workspace', 'check'], ['billing/collections'],
      ['organization/settings', '/'], ['organization/settings', 'store-profile'], ['gst', 'gstins']]) {
      await expect(guard.canActivate(request(args[0], args[1]))).resolves.toBe(true);
    }
    for (const meta of [IS_PUBLIC_KEY, NO_ORG_REQUIRED_KEY]) {
      await expect(guard.canActivate(request('auth', '/', undefined, meta))).resolves.toBe(true);
    }
    expect(findUnique).not.toHaveBeenCalled();
    await expect(guard.canActivate(request('organization/settings', 'orders'))).rejects.toThrow(ForbiddenException);
  });
  it('does not let a wizard update set its own policy or paid status', () => {
    expect(UpdateOnboardingSchema.safeParse({ activationPolicy: '', finish: true }).success).toBe(false);
    expect(UpdateOnboardingSchema.safeParse({ subscriptionPaidAt: new Date() }).success).toBe(false);
  });
  it('keeps the policy on save and rejects finish before payment under the workspace lock', async () => {
    const tx = {
      $queryRaw: jest.fn(),
      organization: {
        findUniqueOrThrow: jest.fn().mockResolvedValue(draft),
        update: jest.fn().mockImplementation(({ data }) => ({ ...draft, ...data })),
      },
    };
    const db = {
      $transaction: (fn: (t: typeof tx) => unknown) => fn(tx),
      organizationMember: { findUnique: jest.fn().mockResolvedValue({ isActive: true, role: 'OWNER', organization: { deletedAt: null } }) },
    };
    const service = new OrganizationService(db as unknown as PrismaService, {} as BillingService, {} as RedisService, {} as ChannelService);
    await expect(service.updateOnboarding('current', 'owner', { completeStep: 'organization' })).resolves.toMatchObject({ requiresPayment: true });
    await expect(service.updateOnboarding('current', 'owner', { finish: true })).rejects.toThrow(/first subscription payment/);
    expect(tx.organization.update).toHaveBeenCalledTimes(1);
    expect(tx.$queryRaw).toHaveBeenCalledTimes(2);
  });
});
