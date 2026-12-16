// Run after npm run build and prisma db push on a disposable local database.
// WA_TEST_DATABASE_URL=postgresql://... WA_TEST_REDIS_URL=redis://... node test/whatsapp-reliability.cjs
// Creates uniquely named synthetic tenants and a private BullMQ queue. No provider calls.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const { Queue, Worker } = require('bullmq');
const { MessageIngestService } = require('../dist/src/messaging/message-ingest.service');
const { ConsentService } = require('../dist/src/messaging/consent.service');
const { BroadcastTracker } = require('../dist/src/messaging/broadcast-tracker');
const { liveCheckout } = require('../dist/src/commerce/shopify-recovery');

const url = process.env.WA_TEST_DATABASE_URL;
const redis = process.env.WA_TEST_REDIS_URL;
for (const target of [url, redis]) assert.equal(new URL(target).hostname, '127.0.0.1');
const prisma = new PrismaClient({ datasourceUrl: url });
const run = 'wa-test-' + randomUUID();
const tenants = Number(process.env.WA_TENANTS || 10);
assert(Number.isInteger(tenants) && tenants >= 2 && tenants <= 1000);
const ids = Array.from({ length: tenants }, (_, i) => run + '-' + i);
const now = new Date();
const old = new Date(+now - 25 * 3600_000);
const channel = id => ({ id, organizationId: id, platform: 'WHATSAPP' });
const tracker = new BroadcastTracker(prisma);
const service = new MessageIngestService(prisma, {}, {}, {}, { publish() {} }, {}, tracker, {}, {});
const consent = new ConsentService();
const queue = new Queue(run, { connection: { url: redis } });
let worker;

async function test() {
    await prisma.organization.createMany({ data: ids.map(id => ({ id, name: id, slug: id })) });
    await prisma.channel.createMany({ data: ids.map(id => ({ ...channel(id), name: id, status: 'CONNECTED' })) });
    await prisma.channelContact.createMany({ data: ids.map(id => ({ ...channel(id), channelId: id, externalId: '123' })) });
    await prisma.conversation.createMany({ data: ids.map(id => ({ ...channel(id), channelId: id, contactId: id, lastInboundAt: now })) });
    await prisma.broadcast.createMany({ data: ids.map(id => ({ id, organizationId: id, name: run, channelId: id, status: 'SENDING' })) });
    await prisma.message.createMany({ data: ids.map(id => ({
        ...channel(id), channelId: id, contactId: id, conversationId: id, toAddress: '123',
        externalId: 'same-id', status: 'SENT', kind: 'TEMPLATE', body: {},
    })) });
    await prisma.broadcastRecipient.createMany({ data: ids.map(id => ({
        organizationId: id, broadcastId: id, contactId: id, status: 'SENT', messageId: id,
    })) });
    const id = ids[0];
    const record = (type, at) => prisma.$transaction(tx => consent.record(tx, channel(id), type, 'test', null, null, at));
    await Promise.all([record('OPT_OUT', now), record('OPT_IN', old), record('OPT_IN', now)]);
    const contact = () => prisma.channelContact.findUniqueOrThrow({ where: { id } });
    assert.deepEqual((await contact()).optedOutAt, now);
    await record('OPT_IN', new Date(+now + 1));
    assert.equal((await contact()).optedOutAt, null);
    await prisma.$transaction(tx => service.upsertConversation(tx, channel(id), id, null, {
        at: old, preview: 'delayed', inbound: true, live: true, opensWindow: true, reopen: false,
    }));
    assert.deepEqual((await prisma.conversation.findUniqueOrThrow({ where: { id } })).lastInboundAt, now);

    const store = id + '-shop';
    await prisma.channel.create({ data: { id: store, organizationId: id, platform: 'SHOPIFY', name: 'Test', status: 'CONNECTED' } });
    const recoveryUrl = 'https://example.myshopify.com/123/checkouts/abc/recover?key=abc%2B1&locale=en';
    await prisma.checkout.create({ data: { id, channelId: store, organizationId: id, externalId: id, recoveryUrl } });
    assert.equal(await liveCheckout(prisma, id, id), recoveryUrl);
    assert.equal(await liveCheckout(prisma, ids[1], id), null);
    await prisma.channel.update({ where: { id: store }, data: { isEnabled: false } });
    assert.equal(await liveCheckout(prisma, id, id), null);
    await prisma.channel.update({ where: { id: store }, data: { isEnabled: true } });
    await prisma.checkout.update({ where: { id }, data: { completedAt: now } });
    assert.equal(await liveCheckout(prisma, id, id), null);

    const receive = (key, status) => service.applyStatus(channel(key), 'same-id', { at: now, status });
    const real = tracker.onStatus;
    tracker.onStatus = async () => { throw Error('injected failure'); };
    await assert.rejects(receive(id, 'DELIVERED'), /injected failure/);
    tracker.onStatus = real;
    assert.equal((await prisma.message.findUniqueOrThrow({ where: { id } })).status, 'SENT');
    assert.equal(await prisma.contactDailyStat.count({ where: { contactId: id } }), 0);
    const duplicate = await Promise.all(Array.from({ length: 100 }, () => receive(id, 'DELIVERED')));
    assert.equal(duplicate.filter(Boolean).length, 1);
    const jobs = ids.flatMap(key => ['READ', 'DELIVERED', 'SENT', 'READ', 'DELIVERED', 'SENT', 'DELIVERED', 'READ', 'SENT', 'READ']
        .map(status => ({ name: 'receipt', data: { key, status } })));
    const rounds = Number(process.env.WA_ROUNDS || 1);
    assert(Number.isInteger(rounds) && rounds > 0 && rounds <= 10);
    const batch = jobs.slice();
    for (let i = 1; i < rounds; i++) jobs.push(...batch);
    for (let i = 0; i < jobs.length; i += 500) await queue.addBulk(jobs.slice(i, i + 500));
    const start = Date.now();
    worker = new Worker(run, job => receive(job.data.key, job.data.status), { connection: { url: redis }, concurrency: 12 });
    worker.on('failed', (_, err) => console.error(err.message));
    while ((await queue.getCompletedCount()) < jobs.length) {
        assert.equal(await queue.getFailedCount(), 0);
        assert(Date.now() - start < 300_000, 'queue timed out');
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    const elapsed = Date.now() - start;
    const scope = { organizationId: { in: ids } };
    assert.equal(await prisma.message.count({ where: { ...scope, status: 'READ' } }), tenants);
    assert.equal(await prisma.broadcastRecipient.count({ where: { ...scope, status: 'READ' } }), tenants);
    assert.equal(await prisma.contactDailyStat.count({ where: { ...scope, deliveredCount: 1 } }), tenants);
    console.log(JSON.stringify({ tenants, jobs: jobs.length, elapsedMs: elapsed, receiptsPerSecond: Math.round(jobs.length * 1000 / elapsed), deliveredCredits: tenants }));
}

test().finally(async () => {
    await worker?.close();
    await queue.obliterate();
    await queue.close();
    await prisma.organization.deleteMany({ where: { id: { in: ids } } });
    await prisma.$disconnect();
}).catch(err => { console.error(err); process.exitCode = 1; });
