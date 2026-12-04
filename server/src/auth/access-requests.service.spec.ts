import { createHash } from 'node:crypto';
import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { AccessRequestStatus, Prisma } from '@prisma/client';
import { AccessRequestsService } from './access-requests.service';
import { AuthService } from './auth.service';

const DAY_MS = 24 * 60 * 60 * 1000;
const hashOf = (token: string) => createHash('sha256').update(token).digest('hex');
const uniqueViolation = () => new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' });

type StoredRequest = {
    id: string;
    email: string;
    firstName: string;
    lastName: string;
    phone: string;
    companyName: string;
    website: string | null;
    status: AccessRequestStatus;
    activationTokenHash: string | null;
    activationExpiresAt: Date | null;
    userId: string | null;
};

/** An in-memory access_requests table, enough for the service's queries. */
function build(options: { existingUserEmail?: string; requests?: Partial<StoredRequest>[]; grantFails?: boolean; userCreateFails?: boolean } = {}) {
    const rows: StoredRequest[] = (options.requests ?? []).map((row, index) => ({
        id: `req_${index + 1}`,
        email: 'priya@acmefoods.in',
        firstName: 'Priya',
        lastName: 'Nair',
        phone: '+91 98450 12310',
        companyName: 'Acme Foods',
        website: null,
        status: AccessRequestStatus.PENDING,
        activationTokenHash: null,
        activationExpiresAt: null,
        userId: null,
        ...row,
    }));
    const matchesWhere = (row: StoredRequest, where: Record<string, unknown>) =>
        Object.entries(where).every(([field, expected]) => {
            const value = row[field as keyof StoredRequest];
            if (expected && typeof expected === 'object' && 'gt' in expected) return value instanceof Date && value > (expected as { gt: Date }).gt;
            return value === expected;
        });
    const accessRequest = {
        count: jest.fn(({ where }: { where: Record<string, unknown> }) => Promise.resolve(rows.filter((row) => matchesWhere(row, where)).length)),
        create: jest.fn(({ data }: { data: Partial<StoredRequest> }) => {
            const row = { ...rows[0], id: `req_${rows.length + 1}`, status: AccessRequestStatus.PENDING, activationTokenHash: null, activationExpiresAt: null, userId: null, ...data } as StoredRequest;
            rows.push(row);
            return Promise.resolve(row);
        }),
        findUnique: jest.fn(({ where }: { where: Record<string, unknown> }) => Promise.resolve(rows.find((row) => matchesWhere(row, where)) ?? null)),
        update: jest.fn(({ where, data }: { where: { id: string }; data: Partial<StoredRequest> }) =>
            Promise.resolve(Object.assign(rows.find((row) => row.id === where.id)!, data)),
        ),
        updateMany: jest.fn(({ where, data }: { where: Record<string, unknown>; data: Partial<StoredRequest> }) => {
            const matchingRows = rows.filter((row) => matchesWhere(row, where));
            matchingRows.forEach((row) => Object.assign(row, data));
            return Promise.resolve({ count: matchingRows.length });
        }),
    };
    const freePlanGrant = {
        create: jest.fn(() => (options.grantFails ? Promise.reject(uniqueViolation()) : Promise.resolve({}))),
        findFirst: jest.fn(() => Promise.resolve(null)),
    };
    const prisma = {
        accessRequest,
        freePlanGrant,
        user: { update: jest.fn(() => Promise.resolve({})) },
        $transaction: jest.fn((work: (tx: unknown) => Promise<unknown>) => work({ accessRequest, freePlanGrant })),
    };
    const userService = {
        findIdByEmail: jest.fn((email: string) => Promise.resolve(email === options.existingUserEmail ? 'user_existing' : null)),
        create: jest.fn(() =>
            options.userCreateFails ? Promise.reject(new ConflictException('Email already registered')) : Promise.resolve({ id: 'user_new' }),
        ),
    };
    const authService = { signInVerifiedUser: jest.fn((userId: string) => Promise.resolve({ accessToken: 'access', user: { id: userId } })) };
    const emailService = {
        sendAccessRequestToTeam: jest.fn(() => Promise.resolve()),
        sendAccessApproved: jest.fn<Promise<void>, [{ token: string; freeMonths: unknown }]>(() => Promise.resolve()),
    };
    const config = { get: jest.fn((key: string) => (key === 'superAdminEmails' ? ['team@collabo.test'] : undefined)) };
    const service = new AccessRequestsService(prisma as never, config as never, userService as never, authService as never, emailService as never);
    return { service, rows, prisma, userService, authService, emailService };
}

