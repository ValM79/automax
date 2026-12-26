// In-memory tests of the entity list (GET /entities/{entity}) against a fake DynamoDB that pages like the real one. No AWS access.
//
//   cd backend/lambda
//   node --experimental-test-module-mocks --test entity-api/list.test.mjs
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { randomBytes } from 'node:crypto';

const PAGE = 100; // records per DynamoDB answer
const rows = [];

mock.module('../_lib/common.mjs', {
  namedExports: {
    TABLES: { UserAd: 'UserAd', Message: 'Message' },
    newId: () => 'new',
    nowIso: () => new Date().toISOString(),
    json: (statusCode, body) => ({ statusCode, headers: {}, body: JSON.stringify(body) }),
    getUserFromEvent: async (e) => (e.headers?.authorization ? { id: e.headers.authorization, role: 'user' } : null),
    ddb: {
      send: async (cmd) => {
        const from = cmd.input.ExclusiveStartKey?.at || 0;
        const to = from + PAGE;
        return { Items: rows.slice(from, to), LastEvaluatedKey: to < rows.length ? { at: to } : undefined };
      },
    },
  },
});
const { handler } = await import('./index.mjs');

const ads = (n, over = () => ({})) => {
  rows.length = 0;
  for (let i = 0; i < n; i++) rows.push({ id: `a${i}`, status: 'active', created_by_id: 'u1', created_date: new Date(Date.UTC(2026, 0, 1) + i * 60000).toISOString(), ...over(i) });
};
const list = async (filter, { limit = 3000000, user, gzip = true } = {}) => {
  const res = await handler({
    requestContext: { http: { method: 'GET' } },
    pathParameters: { entity: 'UserAd' },
    headers: { ...(gzip ? { 'accept-encoding': 'gzip, deflate, br' } : {}), ...(user ? { authorization: user } : {}) },
    queryStringParameters: { filter: JSON.stringify(filter), sort: '-created_date', limit: String(limit) },
  });
  const text = res.isBase64Encoded ? gunzipSync(Buffer.from(res.body, 'base64')).toString() : res.body;
  return { res, items: JSON.parse(text) };
};

test('every live ad is returned, across database pages and past 200, newest first', async () => {
  ads(1234);
  const { res, items } = await list({ status: 'active' });
  assert.equal(res.statusCode, 200);
  assert.equal(items.length, 1234);
  assert.equal(items[0].id, 'a1233');
  assert.equal(items.at(-1).id, 'a0');
});

test('it is compressed for a browser that accepts gzip, and plain otherwise', async () => {
  ads(50);
  const zipped = await list({ status: 'active' });
  assert.equal(zipped.res.headers['Content-Encoding'], 'gzip');
  const plain = await list({ status: 'active' }, { gzip: false });
  assert.equal(plain.res.isBase64Encoded, undefined);
  assert.deepEqual(plain.items, zipped.items);
});

test('a seller gets all of their own ads; a requested limit still applies', async () => {
  ads(450);
  assert.equal((await list({ created_by_id: 'u1' }, { user: 'u1' })).items.length, 450);
  assert.equal((await list({ status: 'active' }, { limit: 20 })).items.length, 20);
});

test('any other list is still capped at 200, and hidden ads stay hidden', async () => {
  ads(450);
  assert.equal((await list({})).items.length, 200);
  ads(450, () => ({ status: 'pending' }));
  assert.equal((await list({ status: 'pending' }, { user: 'u1' })).items.length, 200);
  assert.equal((await list({ status: 'pending' })).items.length, 0);
  assert.equal((await list({ created_by_id: 'u1' }, { user: 'someone' })).items.length, 0);
});

test('a list too big to send is cut at the old end instead of failing', async () => {
  // random text hardly compresses, and every ad gets its own, so this is far over what one answer can carry
  ads(900, () => ({ description: randomBytes(9000).toString('base64') }));
  for (const gzip of [true, false]) {
    const { res, items } = await list({ status: 'active' }, { gzip });
    assert.ok(Buffer.byteLength(JSON.stringify(res)) <= 5.5 * 1024 * 1024);
    assert.ok(items.length > 0 && items.length < 900);
    assert.equal(items[0].id, 'a899');
  }
});
