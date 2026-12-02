// A small in-memory stand-in for /v1/admin/* (the shapes in docs/openapi.json after MCP PR1). It records every request
// (method, path, query, Idempotency-Key, body) so tests can assert exactly what the MCP server sent, and it can inject
// failures. It is NOT the real API: the integration tests run the real one.
import http from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';

export const ADMIN_SECRET = `ord_admin_${randomBytes(32).toString('base64url')}`;
export const ALL_SCOPES = ['customers:write', 'keys:write', 'keys:revoke', 'plans:write', 'plans:mode', 'usage:read'];

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const unb64 = (s) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));

export async function startFakeApi({ scopes = ALL_SCOPES, adminSecret = ADMIN_SECRET } = {}) {
  const st = {
    me: { id: randomUUID(), label: 'agent: tests', scopes, expires_at: new Date(Date.now() + 80 * 86400e3).toISOString() },
    customers: [], plans: [], keys: [], changes: [], decisions: [],
    requests: [], idem: new Map(), failures: [], nextChange: 1,
  };
  const iso = () => new Date().toISOString();
  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', 'x-request-id': 'req_fake0000001', ...headers });
    res.end(JSON.stringify(body));
  };
  const err = (res, status, code, message, headers) => send(res, status, { error: { code, message, request_id: 'req_fake0000001' } }, headers);
  const need = (res, ...anyOf) => {
    if (anyOf.some((s) => st.me.scopes.includes(s))) return true;
    err(res, 403, 'missing_scope', `This admin key needs ${anyOf[0]}.`);
    return false;
  };
  const log = (action, entity_type, entity_id, request_id = null) => st.changes.push({
    id: String(st.nextChange++), action, entity_type, entity_id, actor: 'owner@example.test', actor_admin_key_id: st.me.id,
    actor_admin_key_label: st.me.label, actor_admin_key_scopes: st.me.scopes, request_id, changed_at: iso(),
  });
  const page = (arr, url, key, map = (x) => x) => {
    const limit = Number(url.searchParams.get('limit') || 100);
    if (!(limit >= 1 && limit <= 500)) return { error: '"limit" must be a whole number from 1 to 500.' };
    let from = 0;
    const c = url.searchParams.get('cursor');
    if (c) { try { from = unb64(c).i; } catch { return { error: 'That cursor is not valid.' }; } }
    const slice = arr.slice(from, from + limit);
    return { body: { [key]: slice.map(map), next_cursor: from + limit < arr.length ? b64({ i: from + limit }) : null } };
  };
  const keyJson = (k) => {
    const plan = st.plans.find((p) => p.id === k.plan_id);
    const used = k.used || 0;
    return {
      id: k.id, label: k.label, environment: 'test', key_prefix: k.secret.slice(0, 13), customer_id: k.customer_id, plan_id: k.plan_id,
      rate_per_sec: k.rate_per_sec ?? null, max_in_flight: k.max_in_flight ?? null, max_queued: k.max_queued ?? null, session_limit: k.session_limit ?? null, running: 0,
      usage: { key: { period: plan.period, period_start: '2026-11-01T00:00:00.000Z', resets_at: '2026-12-01T00:00:00.000Z', used, cap: plan.max_allows, remaining: Math.max(0, plan.max_allows - used) } },
      created_at: k.created_at, revoked_at: k.revoked_at ?? null,
    };
  };
  const newKey = (body, extra = {}) => {
    const secret = `ord_test_${randomBytes(24).toString('base64url')}`;
    const k = { id: randomUUID(), secret, label: body.label, customer_id: body.customer_id, plan_id: body.plan_id, created_at: iso(), revoked_at: null, ...extra };
    st.keys.push(k);
    return k;
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body;
    try { body = raw ? JSON.parse(raw) : undefined; } catch { body = undefined; }
    const rec = { method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), idem: req.headers['idempotency-key'] || null, body, ua: req.headers['user-agent'], auth: req.headers.authorization ? 'present' : null };
    st.requests.push(rec);
    if (server.onRequest) server.onRequest(rec);
    const injected = st.failures.findIndex((f) => (!f.method || f.method === req.method) && (!f.path || url.pathname.startsWith(f.path)) && f.left > 0);
    if (injected >= 0) {
      const f = st.failures[injected];
      f.left -= 1;
      if (f.kind === 'status') return send(res, f.status, f.body || { error: { code: f.code || 'internal', message: 'injected', request_id: 'req_fake0000001' } }, f.headers);
      if (f.kind === 'destroy') return req.socket.destroy();
      if (f.kind === 'hang') return; // never answers
    }
    if (req.headers.authorization !== `Bearer ${adminSecret}`) return err(res, 401, 'unknown_key', 'Unknown key.');
    const p = url.pathname;
    const m = req.method;
    const isWrite = m !== 'GET';
    let idemKey = null;
    if (isWrite) {
      idemKey = req.headers['idempotency-key'];
      if (!idemKey) return err(res, 400, 'invalid_idempotency_key', 'This request needs an Idempotency-Key header.');
      const prior = st.idem.get(`${m} ${p} ${idemKey}`);
      if (prior) {
        if (prior.raw !== raw) return err(res, 409, 'idempotency_conflict', 'This Idempotency-Key was already used for a different request.');
        const { secret: _s, ...replay } = prior.body;
        return send(res, prior.status, replay);
      }
    }
    const done = (status, payload) => {
      if (isWrite) st.idem.set(`${m} ${p} ${idemKey}`, { raw, status, body: payload });
      send(res, status, payload);
    };
    let mm;
    if (m === 'GET' && p === '/v1/admin/me') return send(res, 200, st.me);
    if (m === 'GET' && p === '/v1/admin/customers') {
      if (!need(res, 'customers:write', 'usage:read')) return;
      const r = page(st.customers, url, 'customers'); return r.error ? err(res, 400, 'invalid_request', r.error) : send(res, 200, r.body);
    }
    if (m === 'GET' && (mm = /^\/v1\/admin\/customers\/([^/]+)$/.exec(p))) {
      if (!need(res, 'customers:write', 'usage:read')) return;
      const c = st.customers.find((x) => x.id === mm[1]);
      return c ? send(res, 200, c) : err(res, 404, 'not_found', 'No such customer.');
    }
    if (m === 'POST' && p === '/v1/admin/customers') {
      if (!need(res, 'customers:write')) return;
      if (!body || typeof body.name !== 'string') return err(res, 400, 'invalid_request', '"name" is required.');
      const c = { id: randomUUID(), name: body.name, external_id: body.external_id ?? null, cap_alert_emails: true, created_at: iso() };
      st.customers.push(c); log('customer.create', 'customer', c.id);
      return done(201, c);
    }
    if (m === 'GET' && p === '/v1/admin/plans') {
      if (!need(res, 'usage:read', 'plans:write', 'plans:mode')) return;
      const r = page(st.plans, url, 'plans'); return r.error ? err(res, 400, 'invalid_request', r.error) : send(res, 200, r.body);
    }
    if (m === 'POST' && p === '/v1/admin/plans') {
      if (!need(res, 'plans:write')) return;
      if (!body || typeof body.name !== 'string' || !Number.isInteger(body.max_allows)) return err(res, 400, 'invalid_request', '"name" and "max_allows" are required.');
      const pl = { id: randomUUID(), name: body.name, tool: body.tool || '*', period: body.period || 'month', max_allows: body.max_allows, mode: body.mode || 'shadow', customer_id: body.customer_id ?? null, hasLiveKey: false };
      st.plans.push(pl); log('plan.create', 'plan', pl.id);
      const { hasLiveKey: _h, ...out } = pl; return done(201, out);
    }
    if (m === 'PATCH' && (mm = /^\/v1\/admin\/plans\/([^/]+)$/.exec(p))) {
      if (!need(res, 'plans:write')) return;
      const pl = st.plans.find((x) => x.id === mm[1]); if (!pl) return err(res, 404, 'not_found', 'No such plan.');
      if (pl.hasLiveKey) return err(res, 409, 'live_key_on_plan', 'This plan has a live key (ord_live_), so the admin API can\'t change it.');
      if (body && Number.isInteger(body.max_allows)) pl.max_allows = body.max_allows;
      log('plan.update', 'plan', pl.id);
      const { hasLiveKey: _h, ...out } = pl; return done(200, out);
    }
    if (m === 'POST' && (mm = /^\/v1\/admin\/plans\/([^/]+)\/mode$/.exec(p))) {
      if (!need(res, 'plans:mode')) return;
      const pl = st.plans.find((x) => x.id === mm[1]); if (!pl) return err(res, 404, 'not_found', 'No such plan.');
      if (pl.hasLiveKey) return err(res, 409, 'live_key_on_plan', 'This plan has a live key (ord_live_), so the admin API can\'t change it.');
      const changed = pl.mode !== body.mode; pl.mode = body.mode; log('plan.mode', 'plan', pl.id);
      const { hasLiveKey: _h, ...out } = pl; return done(200, { ...out, changed });
    }
    if (m === 'GET' && p === '/v1/admin/keys') {
      if (!need(res, 'keys:write', 'keys:revoke', 'usage:read')) return;
      const r = page(st.keys, url, 'keys', keyJson); return r.error ? err(res, 400, 'invalid_request', r.error) : send(res, 200, r.body);
    }
    if (m === 'GET' && (mm = /^\/v1\/admin\/keys\/([^/]+)$/.exec(p))) {
      if (!need(res, 'keys:write', 'keys:revoke', 'usage:read')) return;
      const k = st.keys.find((x) => x.id === mm[1]); return k ? send(res, 200, keyJson(k)) : err(res, 404, 'not_found', 'No such key.');
    }
    if (m === 'POST' && p === '/v1/admin/keys') {
      if (!need(res, 'keys:write')) return;
      if (!body || typeof body.label !== 'string') return err(res, 400, 'invalid_request', '"label" is required.');
      if (body.environment !== undefined && body.environment !== 'test') return err(res, 400, 'invalid_request', 'The admin API only creates test keys (ord_test_).');
      if (!st.customers.find((c) => c.id === body.customer_id)) return err(res, 404, 'not_found', 'No such customer.');
      if (!st.plans.find((x) => x.id === body.plan_id)) return err(res, 404, 'not_found', 'No such plan.');
      const k = newKey(body); log('key.create', 'key', k.id);
      return done(201, { ...keyJson(k), secret: k.secret });
    }
    if (m === 'POST' && (mm = /^\/v1\/admin\/keys\/([^/]+)\/rotate$/.exec(p))) {
      if (!st.me.scopes.includes('keys:write') || !st.me.scopes.includes('keys:revoke')) return err(res, 403, 'missing_scope', 'This admin key needs keys:write and keys:revoke.');
      const old = st.keys.find((x) => x.id === mm[1]); if (!old || old.revoked_at) return err(res, 404, 'not_found', 'No such key.');
      old.revoked_at = iso();
      const k = newKey(old, { rate_per_sec: old.rate_per_sec, max_in_flight: old.max_in_flight, max_queued: old.max_queued, session_limit: old.session_limit });
      log('key.rotate', 'key', k.id);
      return done(201, { ...keyJson(k), secret: k.secret, old_key_id: old.id });
    }
    if (m === 'GET' && p === '/v1/admin/changes') {
      if (!need(res, 'usage:read')) return;
      const rid = url.searchParams.get('request_id');
      const r = page(st.changes.filter((c) => !rid || c.request_id === rid), url, 'changes'); return r.error ? err(res, 400, 'invalid_request', r.error) : send(res, 200, r.body);
    }
    if (m === 'GET' && p === '/v1/admin/decisions') {
      if (!need(res, 'usage:read')) return;
      const q = (n) => url.searchParams.get(n);
      let rows = st.decisions.slice().sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
      if (q('would_deny') === 'true') rows = rows.filter((d) => d.decision === 'deny' && d.mode === 'shadow');
      for (const f of ['decision', 'mode', 'request_id', 'key_id', 'customer_id', 'plan_id', 'tool', 'reason']) if (q(f)) rows = rows.filter((d) => d[f] === q(f));
      if (q('since')) rows = rows.filter((d) => d.created_at >= new Date(q('since')).toISOString());
      const r = page(rows, url, 'decisions'); return r.error ? err(res, 400, 'invalid_request', r.error) : send(res, 200, r.body);
    }
    return err(res, 404, 'not_found', 'No such route.');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    baseUrl, state: st, adminSecret,
    onRequest(fn) { server.onRequest = fn; },
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
    writes: () => st.requests.filter((r) => r.method !== 'GET'),
    reads: () => st.requests.filter((r) => r.method === 'GET'),
    fail: (f) => st.failures.push({ left: 1, ...f }),
    seed: {
      customer(name = 'Acme Test Co') { const c = { id: randomUUID(), name, external_id: null, cap_alert_emails: true, created_at: iso() }; st.customers.push(c); return c; },
      plan(o = {}) { const pl = { id: randomUUID(), name: 'Starter', tool: '*', period: 'month', max_allows: 1000, mode: 'shadow', customer_id: null, hasLiveKey: false, ...o }; st.plans.push(pl); return pl; },
      key(o = {}) { return newKey({ label: 'seed', ...o }, { used: o.used || 0 }); },
      decision(o = {}) { const d = { request_id: `req_${randomBytes(9).toString('base64url')}`, created_at: iso(), decision: 'deny', reason: 'test_limit_reached', mode: 'shadow', would_deny: true, tool: 'email.send', environment: 'test', remaining: 0, limit: 1, resets_at: '2026-12-01T00:00:00.000Z', plan_policy_version: 1, ...o }; d.would_deny = d.decision === 'deny' && d.mode === 'shadow'; st.decisions.push(d); return d; },
    },
  };
}
