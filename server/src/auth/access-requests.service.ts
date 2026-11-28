import { createHash, randomBytes } from 'node:crypto';
import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AccessRequestStatus, FreePlanGrantStatus, Prisma } from '@prisma/client';
import type { QueryAccessRequestsDto } from '../admin/dto/query-access-requests.dto';
import { pricingPlan } from '../billing/pricing';
import { normalizeEmail } from '../common/utils/email.util';
import { EmailService } from '../email/email.service';
import { PrismaService } from '../prisma/prisma.service';
import { UserService } from '../user/user.service';
import { AuthService } from './auth.service';
import type { ActivateAccountDto, ApproveAccessRequestDto, RequestAccessDto } from './dto/access-request.dto';

const ACTIVATION_LINK_DAYS = 7;
const INVALID_LINK = 'This link has expired or has already been used. Ask the Collabo team for a new one.';
const SEARCHED_FIELDS = ['email', 'firstName', 'lastName', 'companyName'] as const;
/** What the admin list shows: never the link's hash. */
const LISTED_FIELDS = {
    id: true,
    email: true,
    firstName: true,
    lastName: true,
    phone: true,
    companyName: true,
    website: true,
    status: true,
    activationExpiresAt: true,
    reviewedAt: true,
    createdAt: true,
} satisfies Prisma.AccessRequestSelect;

const hashActivationToken = (activationToken: string) => createHash('sha256').update(activationToken).digest('hex');
const isUniqueViolation = (error: unknown) =>
    error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';

/**
 * The waitlist: while sign-up is closed (ACCESS_REQUIRED), people ask for an
 * account, the Collabo team approves or rejects, and an approval emails a
 * one-time link that makes the account, already verified.
 */
