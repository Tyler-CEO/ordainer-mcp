// Option C: create_key / rotate_key write the secret to a 0600 env file and never return it to the model.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startFakeApi } from './helpers/fake-api.js';
import { connect, tmpDir, everything, sc } from './helpers/harness.js';

const ERAS = ['legacy', 'modern'];
const mode = (p) => fs.statSync(p).mode & 0o777;

async function setup(era, opts = {}) {
  const api = await startFakeApi();
  const h = await connect({ era, api, appOptions: opts.appOptions, ...opts.connect });
  const c = api.seed.customer('Acme Test Co'); const p = api.seed.plan({ customer_id: c.id, name: 'Pilot', max_allows: 5, mode: 'enforce' });
  return { api, h, c, p, done: async () => { await h.close(); await api.close(); } };
}
const secretsOf = (api) => api.state.keys.map((k) => k.secret);
function assertNoSecret(h, api, ...extra) {
  const hay = [JSON.stringify(h.shown), JSON.stringify(h.log), JSON.stringify(h.wire), JSON.stringify(h.sent.map((s) => s.init.body)), ...extra].join('\n');
  for (const s of secretsOf(api)) assert.ok(!hay.includes(s), 'a full secret leaked');
}

for (const era of ERAS) {
  test(`[${era}] create_key: secret goes to a 0600 .env as ORDAINER_KEY, never to the model (result, preview, wire, logs)`, async () => {
    const { api, h, c, p, done } = await setup(era);
    try {
      const r = await h.call('create_key', { label: 'email-send', customer_id: c.id, plan_id: p.id });
      assert.equal(r.isError, undefined, JSON.stringify(r).slice(0, 400));
      const secret = secretsOf(api)[0];
      assert.ok(secret.startsWith('ord_test_'));
      assert.ok(!everything(r).includes(secret), 'secret in the tool result');
      assertNoSecret(h, api, everything(r));
      const envPath = path.join(fs.realpathSync(h.cwd), '.env');
      assert.equal(fs.readFileSync(envPath, 'utf8'), `ORDAINER_KEY=${secret}\n`);
      assert.equal(mode(envPath), 0o600);
      const out = sc(r);
      assert.equal(out.env_file, '.env'); assert.equal(out.env_var, 'ORDAINER_KEY');
      assert.equal(out.masked_key, `ord_test_…${secret.slice(-4)}`);
      assert.equal(out.key_id, api.state.keys[0].id);
      assert.equal(out.sdk_hint, null);
      assert.equal(out.secret, undefined);
      assert.match(out.console_url, /\/console\/keys$/);
      assert.equal(out.gitignore_covered, null);
      assert.match(out.warnings.join(' '), /Could not check/);
      assert.match(h.shown[0], /written to "\.env" as ORDAINER_KEY \(readable only by you, mode 0600\)\. It is never shown in this chat\./);
      assert.deepEqual(api.writes()[0].body, { label: 'email-send', customer_id: c.id, plan_id: p.id }); // no environment field at all
      assert.equal(api.writes().length, 1);
    } finally { await done(); }
  });

  test(`[${era}] create_key: warns when the env file is not covered by .gitignore, and is quiet when it is`, async () => {
    const { api, h, c, p, done } = await setup(era);
    try {
      execFileSync('git', ['init', '-q'], { cwd: h.cwd });
      const r = await h.call('create_key', { label: 'a', customer_id: c.id, plan_id: p.id });
      assert.equal(sc(r).gitignore_covered, false);
      assert.match(sc(r).warnings.join(' '), /isn't covered by \.gitignore\. Add it before committing\./);
      assert.match(h.shown[0], /Warning: This env file isn't covered by \.gitignore/);
      fs.writeFileSync(path.join(h.cwd, '.gitignore'), '.env*\n');
      const r2 = await h.call('create_key', { label: 'b', customer_id: c.id, plan_id: p.id, env_file: '.env.b' });
      assert.equal(sc(r2).gitignore_covered, true);
      assert.deepEqual(sc(r2).warnings, []);
    } finally { await done(); }
  });

  test(`[${era}] a second create_key into the same .env refuses with env_key_exists BEFORE any admin call; env_label and a new file both work`, async () => {
    const { api, h, c, p, done } = await setup(era);
    try {
      await h.call('create_key', { label: 'one', customer_id: c.id, plan_id: p.id });
      const before = api.state.requests.length; const askedBefore = h.shown.length;
      const again = await h.call('create_key', { label: 'two', customer_id: c.id, plan_id: p.id });
      assert.equal(again.isError, true);
      assert.equal(sc(again).code, 'env_key_exists');
      assert.match(sc(again).fix, /Name a new file with env_file/);
      assert.equal(api.state.requests.length, before, 'no API call at all, not even a read');
      assert.equal(h.shown.length, askedBefore, 'the person was not asked');
      const first = secretsOf(api)[0];
      assert.equal(fs.readFileSync(path.join(h.cwd, '.env'), 'utf8'), `ORDAINER_KEY=${first}\n`);
      const labelled = await h.call('create_key', { label: 'two', customer_id: c.id, plan_id: p.id, env_label: 'email send' });
      assert.equal(sc(labelled).env_var, 'ORDAINER_KEY_EMAIL_SEND');
      assert.match(sc(labelled).sdk_hint.node, /process\.env\.ORDAINER_KEY_EMAIL_SEND/);
      assert.equal(sc(labelled).sdk_hint.python, 'Client(api_key=os.environ["ORDAINER_KEY_EMAIL_SEND"])');
      const text = fs.readFileSync(path.join(h.cwd, '.env'), 'utf8');
      assert.match(text, new RegExp(`^ORDAINER_KEY=${first}$`, 'm'));
      assert.match(text, new RegExp(`^ORDAINER_KEY_EMAIL_SEND=${secretsOf(api)[1]}$`, 'm'));
      const fresh = await h.call('create_key', { label: 'three', customer_id: c.id, plan_id: p.id, env_file: '.env.three' });
      assert.equal(sc(fresh).env_file, '.env.three');
      assert.equal(mode(path.join(h.cwd, '.env.three')), 0o600);
      assertNoSecret(h, api, everything(again), everything(labelled), everything(fresh));
    } finally { await done(); }
  });

  test(`[${era}] a bad label, an admin-key file, or a path outside the folder refuses before any admin call`, async () => {
    const { api, h, c, p, done } = await setup(era);
    try {
      fs.writeFileSync(path.join(h.cwd, '.env.admin'), `ORDAINER_ADMIN_KEY=ord_admin_${'a'.repeat(43)}\n`);
      const cases = [
        [{ env_label: '!!!' }, 'env_label_invalid'], [{ env_label: 'admin-x' }, 'env_label_invalid'],
        [{ env_file: '.env.admin' }, 'env_file_invalid'], [{ env_file: '../escape.env' }, 'env_file_invalid'], [{ env_file: '/tmp/x.env' }, 'env_file_invalid'], [{ env_file: 'notes.txt' }, 'env_file_invalid'],
      ];
      for (const [extra, code] of cases) {
        const r = await h.call('create_key', { label: 'x', customer_id: c.id, plan_id: p.id, ...extra });
        assert.equal(sc(r).code, code, JSON.stringify(extra));
      }
      assert.equal(api.state.requests.length, 0);
      assert.equal(h.shown.length, 0);
    } finally { await done(); }
  });

  test(`[${era}] an unwritable folder refuses before any admin call and nothing is created`, async () => {
    if (process.getuid && process.getuid() === 0) return;
    const { api, h, c, p, done } = await setup(era);
    try {
      fs.mkdirSync(path.join(h.cwd, 'ro'), { mode: 0o500 });
      const r = await h.call('create_key', { label: 'x', customer_id: c.id, plan_id: p.id, env_file: 'ro/.env' });
      assert.equal(sc(r).code, 'env_write_failed');
      assert.match(sc(r).message, /nothing was created/);
      assert.equal(api.state.requests.length, 0);
      assert.equal(api.state.keys.length, 0);
    } finally { await done(); }
  });

  test(`[${era}] if the file cannot be written AFTER the key was created: env_write_failed with the key id, the secret discarded and never shown`, async () => {
    if (process.getuid && process.getuid() === 0) return;
    const { api, h, c, p, done } = await setup(era);
    try {
      // as the key is being created, make the folder unwritable (the pre-flight already passed)
      api.onRequest((rec) => { if (rec.method === 'POST' && rec.path === '/v1/admin/keys') fs.chmodSync(h.cwd, 0o500); });
      const r = await h.call('create_key', { label: 'late', customer_id: c.id, plan_id: p.id });
      fs.chmodSync(h.cwd, 0o700);
      assert.equal(r.isError, true);
      assert.equal(sc(r).code, 'env_write_failed');
      assert.equal(sc(r).extra?.key_id ?? sc(r).key_id, api.state.keys[0].id);
      assert.match(sc(r).fix, /rotate_key/);
      assert.ok(!everything(r).includes(secretsOf(api)[0]));
      assertNoSecret(h, api, everything(r));
      assert.deepEqual(fs.readdirSync(h.cwd), []);
    } finally { try { fs.chmodSync(h.cwd, 0o700); } catch { /* ignore */ } await done(); }
  });

  test(`[${era}] rotate_key: old key revoked, line replaced in place, limits carried, secret only in the file, one POST`, async () => {
    const { api, h, c, p, done } = await setup(era);
    try {
      const created = await h.call('create_key', { label: 'svc', customer_id: c.id, plan_id: p.id });
      const k = api.state.keys[0]; k.rate_per_sec = 25; k.max_in_flight = 4; k.max_queued = 8; k.session_limit = 3;
      const envPath = path.join(fs.realpathSync(h.cwd), '.env');
      fs.writeFileSync(envPath, `A=1\n${fs.readFileSync(envPath, 'utf8')}B=2\n`);
      h.api.state.requests.length = 0; h.shown.length = 0;
      const r = await h.call('rotate_key', { key_id: sc(created).key_id });
      assert.equal(r.isError, undefined, JSON.stringify(r).slice(0, 500));
      assert.equal(api.state.keys.length, 2);
      const [oldK, newK] = api.state.keys;
      assert.ok(oldK.revoked_at); assert.equal(newK.revoked_at, null);
      assert.equal(fs.readFileSync(envPath, 'utf8'), `A=1\nORDAINER_KEY=${newK.secret}\nB=2\n`);
      assert.equal(mode(envPath), 0o600);
      assert.deepEqual([newK.rate_per_sec, newK.max_in_flight, newK.max_queued, newK.session_limit], [25, 4, 8, 3]);
      assert.match(h.shown[0], /stops working IMMEDIATELY/);
      assert.match(h.shown[0], /rate 25\/s, in-flight 4, queued 8, session limit 3/);
      assert.match(h.shown[0], /replaces the line for ORDAINER_KEY in "\.env"/);
      assert.equal(api.writes().length, 1);
      assert.equal(api.writes()[0].path, `/v1/admin/keys/${oldK.id}/rotate`);
      assert.equal(sc(r).old_key_id, oldK.id); assert.equal(sc(r).key_id, newK.id);
      assert.ok(!everything(r).includes(newK.secret)); assert.ok(!everything(r).includes(oldK.secret));
      assertNoSecret(h, api, everything(r), everything(created));
    } finally { await done(); }
  });

  test(`[${era}] rotate_key refuses (env_key_mismatch) when the file holds a different key, with no admin call; a new file works`, async () => {
    const { api, h, c, p, done } = await setup(era);
    try {
      const k = api.seed.key({ label: 'old', customer_id: c.id, plan_id: p.id });
      fs.writeFileSync(path.join(h.cwd, '.env'), `ORDAINER_KEY=ord_test_somebodyElse${'x'.repeat(20)}\n`);
      const r = await h.call('rotate_key', { key_id: k.id });
      assert.equal(sc(r).code, 'env_key_mismatch');
      assert.equal(api.writes().length, 0);
      assert.ok(!k.revoked_at);
      assert.equal(fs.readFileSync(path.join(h.cwd, '.env'), 'utf8').includes('somebodyElse'), true);
      const ok = await h.call('rotate_key', { key_id: k.id, env_file: '.env.rotated' });
      assert.equal(ok.isError, undefined);
      assert.match(fs.readFileSync(path.join(h.cwd, '.env.rotated'), 'utf8'), /^ORDAINER_KEY=ord_test_/);
      assert.ok(k.revoked_at);
    } finally { await done(); }
  });

  test(`[${era}] rotate_key: a revoked or unknown key is refused with a pointer, nothing changes`, async () => {
    const { api, h, c, p, done } = await setup(era);
    try {
      const dead = api.seed.key({ label: 'dead', customer_id: c.id, plan_id: p.id }); dead.revoked_at = new Date().toISOString();
      const a = await h.call('rotate_key', { key_id: dead.id });
      assert.equal(sc(a).code, 'invalid_input'); assert.equal(sc(a).next_tool, 'create_key');
      const b = await h.call('rotate_key', { key_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff' });
      assert.equal(sc(b).code, 'not_found'); assert.equal(sc(b).next_tool, 'list_keys');
      assert.equal(api.writes().length, 0);
    } finally { await done(); }
  });

  test(`[${era}] create_key: a plan of another customer, an unknown customer or plan are refused with pointers`, async () => {
    const { api, h, c, p, done } = await setup(era);
    try {
      const other = api.seed.customer('Other');
      const a = await h.call('create_key', { label: 'x', customer_id: other.id, plan_id: p.id });
      assert.equal(sc(a).code, 'invalid_input'); assert.equal(sc(a).next_tool, 'list_plans');
      const b = await h.call('create_key', { label: 'x', customer_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff', plan_id: p.id });
      assert.equal(sc(b).code, 'not_found'); assert.equal(sc(b).next_tool, 'list_customers');
      const d = await h.call('create_key', { label: 'x', customer_id: c.id, plan_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff' });
      assert.equal(sc(d).code, 'not_found'); assert.equal(sc(d).next_tool, 'list_plans');
      assert.equal(api.writes().length, 0);
    } finally { await done(); }
  });

  test(`[${era}] create_key dry_run shows the file and variable, creates nothing, writes no file`, async () => {
    const { api, h, c, p, done } = await setup(era);
    try {
      const r = await h.call('create_key', { label: 'x', customer_id: c.id, plan_id: p.id, env_label: 'billing', dry_run: true });
      assert.match(sc(r).preview.lines.join(' '), /ORDAINER_KEY_BILLING/);
      assert.equal(api.writes().length, 0);
      assert.deepEqual(fs.readdirSync(h.cwd), []);
    } finally { await done(); }
  });

  test(`[${era}] when the person declines create_key: no key, no file`, async () => {
    const { api, h, c, p, done } = await setup(era, { connect: { elicit: 'decline' } });
    try {
      const r = await h.call('create_key', { label: 'x', customer_id: c.id, plan_id: p.id });
      assert.equal(sc(r).code, 'confirm_declined');
      assert.equal(api.state.keys.length, 0);
      assert.deepEqual(fs.readdirSync(h.cwd), []);
    } finally { await done(); }
  });
}

test('tmpDir helper is unique', () => {
  assert.notEqual(tmpDir(), tmpDir());
});
