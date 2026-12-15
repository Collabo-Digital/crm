import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { GST_PERCENT, PLANS } from './pricing';

it('keeps the signed-out plan cards identical to the billing engine', () => {
    const published = JSON.parse(readFileSync(resolve(__dirname, '../../../client/app/lib/public-plans.json'), 'utf8'));
    expect(published).toEqual({ gstPercent: GST_PERCENT, plans: PLANS });
    expect(PLANS.filter(p => p.selfServe).map(p => Math.round(p.price!.INR * (100 + GST_PERCENT))))
        .toEqual([590000, 1770000]);
});