const requestForm = { firstName: 'Priya', lastName: 'Nair', email: 'Priya@AcmeFoods.in', phone: '+91 98450 12310', companyName: 'Acme Foods', website: 'acmefoods.in' };

describe('AccessRequestsService', () => {
    describe('request', () => {
        it('stores a new request, lower-cased, and tells the Collabo team', async () => {
            const { service, rows, emailService } = build();
            await expect(service.request(requestForm)).resolves.toEqual({ received: true });
            expect(rows).toHaveLength(1);
            expect(rows[0]).toMatchObject({ email: 'priya@acmefoods.in', companyName: 'Acme Foods', website: 'acmefoods.in', status: AccessRequestStatus.PENDING });
            expect(emailService.sendAccessRequestToTeam).toHaveBeenCalledWith(['team@collabo.test'], expect.objectContaining({ email: 'priya@acmefoods.in' }));
        });

        it('gives the same answer for an email that already has an account or a request, and stores nothing', async () => {
            const withAccount = build({ existingUserEmail: 'priya@acmefoods.in' });
            await expect(withAccount.service.request(requestForm)).resolves.toEqual({ received: true });
            expect(withAccount.rows).toHaveLength(0);

            const withRequest = build({ requests: [{ status: AccessRequestStatus.REJECTED }] });
            await expect(withRequest.service.request(requestForm)).resolves.toEqual({ received: true });
            expect(withRequest.rows).toHaveLength(1);
            expect(withRequest.emailService.sendAccessRequestToTeam).not.toHaveBeenCalled();
        });

        it('gives the same answer when the same email arrives twice at once', async () => {
            const { service, prisma } = build();
            prisma.accessRequest.create.mockRejectedValueOnce(uniqueViolation());
            await expect(service.request(requestForm)).resolves.toEqual({ received: true });
        });
    });

    describe('approve', () => {
        it('approves, stores only the hash of the link, and emails the link', async () => {
            const { service, rows, emailService, prisma } = build({ requests: [{}] });
            await expect(service.approve('req_1', 'admin_1', {})).resolves.toEqual({ status: AccessRequestStatus.APPROVED });
            const { token } = emailService.sendAccessApproved.mock.calls[0][0];
            expect(rows[0]).toMatchObject({ status: AccessRequestStatus.APPROVED, activationTokenHash: hashOf(token) });
            expect(rows[0].activationExpiresAt!.getTime()).toBeGreaterThan(Date.now() + 6 * DAY_MS);
            expect(JSON.stringify(rows[0])).not.toContain(token);
            expect(prisma.freePlanGrant.create).not.toHaveBeenCalled();
        });

        it('gives free months as a grant in the same transaction, and mentions them in the email', async () => {
            const { service, prisma, emailService } = build({ requests: [{}] });
            await service.approve('req_1', 'admin_1', { freePlan: 'GROWTH', freeMonths: 3 });
            expect(prisma.freePlanGrant.create).toHaveBeenCalledWith({
                data: expect.objectContaining({ email: 'priya@acmefoods.in', plan: 'GROWTH', freeMonths: 3, createdById: 'admin_1' }) as unknown,
            });
            expect(emailService.sendAccessApproved).toHaveBeenCalledWith(expect.objectContaining({ freeMonths: { planName: 'Growth', months: 3 } }));
        });

        it('says so when the email already has free months waiting', async () => {
            const { service } = build({ requests: [{}], grantFails: true });
            await expect(service.approve('req_1', 'admin_1', { freePlan: 'GROWTH', freeMonths: 3 })).rejects.toThrow('already has free months waiting');
        });

        it('refuses an email that already has an account, and a request that is not pending', async () => {
            await expect(build({ requests: [{}], existingUserEmail: 'priya@acmefoods.in' }).service.approve('req_1', 'admin_1', {})).rejects.toThrow('already has an account');
            await expect(build({ requests: [{ status: AccessRequestStatus.REJECTED }] }).service.approve('req_1', 'admin_1', {})).rejects.toThrow('already rejected');
            await expect(build().service.approve('req_missing', 'admin_1', {})).rejects.toBeInstanceOf(NotFoundException);
        });
    });

    describe('reject and resend', () => {
        it('rejects a pending request once', async () => {
            const { service, rows } = build({ requests: [{}] });
            await expect(service.reject('req_1', 'admin_1')).resolves.toEqual({ status: AccessRequestStatus.REJECTED });
            expect(rows[0].status).toBe(AccessRequestStatus.REJECTED);
            await expect(service.reject('req_1', 'admin_1')).rejects.toThrow('already rejected');
        });

        it('gives an approved request a new link, and the old one stops working', async () => {
            const { service, emailService } = build({ requests: [{}] });
            await service.approve('req_1', 'admin_1', {});
            const oldToken = emailService.sendAccessApproved.mock.calls[0][0].token;
            await expect(service.resendLink('req_1')).resolves.toEqual({ resent: true });
            const newToken = emailService.sendAccessApproved.mock.calls[1][0].token;
            await expect(service.getActivation(oldToken)).rejects.toBeInstanceOf(NotFoundException);
            await expect(service.getActivation(newToken)).resolves.toMatchObject({ email: 'priya@acmefoods.in' });
        });

        it('refuses a new link for a request that is not approved', async () => {
            await expect(build({ requests: [{}] }).service.resendLink('req_1')).rejects.toThrow('Only an approved request');
        });
    });

    describe('activate', () => {
        const approvedRequestWith = (activationToken: string, expiresInMs = DAY_MS) => ({
            status: AccessRequestStatus.APPROVED,
            activationTokenHash: hashOf(activationToken),
            activationExpiresAt: new Date(Date.now() + expiresInMs),
        });

        it('makes a verified account, spends the link, and signs it in', async () => {
            const { service, rows, prisma, userService, authService } = build({ requests: [approvedRequestWith('good-token')] });
            await expect(service.activate({ token: 'good-token', password: 'a-strong-password' })).resolves.toMatchObject({ accessToken: 'access' });
            expect(userService.create).toHaveBeenCalledWith(expect.objectContaining({ email: 'priya@acmefoods.in', password: 'a-strong-password' }));
            expect(prisma.user.update).toHaveBeenCalledWith({ where: { id: 'user_new' }, data: expect.objectContaining({ emailVerified: true }) as unknown });
            expect(rows[0]).toMatchObject({ status: AccessRequestStatus.ACTIVATED, userId: 'user_new', activationTokenHash: null });
            expect(authService.signInVerifiedUser).toHaveBeenCalledWith('user_new');
            await expect(service.activate({ token: 'good-token', password: 'a-strong-password' })).rejects.toBeInstanceOf(NotFoundException);
        });

        it('refuses an expired, rejected or unknown link', async () => {
            await expect(build({ requests: [approvedRequestWith('old-token', -1)] }).service.activate({ token: 'old-token', password: 'a-strong-password' })).rejects.toBeInstanceOf(NotFoundException);
            await expect(build({ requests: [{ ...approvedRequestWith('token'), status: AccessRequestStatus.REJECTED }] }).service.getActivation('token')).rejects.toBeInstanceOf(NotFoundException);
            await expect(build({ requests: [approvedRequestWith('token')] }).service.getActivation('another-token')).rejects.toBeInstanceOf(NotFoundException);
        });

        it('gives the link back when the account cannot be made', async () => {
            const { service, rows } = build({ requests: [approvedRequestWith('good-token')], userCreateFails: true });
            await expect(service.activate({ token: 'good-token', password: 'a-strong-password' })).rejects.toBeInstanceOf(ConflictException);
            expect(rows[0].status).toBe(AccessRequestStatus.APPROVED);
            await expect(service.getActivation('good-token')).resolves.toMatchObject({ firstName: 'Priya' });
        });
    });
});

describe('AuthService.signup with the waitlist on', () => {
    it('refuses sign-up, so accounts come only from approval or an invite', async () => {
        const users = { create: jest.fn() };
        const service = new AuthService({} as never, {} as never, { get: (key: string) => key === 'accessRequired' } as never, users as never, {} as never, {} as never);
        await expect(service.signup({ firstName: 'P', lastName: 'N', email: 'p@shop.com', password: 'a-strong-password' })).rejects.toBeInstanceOf(ForbiddenException);
        expect(users.create).not.toHaveBeenCalled();
    });
});
