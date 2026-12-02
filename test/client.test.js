import test from 'node:test';
import assert from 'node:assert/strict';
import { startFakeApi } from './helpers/fake-api.js';
import { AdminClient, TokenBucket } from '../src/client.js';
import { ApiError, mapApiError } from '../src/errors.js';

const mk = (api, o = {}) => new AdminClient({ baseUrl: api.baseUrl, adminKey: api.adminSecret, readTimeoutMs: 400, writeTimeoutMs: 400, bucket: new TokenBucket({ perSecond: 1000, burst: 1000 }), ...o });

test('a read retries once on a 5xx and then succeeds', async () => {
  const api = await startFakeApi();
  try {
    api.fail({ method: 'GET', path: '/v1/admin/customers', kind: 'status', status: 503 });
    const res = await mk(api).get('/v1/admin/customers', { limit: 5 });
    assert.equal(res.status, 200);
    assert.equal(api.reads().length, 2);
  } finally { await api.close(); }
});

test('a read that fails twice throws (never empty data)', async () => {
  const api = await startFakeApi();
  try {
    api.fail({ method: 'GET', path: '/v1/admin/customers', kind: 'status', status: 500, left: 2 });
    await assert.rejects(() => mk(api).get('/v1/admin/customers'), (e) => e instanceof ApiError && e.status === 500);
    assert.equal(api.reads().length, 2);
  } finally { await api.close(); }
});

test('a read retries once on a dropped connection and on a timeout', async () => {
  const api = await startFakeApi();
  try {
    api.fail({ method: 'GET', path: '/v1/admin/plans', kind: 'destroy' });
    assert.equal((await mk(api).get('/v1/admin/plans')).status, 200);
    api.state.requests.length = 0;
    api.fail({ method: 'GET', path: '/v1/admin/plans', kind: 'hang' });
    assert.equal((await mk(api).get('/v1/admin/plans')).status, 200);
    assert.equal(api.reads().length, 2);
  } finally { await api.close(); }
});

test('a read does not retry a 4xx', async () => {
  const api = await startFakeApi();
  try {
    await assert.rejects(() => mk(api).get('/v1/admin/customers/ffffffff-ffff-4fff-8fff-ffffffffffff'), (e) => e.status === 404);
    assert.equal(api.reads().length, 1);
  } finally { await api.close(); }
});

test('a write is sent exactly once with its Idempotency-Key and never retried on 5xx, timeout or network error', async () => {
  const api = await startFakeApi();
  try {
    for (const f of [{ kind: 'status', status: 503 }, { kind: 'destroy' }, { kind: 'hang' }]) {
      api.state.requests.length = 0;
      api.fail({ method: 'POST', path: '/v1/admin/customers', ...f });
      await assert.rejects(() => mk(api).write('POST', '/v1/admin/customers', { name: 'x' }, 'idem-1'), (e) => e instanceof ApiError);
      assert.equal(api.writes().length, 1, JSON.stringify(f));
      assert.equal(api.writes()[0].idem, 'idem-1');
    }
  } finally { await api.close(); }
});

test('a write without an Idempotency-Key is refused locally', async () => {
  const api = await startFakeApi();
  try {
    await assert.rejects(() => mk(api).write('POST', '/v1/admin/customers', { name: 'x' }, ''), /Idempotency-Key/);
    assert.equal(api.state.requests.length, 0);
  } finally { await api.close(); }
});

test('redirects are never followed (the key would ride along)', async () => {
  const api = await startFakeApi();
  try {
    api.fail({ method: 'GET', path: '/v1/admin/me', kind: 'status', status: 302, body: {}, headers: { location: 'http://127.0.0.1:1/steal' } });
    await assert.rejects(() => mk(api).get('/v1/admin/me'), (e) => e.status === 302 && e.apiCode === 'redirect_refused');
    assert.equal(api.state.requests.length, 1);
  } finally { await api.close(); }
});

test('a 2xx that is not JSON is an error, not an empty answer', async () => {
  const api = await startFakeApi();
  try {
    const c = mk(api, { fetchImpl: async () => new Response('<html>hi</html>', { status: 200 }) });
    await assert.rejects(() => c.get('/v1/admin/customers'), (e) => e.code === undefined && e.status === 502);
  } finally { await api.close(); }
});

test('the bucket paces reads at the configured rate', async () => {
  let t = 0; const slept = [];
  const b = new TokenBucket({ perSecond: 5, burst: 2, now: () => t, sleep: async (ms) => { slept.push(ms); t += ms; } });
  await b.take(); await b.take(); await b.take();
  assert.equal(slept.length, 1);
  assert.ok(slept[0] >= 190 && slept[0] <= 210);
});

test('error mapping: the codes the design promises', () => {
  const http = (status, code, extra = {}) => new ApiError({ kind: 'http', status, code, message: code, ...extra });
  assert.equal(mapApiError(http(401, 'unknown_key')).code, 'auth_failed');
  assert.equal(mapApiError(http(401, 'missing_key')).code, 'auth_failed');
  assert.equal(mapApiError(http(403, 'agent_key_forbidden')).code, 'wrong_key_type');
  assert.equal(mapApiError(http(403, 'missing_scope')).code, 'missing_scope');
  assert.equal(mapApiError(http(404, 'not_found'), { thing: 'plan' }).next_tool, 'list_plans');
  assert.equal(mapApiError(http(409, 'live_key_on_plan')).code, 'live_key_refused');
  assert.equal(mapApiError(http(409, 'conflict')).code, 'conflict');
  assert.equal(mapApiError(http(409, 'idempotency_conflict')).code, 'internal_idempotency');
  assert.equal(mapApiError(http(400, 'invalid_idempotency_key')).code, 'internal_idempotency');
  assert.equal(mapApiError(http(400, 'invalid_request')).code, 'invalid_input');
  const rl = mapApiError(http(429, 'rate_limited', { retryAfter: 12 }));
  assert.equal(rl.code, 'rate_limited'); assert.equal(rl.retry_after_s, 12); assert.equal(rl.retryable, true);
  assert.equal(mapApiError(http(429, 'too_many_failed_auth')).code, 'too_many_failed_auth');
  assert.equal(mapApiError(http(503, 'db_timeout')).code, 'api_unavailable');
  assert.equal(mapApiError(http(500, 'x'), { write: true }).code, 'write_outcome_unknown');
  assert.equal(mapApiError(http(500, 'x'), { write: false }).code, 'api_unavailable');
  assert.equal(mapApiError(new ApiError({ kind: 'timeout' }), { write: true }).code, 'write_outcome_unknown');
  assert.equal(mapApiError(new ApiError({ kind: 'network' }), { write: false }).code, 'api_unavailable');
  assert.equal(mapApiError(new ApiError({ kind: 'network' }), { write: true }).next_tool, 'list_changes');
});
