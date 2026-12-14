import type { Prisma } from '@prisma/client';

/** Only the URL supplied by the Shopify checkout webhook. Do not rebuild
 * its host, opaque path or signed query, even for custom store domains. */
export function shopifyRecoveryUrl(value: string | null): string | null {
    if (!value || /[\s\\]/.test(value)) return null;
    try {
        const url = new URL(value);
        if (url.protocol !== 'https:' || url.username || url.password || url.port ||
            /(^|\.)collabo\.store\.?$/i.test(url.hostname) || !/\/checkouts?\/[^/]+/.test(url.pathname)) return null;
        return value;
    } catch {
        return null;
    }
}

export async function liveCheckout(db: Pick<Prisma.TransactionClient, 'checkout'>, organizationId: string, id: string) {
    const row = await db.checkout.findFirst({
        where: {
            id, organizationId, completedAt: null,
            channel: { organizationId, platform: 'SHOPIFY', status: 'CONNECTED', isEnabled: true },
        },
        select: { recoveryUrl: true },
    });
    return shopifyRecoveryUrl(row?.recoveryUrl ?? null);
}
