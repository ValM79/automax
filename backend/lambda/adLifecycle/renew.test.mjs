// In-memory tests of the automatic renewal of free ads (and the emails around it) against a fake DynamoDB, no AWS access needed.
//
//   cd backend/lambda
//   node --experimental-test-module-mocks --test adLifecycle/renew.test.mjs
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (n) => new Date(Date.now() - n * DAY).toISOString();

const db = new Map();
const sent = [];

mock.module('../_lib/common.mjs', {
  namedExports: {
    TABLES: { UserAd: 'UserAd', User: 'User' },
    getSecrets: async () => ({ RESEND_API_KEY: 'test' }),
    sanitize: (v, n) => String(v ?? '').slice(0, n),
    ddb: {
      send: async (cmd) => {
        const input = cmd.input;
        const v = input.ExpressionAttributeValues || {};
        switch (cmd.constructor.name) {
          // the abandoned-draft sweep asks with :cutoff and has nothing to delete here
          case 'ScanCommand': return { Items: ':cutoff' in v ? [] : [...db.values()].filter((a) => a.status === 'active').map((a) => structuredClone(a)) };
          case 'GetCommand': return { Item: { email: `${input.Key.id}@example.com`, display_name: 'Pat' } };
          case 'UpdateCommand': {
            const ad = db.get(input.Key.id);
            const fail = () => { const e = new Error('condition'); e.name = 'ConditionalCheckFailedException'; throw e; };
            if (':c' in v) { if (ad.created_date !== v[':c']) fail(); ad.expiry_notice_for = v[':c']; return {}; }
            if (ad.status !== 'active') fail();
            if (':expired' in v) { ad.status = 'expired'; return {}; }
            if (ad.created_date !== v[':old']) fail();
            ad.originalCreatedDate = ad.originalCreatedDate || ad.created_date;
            ad.renewCount = (ad.renewCount || 0) + 1;
            ad.created_date = v[':now'];
            ad.listingDays = v[':days'];
            return {};
          }
          default: throw new Error(`fake ddb: unsupported ${cmd.constructor.name}`);
        }
      },
    },
  },
});

const lifecycle = await import('./index.mjs');
const notice = await import('../adExpiryNotice/index.mjs');
const { liveSince } = await import('../adSearchAlerts/index.mjs');

const ad = (id, over = {}) => ({ id, created_by_id: 'u1', title: id, status: 'active', packageName: 'Free', listingDays: 62, created_date: daysAgo(5), ...over });
const seed = (...ads) => { db.clear(); sent.length = 0; for (const a of ads) db.set(a.id, structuredClone(a)); };

test('a free ad in its last day is renewed: new period from now, first date kept, still active', async () => {
  const old = daysAgo(61.5);
  seed(ad('a', { created_date: old }));
  const res = await lifecycle.handler();
  assert.equal(res.renewed, 1);
  assert.equal(res.expired, 0);
  const a = db.get('a');
  assert.equal(a.status, 'active');
  assert.equal(a.listingDays, 62);
  assert.ok(Date.now() - Date.parse(a.created_date) < 5000, 'newest first, so it is at the top');
  assert.equal(a.originalCreatedDate, old);
  assert.equal(a.renewCount, 1);
});

test('a second renewal keeps the very first date, and an overdue ad is renewed rather than expired', async () => {
  const first = daysAgo(200);
  seed(ad('a', { created_date: daysAgo(70), originalCreatedDate: first, renewCount: 1 }));
  await lifecycle.handler();
  assert.equal(db.get('a').status, 'active');
  assert.equal(db.get('a').originalCreatedDate, first);
  assert.equal(db.get('a').renewCount, 2);
});

test('not renewed: a free ad with time left, a sold ad; a paid ad still expires', async () => {
  seed(
    ad('fresh', { created_date: daysAgo(30) }),
    ad('sold', { status: 'sold', created_date: daysAgo(90) }),
    ad('paid', { packageName: 'Basic', listingDays: 60, created_date: daysAgo(61) }),
  );
  const res = await lifecycle.handler();
  assert.equal(res.renewed, 0);
  assert.equal(res.expired, 1);
  assert.equal(db.get('fresh').renewCount, undefined);
  assert.equal(db.get('sold').status, 'sold');
  assert.equal(db.get('paid').status, 'expired');
});

test('owners are told a free ad will be renewed and moved to the top; a paid ad still gets the expiry warning', async () => {
  seed(
    ad('Golf', { created_date: daysAgo(59.5) }),
    ad('Transit', { packageName: 'Basic', listingDays: 60, created_date: daysAgo(57.5) }),
  );
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (_url, opts) => { sent.push(JSON.parse(opts.body)); return { ok: true }; };
  try {
    await notice.handler();
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(sent.length, 2);
  assert.match(sent[0].subject, /will be renewed and moved to the top: Golf/);
  assert.match(sent[0].text, /You do not need to do anything/);
  assert.match(sent[0].text, /Mark as Sold/);
  assert.doesNotMatch(sent[0].text, /Transit/);
  assert.match(sent[1].subject, /expires in 3 days: Transit/);
  assert.equal(db.get('Golf').expiry_notice_for, db.get('Golf').created_date);
});

test('saved searches treat a renewed ad as listed on its first date, not as new', () => {
  assert.equal(liveSince({ created_date: daysAgo(0), originalCreatedDate: '2026-01-01T00:00:00.000Z' }), '2026-01-01T00:00:00.000Z');
});
