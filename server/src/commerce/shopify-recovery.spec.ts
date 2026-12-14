import { shopifyRecoveryUrl } from './shopify-recovery';

describe('Shopify checkout recovery', () => {
    it.each([null, '', 'javascript:invalid', 'http://example.com/checkouts/a',
        'https://collabo.store/c/example', 'https://app.collabo.store/checkouts/a',
        'https://example.myshopify.com@other.example/checkouts/a', 'https://example.com/'])(
        'rejects %s', (url) => expect(shopifyRecoveryUrl(url)).toBeNull(),
    );
    it.each(['my-store.myshopify.com', 'merchant.example'])('preserves the signed URL on %s', (host) => {
        const url = `https://${host}/123/checkouts/abc/recover?key=a%2Bb&locale=en`;
        expect(shopifyRecoveryUrl(url)).toBe(url);
    });
});
