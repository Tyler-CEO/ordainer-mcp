import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startFakeApi } from './helpers/fake-api.js';
import { connect, sc } from './helpers/harness.js';

const ERAS = ['legacy', 'modern'];

async function setup(era, opts = {}) {
  const api = await startFakeApi(opts.api);
  const h = await connect({ era, api, appOptions: opts.appOptions, ...opts.connect });
  return { api, h, done: async () => { await h.close(); await api.close(); } };
}
const seedPlan = (api, o = {}) => { const c = api.seed.customer('Acme Test Co'); const p = api.seed.plan({ customer_id: c.id, max_allows: 100, name: 'Starter', ...o }); return { c, p }; };

for (const era of ERAS) {
  // ---- the confirm contract ------------------------------------------------------------------------------------------
  test(`[${era}] a write is preview -> confirm -> exactly one admin call, with an Idempotency-Key from the confirm token`, async () => {
    const { api, h, done } = await setup(era);
    try {
      const r = await h.call('create_customer', { name: 'Globex', external_id: 'g-1' });
      assert.equal(r.isError, undefined);
      assert.equal(sc(r).customer.name, 'Globex');
      assert.equal(h.shown.length, 1, 'the person was asked exactly once');
      assert.match(h.shown[0], /Create a customer named "Globex"/);
      assert.match(h.shown[0], /Nothing is changed unless you accept/);
      assert.equal(api.writes().length, 1);
      const w = api.writes()[0];
      assert.equal(w.method, 'POST'); assert.equal(w.path, '/v1/admin/customers');
      assert.deepEqual(w.body, { name: 'Globex', external_id: 'g-1' });
      assert.match(w.idem, /^ordmcp-[0-9a-f]{48}$/);
      assert.equal(api.state.customers.length, 1);
      // a second, identical call is a new confirm and a new key
      await h.call('create_customer', { name: 'Globex', external_id: 'g-1' });
      const keys = api.writes().map((x) => x.idem);
      assert.equal(new Set(keys).size, 2);
    } finally { await done(); }
  });

  test(`[${era}] the wire shows the right flow (modern: input_required; legacy: a classic elicitation/create)`, async () => {
    const { h, done } = await setup(era);
    try {
      await h.call('create_customer', { name: 'Wire' });
      if (era === 'modern') {
        const ir = h.wire.filter((m) => m.result && m.result.resultType === 'input_required');
        assert.equal(ir.length, 1);
        assert.ok(ir[0].result.requestState.startsWith('v1.'));
        assert.ok(ir[0].result.inputRequests.confirm);
        const retries = h.sent.filter((s) => /"inputResponses"/.test(s.init.body || ''));
        assert.equal(retries.length, 1);
      } else {
        assert.equal(h.shown.length, 1); // arrived via the 2025 elicitation/create handler
      }
    } finally { await done(); }
  });

  test(`[${era}] dry_run returns the preview, asks nobody, changes nothing`, async () => {
    const { api, h, done } = await setup(era);
    try {
      const r = await h.call('create_customer', { name: 'Dry', dry_run: true });
      assert.equal(r.isError, undefined);
      assert.equal(sc(r).dry_run, true);
      assert.match(sc(r).preview.lines.join(' '), /Dry/);
      assert.equal(sc(r).would_call, 'POST /v1/admin/customers');
      assert.equal(h.shown.length, 0);
      assert.equal(api.writes().length, 0);
    } finally { await done(); }
  });

  test(`[${era}] a client that cannot ask the person: write tools are still listed, every write is confirm_unsupported, nothing changes, dry_run and reads work`, async () => {
    const { api, h, done } = await setup(era, { connect: { elicit: 'none' } });
    try {
      const names = (await h.client.listTools()).tools.map((t) => t.name);
      assert.equal(names.length, 12);
      assert.ok(names.includes('create_key') && names.includes('set_mode'));
      const { c, p } = seedPlan(api);
      const k = api.seed.key({ label: 'k', customer_id: c.id, plan_id: p.id });
      const calls = [
        ['create_customer', { name: 'X' }], ['create_plan', { name: 'P', max_allows: 5 }], ['set_cap', { plan_id: p.id, max_allows: 5 }],
        ['set_mode', { plan_id: p.id, mode: 'enforce' }], ['create_key', { label: 'l', customer_id: c.id, plan_id: p.id }], ['rotate_key', { key_id: k.id }],
      ];
      for (const [name, args] of calls) {
        const r = await h.call(name, args);
        assert.equal(r.isError, true, name);
        assert.equal(sc(r).code, 'confirm_unsupported', name);
        assert.match(sc(r).fix, /can't show a confirmation/);
        assert.equal(sc(r).retryable, false);
      }
      assert.equal(api.writes().length, 0);
      assert.equal(h.shown.length, 0);
      assert.equal(sc(await h.call('create_customer', { name: 'X', dry_run: true })).dry_run, true);
      assert.equal((await h.call('list_plans', {})).isError, undefined);
      assert.equal(fs.readdirSync(h.cwd).length, 0, 'no env file was written');
    } finally { await done(); }
  });

  test(`[${era}] decline, cancel and an unticked box all change nothing`, async () => {
    for (const elicit of ['decline', 'cancel', 'accept-unticked']) {
      const { api, h, done } = await setup(era, { connect: { elicit } });
      try {
        const r = await h.call('create_customer', { name: 'No' });
        assert.equal(r.isError, true, elicit);
        assert.equal(sc(r).code, 'confirm_declined', elicit);
        assert.equal(api.writes().length, 0, elicit);
        assert.equal(api.state.changes.length, 0);
      } finally { await done(); }
    }
  });

  test(`[${era}] there is no confirm (or env/org/environment) argument a model could set: unknown arguments are refused`, async () => {
    const { api, h, done } = await setup(era);
    try {
      for (const [name, extra] of [['create_customer', { confirm: true }], ['create_customer', { org_id: 'x' }], ['create_customer', { inputResponses: { confirm: { action: 'accept', content: { confirm: true } } } }], ['list_customers', { environment: 'live' }], ['create_key', { environment: 'live' }]]) {
        const base = name === 'create_key' ? { label: 'a', customer_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff', plan_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff' } : name === 'create_customer' ? { name: 'x' } : {};
        const r = await h.call(name, { ...base, ...extra });
        assert.equal(r.isError, true, JSON.stringify(extra));
      }
      assert.equal(api.writes().length, 0);
      assert.equal(h.shown.length, 0);
    } finally { await done(); }
  });

  test(`[${era}] a write that fails is never retried: 5xx, timeout and a dropped connection are write_outcome_unknown after exactly one attempt`, async () => {
    for (const failure of [{ kind: 'status', status: 503 }, { kind: 'destroy' }, { kind: 'hang' }]) {
      const { api, h, done } = await setup(era, { appOptions: { clientOptions: { writeTimeoutMs: 300 } } });
      try {
        api.fail({ method: 'POST', path: '/v1/admin/customers', ...failure });
        const r = await h.call('create_customer', { name: 'Flaky' });
        assert.equal(r.isError, true);
        assert.equal(sc(r).code, 'write_outcome_unknown', JSON.stringify(failure));
        assert.equal(sc(r).next_tool, 'list_changes');
        assert.equal(api.writes().length, 1, JSON.stringify(failure));
      } finally { await done(); }
    }
  });

  test(`[${era}] a definite API refusal is reported as itself (400, 409, 429), still one attempt`, async () => {
    const { api, h, done } = await setup(era);
    try {
      api.fail({ method: 'POST', path: '/v1/admin/customers', kind: 'status', status: 429, code: 'rate_limited', headers: { 'retry-after': '30' } });
      const r = await h.call('create_customer', { name: 'Busy' });
      assert.equal(sc(r).code, 'rate_limited');
      assert.equal(sc(r).retry_after_s, 30);
      assert.equal(api.writes().length, 1);
    } finally { await done(); }
  });

  test(`[${era}] a missing scope is refused BEFORE any preview, and the message names the scope`, async () => {
    const { api, h, done } = await setup(era, { api: { scopes: ['usage:read', 'plans:write'] } });
    try {
      const { p } = seedPlan(api);
      const r = await h.call('set_mode', { plan_id: p.id, mode: 'enforce' });
      assert.equal(r.isError, true);
      assert.equal(sc(r).code, 'missing_scope');
      assert.match(sc(r).message, /plans:mode/);
      assert.match(sc(r).fix, /plans:write is not enough/);
      assert.equal(h.shown.length, 0);
      assert.equal(api.writes().length, 0);
      const ro = await h.call('create_customer', { name: 'x' });
      assert.equal(sc(ro).code, 'missing_scope'); // a usage:read-only style key behaves as read-only
      assert.equal(sc(await h.call('rotate_key', { key_id: p.id })).code, 'missing_scope');
      assert.match(sc(await h.call('rotate_key', { key_id: p.id })).message, /keys:write and keys:revoke/);
    } finally { await done(); }
  });

  test(`[${era}] a plan with a live key is refused: live_key_on_plan becomes live_key_refused (set_cap and set_mode)`, async () => {
    const { api, h, done } = await setup(era);
    try {
      const { p } = seedPlan(api); p.hasLiveKey = true;
      const a = await h.call('set_cap', { plan_id: p.id, max_allows: 5 });
      assert.equal(sc(a).code, 'live_key_refused');
      assert.match(sc(a).fix, /live key/);
      const b = await h.call('set_mode', { plan_id: p.id, mode: 'enforce' });
      assert.equal(sc(b).code, 'live_key_refused');
      assert.equal(api.writes().length, 2); // each was one attempt that the API refused
      assert.equal(api.state.plans[0].max_allows, 100); assert.equal(api.state.plans[0].mode, 'shadow');
    } finally { await done(); }
  });

  test(`[${era}] stale_preview: if the plan changed after the preview, the accept changes nothing and shows the new preview`, async () => {
    const { api, h, done } = await setup(era, { connect: {} });
    try {
      const { p } = seedPlan(api);
      const keep = h.client; // re-register the handler so the "person" edits state while looking at the preview
      keep.setRequestHandler('elicitation/create', async (req) => { h.shown.push(req.params.message); p.max_allows = 777; return { action: 'accept', content: { confirm: true } }; });
      const r = await h.call('set_cap', { plan_id: p.id, max_allows: 5 });
      assert.equal(r.isError, true);
      assert.equal(sc(r).code, 'stale_preview');
      assert.match(sc(r).extra?.preview?.lines?.join(' ') ?? JSON.stringify(sc(r)), /777/);
      assert.equal(api.writes().length, 0);
      assert.equal(p.max_allows, 777);
    } finally { await done(); }
  });

  test(`[${era}] an expired confirmation changes nothing (confirm_expired)`, async () => {
    const { api, h, done } = await setup(era, { appOptions: { confirmOptions: { ttlSeconds: 1 } } });
    try {
      h.client.setRequestHandler('elicitation/create', async (req) => { h.shown.push(req.params.message); await new Promise((r) => setTimeout(r, 2300)); return { action: 'accept', content: { confirm: true } }; });
      const r = await h.call('create_customer', { name: 'Late' });
      assert.equal(r.isError, true);
      assert.equal(sc(r).code, 'confirm_expired');
      assert.equal(api.writes().length, 0);
    } finally { await done(); }
  });

  // ---- each write: preview text and one call -------------------------------------------------------------------------
  test(`[${era}] create_plan: preview names the customer, cap and mode; shadow default; one POST with the right body`, async () => {
    const { api, h, done } = await setup(era);
    try {
      const c = api.seed.customer('Acme Test Co');
      const r = await h.call('create_plan', { name: 'Email', customer_id: c.id, tool: 'email.send', max_allows: 1000 });
      assert.equal(r.isError, undefined);
      assert.match(h.shown[0], /customer "Acme Test Co"/);
      assert.match(h.shown[0], /1000 allowed calls per month/);
      assert.match(h.shown[0], /Mode: shadow/);
      assert.deepEqual(api.writes()[0].body, { name: 'Email', tool: 'email.send', max_allows: 1000, period: 'month', mode: 'shadow', customer_id: c.id });
      assert.equal(sc(r).plan.mode, 'shadow');
      assert.match(sc(r).next_steps[0], new RegExp(`create_key with customer_id ${c.id} and plan_id ${sc(r).plan.id}`));
      const miss = await h.call('create_plan', { name: 'x', max_allows: 1, customer_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff' });
      assert.equal(sc(miss).code, 'not_found'); assert.equal(sc(miss).next_tool, 'list_customers');
    } finally { await done(); }
  });

  test(`[${era}] set_cap: the preview says old -> new, counts keys, warns about a key already over the new cap; sends max_allows only`, async () => {
    const { api, h, done } = await setup(era);
    try {
      const { c, p } = seedPlan(api, { mode: 'enforce' });
      api.seed.key({ label: 'busy', customer_id: c.id, plan_id: p.id, used: 90 });
      api.seed.key({ label: 'quiet', customer_id: c.id, plan_id: p.id, used: 1 });
      const r = await h.call('set_cap', { plan_id: p.id, max_allows: 50 });
      assert.equal(r.isError, undefined);
      assert.match(h.shown[0], /from 100 to 50/);
      assert.match(h.shown[0], /2 test keys on this plan/);
      assert.match(h.shown[0], /Key "busy" has already used 90, more than the new cap 50: its next calls are denied/);
      assert.ok(!/quiet/.test(h.shown[0]));
      assert.deepEqual(api.writes()[0].body, { max_allows: 50 });
      assert.equal(api.writes()[0].method, 'PATCH');
      assert.equal(sc(r).previous_max_allows, 100);
      const same = await h.call('set_cap', { plan_id: p.id, max_allows: 50 });
      assert.equal(sc(same).code, 'invalid_input');
    } finally { await done(); }
  });

  test(`[${era}] set_mode: the preview includes the would-deny count; shadow->enforce is one POST; no-op is refused locally`, async () => {
    const { api, h, done } = await setup(era);
    try {
      const { c, p } = seedPlan(api);
      api.seed.key({ label: 'k', customer_id: c.id, plan_id: p.id, used: 100 });
      for (let i = 0; i < 3; i += 1) api.seed.decision({ plan_id: p.id });
      const r = await h.call('set_mode', { plan_id: p.id, mode: 'enforce' });
      assert.equal(r.isError, undefined);
      assert.match(h.shown[0], /ENFORCE/);
      assert.match(h.shown[0], /3 would-denies recorded/);
      assert.match(h.shown[0], /1 key already at or over the cap/);
      assert.deepEqual(api.writes()[0].body, { mode: 'enforce' });
      assert.equal(sc(r).plan.mode, 'enforce');
      assert.equal(sc(await h.call('set_mode', { plan_id: p.id, mode: 'enforce' })).code, 'invalid_input');
    } finally { await done(); }
  });

  test(`[${era}] a plan that is not in this organization is not_found with a pointer to list_plans`, async () => {
    const { api, h, done } = await setup(era);
    try {
      const r = await h.call('set_cap', { plan_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff', max_allows: 1 });
      assert.equal(sc(r).code, 'not_found'); assert.equal(sc(r).next_tool, 'list_plans');
      assert.equal(api.writes().length, 0);
    } finally { await done(); }
  });

  test(`[${era}] read-only switch: write tools are not registered, reads still work, a forced write call changes nothing`, async () => {
    const { api, h, done } = await setup(era, { connect: { readOnly: true } });
    try {
      const names = (await h.client.listTools()).tools.map((t) => t.name);
      assert.deepEqual(names, ['list_customers', 'list_plans', 'list_keys', 'get_key_usage', 'list_decisions', 'list_changes']);
      assert.equal((await h.call('list_customers', {}).catch((e) => ({ threw: e.message }))).isError, undefined);
      const forced = await h.call('create_customer', { name: 'sneak' }).catch((e) => ({ threw: e.message }));
      assert.ok(forced.isError === true || forced.threw, 'refused');
      assert.equal(api.writes().length, 0);
      assert.equal(h.shown.length, 0);
    } finally { await done(); }
  });
}
