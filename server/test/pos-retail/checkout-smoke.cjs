const { chromium } = require('playwright'),
    fs = require('node:fs'),
    assert = require('node:assert/strict');
const base = process.cwd() + '/build/client';
const org = {
    id: 'test',
    name: 'Kochi Test',
    slug: 'pos-demo',
    onboardingStatus: 'COMPLETED',
    currency: 'INR',
    timezone: 'Asia/Kolkata',
    billingPlan: 'PRO',
    type: 'BUSINESS',
};
const auth = {
    user: {
        id: 'test',
        firstName: 'Test',
        lastName: 'Cashier',
        email: 'test@example.invalid',
        emailVerified: true,
    },
    accessToken:
        'test.' +
        Buffer.from(
            JSON.stringify({ orgId: 'test', sub: 'test', exp: 4102444800 }),
        ).toString('base64url') +
        '.local',
    refreshToken: 'mock',
    isAuthenticated: true,
    currentOrgId: 'test',
    organizations: [
        {
            id: 'm',
            organizationId: 'test',
            organization: org,
            role: 'OWNER',
            isActive: true,
        },
    ],
};
const product = {
    title: 'Blue kurta',
    variantId: 'v1',
    variantTitle: 'M',
    productId: 'p1',
    price: 1000,
    gstRate: 5,
    stockAtStore: 10,
    trackQuantity: true,
    allowOversell: false,
    sku: 'K1',
    barcode: '123456',
    imageUrl: null,
};
const setup = {
    storeName: 'Test Till',
    staff: [],
    stores: [{ id: 'store', name: 'Kochi', isDefault: true }],
    pricesIncludeTax: false,
    gstEnabled: true,
    composition: false,
    currency: 'INR',
    tiles: [product],
    billDelivery: { whatsapp: { connected: false, template: 'missing' } },
    settings: {
        roundOff: true,
        requireStaffPin: false,
        customerAtCheckout: 'off',
        discountApprovalPercent: 10,
        autoSendBill: false,
        customerRequiredAbove: 50000,
        tileVariantIds: ['v1'],
        upiId: 'test@bank',
    },
};
const quote = {
    payable: 1050,
    tax: 50,
    roundOff: 0,
    total: 1050,
    pricesIncludeTax: false,
    quoteId: 'e'.repeat(64),
};
(async () => {
    const browser = await chromium.launch({
        executablePath: process.env.CHROMIUM_PATH || undefined,
        headless: true,
        args: ['--disable-dev-shm-usage'],
    });
    try {
        for (const width of [1360, 390]) {
            const context = await browser.newContext({
                viewport: { width, height: 900 },
                serviceWorkers: 'block',
            });
            const p = await context.newPage();
            const requests = [],
                errors = [];
            p.setDefaultTimeout(5000);
            p.on('pageerror', (e) => errors.push(e.message));
            p.on('console', (m) => {
                if (m.type() === 'error') errors.push(m.text().slice(0, 170));
            });
            await p.addInitScript((state) => {
                localStorage.setItem(
                    'crm-auth',
                    JSON.stringify({ state, version: 0 }),
                );
            }, auth);
            await p.route('**/*', async (r) => {
                const u = new URL(r.request().url()),
                    path = u.pathname;
                if (path.startsWith('/api/v1/')) {
                    let data = path.endsWith('/live') ? [] : {};
                    requests.push(path);
                    if (path.endsWith('/pos/setup')) data = setup;
                    if (path.endsWith('/pos/products')) data = [product];
                    if (path.endsWith('/pos/quote')) data = quote;
                    if (path.endsWith('/pos/sales')) {
                        const input = r.request().postDataJSON();
                        assert.equal(input.quoteId, quote.quoteId);
                        assert.equal(input.payments[0].amount, 1050);
                        data = {
                            orderId: 'o1',
                            orderName: '#1001',
                            total: 1050,
                            payable: 1050,
                            paid: 1050,
                            roundOff: 0,
                            balanceDue: 0,
                            change: 0,
                            financialStatus: 'PAID',
                            billUrl: 'https://example.invalid/b/demo',
                            delivery: [],
                        };
                    }
                    if (path.endsWith('/organizations'))
                        data = auth.organizations;
                    if (path.endsWith('/auth/switch-org'))
                        data = { ...auth, currentOrganization: org };
                    if (path.endsWith('/users/me') || path.endsWith('/auth/me'))
                        data = {
                            ...auth.user,
                            user: auth.user,
                            organizations: auth.organizations,
                        };
                    return r.fulfill({
                        status: 200,
                        headers: {
                            'access-control-allow-origin': 'http://127.0.0.1',
                            'access-control-allow-credentials': 'true',
                        },
                        json: { success: true, data },
                    });
                }
                if (u.hostname !== '127.0.0.1') return r.abort();
                const file =
                    base + (path === '/orders/pos' ? '/index.html' : path);
                if (fs.existsSync(file) && fs.statSync(file).isFile())
                    return r.fulfill({ path: file });
                return r.fulfill({ status: 404, body: 'missing' });
            });
            try {
                await p.goto('http://127.0.0.1/orders/pos');
                await p
                    .getByText('Blue kurta', { exact: false })
                    .filter({ visible: true })
                    .first()
                    .click();
                await p.getByText('Hold items', { exact: true }).click();
                await p.reload();
                await p
                    .getByRole('button', { name: /Resume / })
                    .first()
                    .click();
                await p
                    .getByRole('button', { name: /Charge / })
                    .filter({ visible: true })
                    .first()
                    .click();
                await p.getByText(/Final bill/).waitFor();
                await p
                    .getByRole('button', { name: /Take .*cash/ })
                    .first()
                    .click();
                await p
                    .getByRole('button', { name: /New sale/i })
                    .first()
                    .waitFor();
                assert.equal(
                    requests.filter((q) => q.endsWith('/pos/sales')).length,
                    1,
                );
                console.log(
                    'PASS',
                    width,
                    'hold, reload, resume, quote, cash payment',
                    errors.slice(0, 3),
                );
            } catch (e) {
                console.log(
                    'FAIL',
                    width,
                    e.message.slice(0, 360),
                    p.url(),
                    requests.slice(-12),
                    (await p.locator('body').innerText()).slice(-650),
                    errors.slice(-5),
                );
                process.exitCode = 1;
            }
            await context.close();
        }
    } finally {
        await browser.close();
    }
})();