@Injectable()
export class AccessRequestsService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly config: ConfigService,
        private readonly userService: UserService,
        private readonly authService: AuthService,
        private readonly emailService: EmailService,
    ) { }

    isAccessRequired(): boolean {
        return this.config.get<boolean>('accessRequired') === true;
    }

    /** The public form. Always the same answer, so it cannot reveal whether an email is known. */
    async request(dto: RequestAccessDto): Promise<{ received: true }> {
        const email = normalizeEmail(dto.email);
        const [existingUserId, existingRequestCount] = await Promise.all([
            this.userService.findIdByEmail(email),
            this.prisma.accessRequest.count({ where: { email } }),
        ]);
        if (existingUserId || existingRequestCount > 0) return { received: true };

        try {
            const accessRequest = await this.prisma.accessRequest.create({
                data: {
                    email,
                    firstName: dto.firstName.trim(),
                    lastName: dto.lastName.trim(),
                    phone: dto.phone.trim(),
                    companyName: dto.companyName.trim(),
                    website: dto.website?.trim() || null,
                },
            });
            await this.emailService.sendAccessRequestToTeam(this.config.get<string[]>('superAdminEmails') ?? [], accessRequest);
        } catch (error) {
            // The same email submitted twice at once: the unique index keeps one, the answer stays the same.
            if (!isUniqueViolation(error)) throw error;
        }
        return { received: true };
    }

    async list(query: QueryAccessRequestsDto) {
        const page = query.page ?? 1;
        const limit = query.limit ?? 20;
        const search = query.search?.trim();
        const where: Prisma.AccessRequestWhereInput = {
            ...(query.status ? { status: query.status } : {}),
            ...(search ? { OR: SEARCHED_FIELDS.map((field) => ({ [field]: { contains: search, mode: 'insensitive' } })) } : {}),
        };
        const [data, total] = await Promise.all([
            this.prisma.accessRequest.findMany({
                where,
                select: LISTED_FIELDS,
                orderBy: { createdAt: 'desc' },
                skip: (page - 1) * limit,
                take: limit,
            }),
            this.prisma.accessRequest.count({ where }),
        ]);
        return { data, meta: { total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) } };
    }

    async approve(requestId: string, adminUserId: string, dto: ApproveAccessRequestDto): Promise<{ status: AccessRequestStatus }> {
        const accessRequest = await this.findPending(requestId);
        if (await this.userService.findIdByEmail(accessRequest.email)) {
            throw new ConflictException('This email already has an account.');
        }
        const freeMonths = dto.freePlan && dto.freeMonths ? { plan: dto.freePlan, months: dto.freeMonths } : null;
        const activationToken = randomBytes(32).toString('hex');

        try {
            await this.prisma.$transaction(async (tx) => {
                // Only a pending request moves, so a double click or a second admin changes nothing.
                const { count: approvedCount } = await tx.accessRequest.updateMany({
                    where: { id: requestId, status: AccessRequestStatus.PENDING },
                    data: {
                        status: AccessRequestStatus.APPROVED,
                        ...this.newActivationLink(activationToken),
                        reviewedById: adminUserId,
                        reviewedAt: new Date(),
                    },
                });
                if (approvedCount === 0) throw new ConflictException('Someone else just reviewed this request.');
                if (freeMonths) {
                    await tx.freePlanGrant.create({
                        data: {
                            email: accessRequest.email,
                            plan: freeMonths.plan,
                            freeMonths: freeMonths.months,
                            note: 'Given with access approval',
                            createdById: adminUserId,
                        },
                    });
                }
            });
        } catch (error) {
            if (isUniqueViolation(error)) {
                throw new ConflictException('This email already has free months waiting. Approve without free months, or revoke that grant first.');
            }
            throw error;
        }

        await this.emailService.sendAccessApproved({
            to: accessRequest.email,
            firstName: accessRequest.firstName,
            token: activationToken,
            freeMonths: freeMonths ? { planName: pricingPlan(freeMonths.plan).name, months: freeMonths.months } : null,
        });
        return { status: AccessRequestStatus.APPROVED };
    }

    async reject(requestId: string, adminUserId: string): Promise<{ status: AccessRequestStatus }> {
        const { count: rejectedCount } = await this.prisma.accessRequest.updateMany({
            where: { id: requestId, status: AccessRequestStatus.PENDING },
            data: { status: AccessRequestStatus.REJECTED, reviewedById: adminUserId, reviewedAt: new Date() },
        });
        // Says why it did not move: not found, or already reviewed.
        if (rejectedCount === 0) await this.findPending(requestId);
        return { status: AccessRequestStatus.REJECTED };
    }

    /** A new link for an approved request whose link expired or was lost. The old link stops working. */
    async resendLink(requestId: string): Promise<{ resent: true }> {
        const accessRequest = await this.prisma.accessRequest.findUnique({ where: { id: requestId } });
        if (!accessRequest) throw new NotFoundException('Access request not found.');
        if (accessRequest.status !== AccessRequestStatus.APPROVED) {
            throw new ConflictException('Only an approved request that has not been used can get a new link.');
        }
        const activationToken = randomBytes(32).toString('hex');
        await this.prisma.accessRequest.update({ where: { id: requestId }, data: this.newActivationLink(activationToken) });
        const freePlanGrant = await this.prisma.freePlanGrant.findFirst({
            where: { email: accessRequest.email, status: FreePlanGrantStatus.PENDING },
        });
        await this.emailService.sendAccessApproved({
            to: accessRequest.email,
            firstName: accessRequest.firstName,
            token: activationToken,
            freeMonths: freePlanGrant ? { planName: pricingPlan(freePlanGrant.plan).name, months: freePlanGrant.freeMonths } : null,
        });
        return { resent: true };
    }

    /** For the set-password page: who the link is for. */
    async getActivation(activationToken: string) {
        const accessRequest = await this.findByUsableToken(activationToken);
        return { firstName: accessRequest.firstName, lastName: accessRequest.lastName, email: accessRequest.email };
    }

    /** Makes the account from the link, already verified, and signs it in. The link works once. */
    async activate(dto: ActivateAccountDto) {
        const accessRequest = await this.findByUsableToken(dto.token);
        // Spent before the account is made, so two clicks at once cannot make two accounts.
        const { count: claimedCount } = await this.prisma.accessRequest.updateMany({
            where: {
                id: accessRequest.id,
                status: AccessRequestStatus.APPROVED,
                activationTokenHash: hashActivationToken(dto.token),
                activationExpiresAt: { gt: new Date() },
            },
            data: { status: AccessRequestStatus.ACTIVATED },
        });
        if (claimedCount === 0) throw new NotFoundException(INVALID_LINK);

        let userId: string;
        try {
            const user = await this.userService.create({
                email: accessRequest.email,
                password: dto.password,
                firstName: accessRequest.firstName,
                lastName: accessRequest.lastName,
            });
            userId = user.id;
            // Holding the emailed link proves the address, as with a team invite.
            await this.prisma.user.update({
                where: { id: userId },
                data: { emailVerified: true, emailVerifiedAt: new Date(), emailVerifyCode: null, emailVerifyExpires: null },
            });
        } catch (error) {
            // Nothing usable was made: give the link back so the customer can try again.
            await this.prisma.accessRequest.update({ where: { id: accessRequest.id }, data: { status: AccessRequestStatus.APPROVED } });
            throw error;
        }
        await this.prisma.accessRequest.update({
            where: { id: accessRequest.id },
            data: { userId, activationTokenHash: null, activationExpiresAt: null },
        });
        return this.authService.signInVerifiedUser(userId);
    }

    private newActivationLink(activationToken: string) {
        return {
            activationTokenHash: hashActivationToken(activationToken),
            activationExpiresAt: new Date(Date.now() + ACTIVATION_LINK_DAYS * 24 * 60 * 60 * 1000),
        };
    }

    private async findPending(requestId: string) {
        const accessRequest = await this.prisma.accessRequest.findUnique({ where: { id: requestId } });
        if (!accessRequest) throw new NotFoundException('Access request not found.');
        if (accessRequest.status !== AccessRequestStatus.PENDING) {
            throw new ConflictException(`This request is already ${accessRequest.status.toLowerCase()}.`);
        }
        return accessRequest;
    }

    private async findByUsableToken(activationToken: string) {
        const accessRequest = await this.prisma.accessRequest.findUnique({
            where: { activationTokenHash: hashActivationToken(activationToken) },
        });
        const isUsable =
            accessRequest?.status === AccessRequestStatus.APPROVED &&
            !!accessRequest.activationExpiresAt &&
            accessRequest.activationExpiresAt > new Date();
        if (!accessRequest || !isUsable) throw new NotFoundException(INVALID_LINK);
        return accessRequest;
    }
}
