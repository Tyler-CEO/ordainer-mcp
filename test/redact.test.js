import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { makeRedactor, maskSecret } from '../src/redact.js';

const agent = (env = 'test') => `ord_${env}_${randomBytes(24).toString('base64url')}`;
const admin = () => `ord_admin_${randomBytes(32).toString('base64url')}`;

test('masks full agent and admin secrets, keeps the last four', () => {
  const r = makeRedactor();
  const a = agent(); const l = agent('live'); const d = admin();
  const out = r.redactString(`a=${a} l=${l} d=${d}`);
  for (const s of [a, l, d]) assert.ok(!out.includes(s));
  assert.ok(out.includes(`ord_test_…${a.slice(-4)}`));
  assert.ok(out.includes(`ord_live_…${l.slice(-4)}`));
  assert.ok(out.includes(`ord_admin_…${d.slice(-4)}`));
});

test('masked forms and the 13-character key_prefix pass through', () => {
  const r = makeRedactor();
  const a = agent();
  const masked = `ord_test_…${a.slice(-4)}`;
  const prefix = a.slice(0, 13);
  assert.equal(r.redactString(masked), masked);
  assert.equal(r.redactString(`prefix ${prefix} end`), `prefix ${prefix} end`);
  assert.equal(r.redactString('ord_test_'), 'ord_test_');
});

test('a secret with text stuck to its end, or in the middle of a word, is still masked', () => {
  const r = makeRedactor();
  const a = agent();
  for (const text of [`${a}EXTRA`, `x${a}`, `"${a}"`, `KEY=${a}\n`, `${a}.${a}`, `%${a}`]) {
    const out = r.redactString(text);
    assert.ok(!out.includes(a), text);
  }
});

test('a 31-character body is not a key, a 32-character body is', () => {
  const r = makeRedactor();
  const short = `ord_test_${'A'.repeat(31)}`;
  const full = `ord_test_${'A'.repeat(32)}`;
  assert.equal(r.redactString(short), short);
  assert.notEqual(r.redactString(full), full);
  const adminShort = `ord_admin_${'B'.repeat(42)}`;
  const adminFull = `ord_admin_${'B'.repeat(43)}`;
  assert.equal(r.redactString(adminShort), adminShort);
  assert.notEqual(r.redactString(adminFull), adminFull);
});

test('literals are masked whatever their shape, and short literals are ignored', () => {
  const r = makeRedactor(['not-a-real-shape-secret-1234', 'abc']);
  assert.ok(!r.redactString('x not-a-real-shape-secret-1234 y').includes('not-a-real-shape-secret-1234'));
  assert.equal(r.redactString('abc abc'), 'abc abc');
  r.add('late-added-literal-9999');
  assert.ok(!r.redactString('late-added-literal-9999').includes('late-added'));
});

test('redactDeep walks objects, arrays and keys; containsSecret detects', () => {
  const r = makeRedactor();
  const a = agent();
  const v = { list: [{ x: `v ${a}` }], [a]: 1, n: 5, t: true, z: null };
  const out = r.redactDeep(v);
  assert.ok(!JSON.stringify(out).includes(a));
  assert.equal(out.n, 5);
  assert.ok(r.containsSecret(v));
  assert.ok(!r.containsSecret(out));
});

test('maskSecret', () => {
  assert.equal(maskSecret('ord_test_abcdefghijklmnopqrstuvwxyz012345'), 'ord_test_…2345');
});
