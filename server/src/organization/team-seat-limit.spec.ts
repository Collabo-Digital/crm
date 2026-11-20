import { ForbiddenException } from '@nestjs/common';
import { InviteStatus, OrganizationType, UserRole } from '@prisma/client';

import { InvitesService } from './invites.service';
import { MembersService } from './members.service';

/** The plan's team size (billing/entitlements.ts) is checked wherever a seat is taken. */
describe('team seat limit — invitations', () => {
    const inOneWeek = () => new Date(Date.now() + 7 * 86_400_000);
    const yesterday = () => new Date(Date.now() - 86_400_000);

    function build(existingInvite: Record<string, unknown> | null = null) {
        const prisma = {
            organization: { findUnique: jest.fn().mockResolvedValue({ id: 'org', name: 'Shop', type: OrganizationType.ORGANIZATION }) },
            teamInvite: {
                findFirst: jest.fn().mockResolvedValue(existingInvite),
                create: jest.fn().mockImplementation(({ data }: { data: Record<string, unknown> }) =>
                    Promise.resolve({ id: 'inv_new', status: InviteStatus.PENDING, vendorScope: null, ...data }),
                ),
                update: jest.fn().mockImplementation(({ data }: { data: Record<string, unknown> }) => Promise.resolve({ ...existingInvite, ...data })),
            },
        };
        const email = { sendTeamInvite: jest.fn().mockResolvedValue(undefined) };
        const users = { findIdByEmail: jest.fn().mockResolvedValue(null) };
        const redis = { allowInviteFromSender: jest.fn().mockResolvedValue(true), allowEmailSend: jest.fn().mockResolvedValue(true) };
        const entitlements = { assertSeatAvailable: jest.fn().mockResolvedValue(undefined) };
        const service = new InvitesService(prisma as never, email as never, users as never, redis as never, entitlements as never);
        return { service, prisma, email, entitlements };
    }
    const invite = (overrides: Record<string, unknown>) => ({
        id: 'inv_1', email: 'a@b.c', name: null, role: UserRole.AGENT, vendorScope: null, permissions: null,
        status: InviteStatus.PENDING, expiresAt: inOneWeek(), createdAt: new Date(), token: 't1', organization: { name: 'Shop' },
        ...overrides,
    });

    it('checks for a free seat before inviting someone into the team', async () => {
        const { service, entitlements } = build();
        await service.send('org', 'u1', { email: 'a@b.c', role: UserRole.AGENT });
        expect(entitlements.assertSeatAvailable).toHaveBeenCalledWith('org');
    });

    it('does not use a seat for a viewer invitation', async () => {
        const { service, entitlements } = build();
        await service.send('org', 'u1', { email: 'a@b.c', role: UserRole.VIEWER });
        expect(entitlements.assertSeatAvailable).not.toHaveBeenCalled();
    });

    it('creates and emails nothing when the team is full', async () => {
        const { service, prisma, email, entitlements } = build();
        entitlements.assertSeatAvailable.mockRejectedValue(new ForbiddenException('Plan limit reached: your plan allows 5 team members'));

        await expect(service.send('org', 'u1', { email: 'a@b.c', role: UserRole.ADMIN })).rejects.toThrow('Plan limit reached');
        expect(prisma.teamInvite.create).not.toHaveBeenCalled();
        expect(email.sendTeamInvite).not.toHaveBeenCalled();
    });

    it('re-sends an open invitation without asking for another seat', async () => {
        const { service, entitlements } = build(invite({}));
        await service.resend('org', 'inv_1', 'u1');
        expect(entitlements.assertSeatAvailable).not.toHaveBeenCalled();
    });

    it.each([
        ['a lapsed', { expiresAt: yesterday() }],
        ['a cancelled', { status: InviteStatus.REVOKED }],
    ])('asks for a seat before reviving %s invitation, leaving that invitation out of the count', async (_caseName, overrides) => {
        const { service, entitlements } = build(invite(overrides));
        await service.resend('org', 'inv_1', 'u1');
        expect(entitlements.assertSeatAvailable).toHaveBeenCalledWith('org', 'inv_1');
    });

    it('does not revive an invitation when the team is full', async () => {
        const { service, prisma, entitlements } = build(invite({ status: InviteStatus.REVOKED }));
        entitlements.assertSeatAvailable.mockRejectedValue(new ForbiddenException('Plan limit reached'));

        await expect(service.resend('org', 'inv_1', 'u1')).rejects.toThrow('Plan limit reached');
        expect(prisma.teamInvite.update).not.toHaveBeenCalled();
    });
});

describe('team seat limit — role changes', () => {
    function build(currentRole: UserRole) {
        const prisma = {
            organizationMember: {
                findFirst: jest.fn().mockResolvedValue({ id: 'm1', userId: 'u2', role: currentRole }),
                update: jest.fn().mockResolvedValue({ id: 'm1' }),
            },
        };
        const redis = { deleteSession: jest.fn().mockResolvedValue(undefined) };
        const entitlements = { assertSeatAvailable: jest.fn().mockResolvedValue(undefined) };
        const service = new MembersService(prisma as never, redis as never, {} as never, {} as never, entitlements as never);
        return { service, prisma, entitlements };
    }

    it('asks for a seat when a viewer is moved into the team', async () => {
        const { service, entitlements } = build(UserRole.VIEWER);
        await service.updateRole('org', 'm1', UserRole.AGENT);
        expect(entitlements.assertSeatAvailable).toHaveBeenCalledWith('org');
    });

    it('keeps the viewer a viewer when the team is full', async () => {
        const { service, prisma, entitlements } = build(UserRole.VIEWER);
        entitlements.assertSeatAvailable.mockRejectedValue(new ForbiddenException('Plan limit reached'));

        await expect(service.updateRole('org', 'm1', UserRole.MANAGER)).rejects.toThrow('Plan limit reached');
        expect(prisma.organizationMember.update).not.toHaveBeenCalled();
    });

    it.each([
        ['an agent becomes an admin', UserRole.AGENT, UserRole.ADMIN],
        ['a manager becomes a viewer', UserRole.MANAGER, UserRole.VIEWER],
    ])('asks for no seat when %s', async (_caseName, currentRole, newRole) => {
        const { service, entitlements } = build(currentRole);
        await service.updateRole('org', 'm1', newRole);
        expect(entitlements.assertSeatAvailable).not.toHaveBeenCalled();
    });
});
