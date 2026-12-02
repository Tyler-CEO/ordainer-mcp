// P363-03: an invalid ORDAINER_BASE_URL fails closed (config_invalid, zero requests); unset means the production default.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, DEFAULT_BASE_URL } from '../src/config.js';
import { startFakeApi, ADMIN_SECRET } from './helpers/fake-api.js';
import { connect, sc, everything } from './helpers/harness.js';

const KEY = ADMIN_SECRET;
const cfg = (base) => loadConfig({ ORDAINER_ADMIN_KEY: KEY, ...(base === undefined ? {} : { ORDAINER_BASE_URL: base }) });

test('unset or blank means the production default', () => {
  for (const v of [undefined, '', '   ', '\t\n']) {
    const c = cfg(v);
    assert.equal(c.baseUrl, DEFAULT_BASE_URL); assert.equal(c.baseUrlState, 'ok'); assert.deepEqual(c.problems, []);
  }
  assert.equal(cfg(undefined).baseUrlBlank, false);
  for (const v of ['', '   ', '\t\n']) assert.equal(cfg(v).baseUrlBlank, true, JSON.stringify(v));
  assert.equal(cfg('https://api.example.test').baseUrlBlank, false);
});

test('https anywhere, http only for localhost / 127.0.0.1 / ::1 (a trailing slash and a path prefix are fine)', () => {
  for (const [v, want] of [
    ['https://api.example.test', 'https://api.example.test'], ['https://api.example.test/', 'https://api.example.test'], ['https://gw.example.test/ordainer', 'https://gw.example.test/ordainer'],
    ['http://localhost:3000', 'http://localhost:3000'], ['http://127.0.0.1:8080/', 'http://127.0.0.1:8080'], ['http://[::1]:9000', 'http://[::1]:9000'],
  ]) {
    const c = cfg(v);
    assert.equal(c.baseUrlState, 'ok', v); assert.equal(c.baseUrl, want, v);
  }
});

test('every invalid value fails closed: no base URL, state invalid, a clear problem, never the default', () => {
  const bad = [
    'htp:/typo', 'localhost:3000', 'ftp://x', 'not a url', 'http://api.ordainer.dev', 'http://localhost.evil.com', 'http://127.0.0.1.evil.com', 'http://127.0.0.1@evil.com',
    'https://', 'https://user:pass@api.example.test', 'https://api.example.test?x=1', 'https://api.example.test/#frag', 'file:///etc/passwd', 'javascript:alert(1)', '//api.example.test', 'api.ordainer.dev', 'ws://localhost:3000',
    // P363-09: a bare ? or # leaves search/hash empty but must still be rejected; so must a control character (including NUL)
    'https://host.example?', 'https://host.example#', 'https://host.example/?', 'https://host.example/#', 'http://127.0.0.1:8080?',
    'https://api.example.test\0/', 'https://api.example.test\u0001', 'https://api.example.test\u007f', 'https://api.example.test\u0085',
  ];
  for (const v of bad) {
    const c = cfg(v);
    assert.equal(c.baseUrlState, 'invalid', v);
    assert.equal(c.baseUrl, '', `${v}: no fallback to ${DEFAULT_BASE_URL}`);
    assert.match(c.baseUrlProblem, /./); assert.equal(c.problems.length, 1);
    assert.ok(!c.problems[0].includes('user:pass') && !c.problems[0].includes('etc/passwd') && !c.problems[0].includes('alert(1)'), 'the value is not echoed');
  }
});

test('P363-09: a raw ?, # or control character is rejected up front as config_invalid (the value is not echoed)', () => {
  for (const v of ['https://host.example?', 'https://host.example#', 'https://host.example/?', 'https://.:9\0/', 'https://host.example\n/path']) {
    const c = cfg(v);
    assert.equal(c.baseUrlState, 'invalid', JSON.stringify(v));
    assert.equal(c.baseUrl, '');
    assert.match(c.baseUrlProblem, /query string, a #fragment, or a control character/);
    assert.ok(!JSON.stringify(c.problems).includes('host.example') && !c.problems[0].includes('\0'), 'the value is not echoed');
  }
  // whitespace padding around a valid URL is still accepted (the ? / control check runs after trim)
  const padded = cfg('  https://api.example.test/  \n');
  assert.equal(padded.baseUrlState, 'ok'); assert.equal(padded.baseUrl, 'https://api.example.test');
});

for (const era of ['legacy', 'modern']) {
  test(`[${era}] an invalid ORDAINER_BASE_URL: every tool answers config_invalid with zero requests, nobody is asked, resources say so`, async () => {
    const api = await startFakeApi();
    const fetched = [];
    const h = await connect({ era, api, env: { ORDAINER_BASE_URL: 'htp:/typo' }, appOptions: { fetchImpl: async (...a) => { fetched.push(String(a[0])); throw new Error('must not be called'); } } });
    try {
      const U = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
      const args = {
        list_customers: {}, list_plans: {}, list_keys: {}, get_key_usage: { key_id: U }, list_decisions: {}, list_changes: {},
        create_customer: { name: 'x' }, create_plan: { name: 'x', max_allows: 1 }, set_cap: { plan_id: U, max_allows: 2 }, set_mode: { plan_id: U, mode: 'enforce' },
        create_key: { label: 'x', customer_id: U, plan_id: U }, rotate_key: { key_id: U },
      };
      for (const t of (await h.client.listTools()).tools) {
        const r = await h.call(t.name, args[t.name]);
        assert.equal(r.isError, true, t.name);
        assert.equal(sc(r).code, 'config_invalid', t.name);
        assert.match(sc(r).message, /ORDAINER_BASE_URL .*No request was made/);
        assert.match(sc(r).fix, /https:\/\/api\.ordainer\.dev/);
      }
      const sum = (await h.client.readResource({ uri: 'ordainer://org/summary' })).contents[0].text;
      assert.match(sum, /ORDAINER_BASE_URL/); assert.match(sum, /No request was made/);
      assert.deepEqual(fetched, [], 'not one fetch, to any host');
      assert.equal(api.state.requests.length, 0);
      assert.equal(h.shown.length, 0);
      assert.ok(!everything(await h.call('list_customers', {})).includes('htp:/typo'));
    } finally { await h.close(); await api.close(); }
  });

  test(`[${era}] unset ORDAINER_BASE_URL uses the production default host (checked with a fetch stub, nothing is sent)`, async () => {
    const api = await startFakeApi();
    const fetched = [];
    const h = await connect({ era, api, env: { ORDAINER_BASE_URL: '' }, appOptions: { fetchImpl: async (u) => { fetched.push(String(u)); return new Response('{"customers":[],"next_cursor":null}', { status: 200, headers: { 'content-type': 'application/json' } }); } } });
    try {
      const r = await h.call('list_customers', {});
      assert.equal(r.isError, undefined, JSON.stringify(r).slice(0, 200));
      assert.ok(fetched[0].startsWith(`${DEFAULT_BASE_URL}/v1/admin/customers`), fetched[0]);
      assert.equal(api.state.requests.length, 0);
    } finally { await h.close(); await api.close(); }
  });
}

test('default consoleUrl maps an api.* API host to the console host and keeps every other host', () => {
  // Unset / blank base URL uses the production default, which is an api.* host.
  for (const v of [undefined, '', '   ']) {
    assert.equal(cfg(v).consoleUrl, 'https://console.ordainer.dev/console', JSON.stringify(v));
  }
  // An api.* host keeps the scheme and port and replaces only the api. prefix.
  assert.equal(cfg('https://api.example.test').consoleUrl, 'https://console.example.test/console');
  assert.equal(cfg('https://api.example.test:8443/ordainer').consoleUrl, 'https://console.example.test:8443/console');
  // Loopback and any other host keep the API origin and append /console.
  assert.equal(cfg('http://localhost:3000').consoleUrl, 'http://localhost:3000/console');
  assert.equal(cfg('http://127.0.0.1:8080/').consoleUrl, 'http://127.0.0.1:8080/console');
  assert.equal(cfg('http://[::1]:9000').consoleUrl, 'http://[::1]:9000/console');
  assert.equal(cfg('https://gw.example.test/ordainer').consoleUrl, 'https://gw.example.test/console');
});

test('ORDAINER_CONSOLE_URL overrides the derived default (trailing slashes are stripped)', () => {
  const over = (base, consoleUrl) => loadConfig({
    ORDAINER_ADMIN_KEY: KEY,
    ...(base === undefined ? {} : { ORDAINER_BASE_URL: base }),
    ORDAINER_CONSOLE_URL: consoleUrl,
  });
  assert.equal(over(undefined, 'https://console.example.test/console').consoleUrl, 'https://console.example.test/console');
  assert.equal(over('https://api.ordainer.dev', 'https://console.example.test/console/').consoleUrl, 'https://console.example.test/console');
  assert.equal(over('http://127.0.0.1:8080', 'http://localhost:3000/console///').consoleUrl, 'http://localhost:3000/console');
  // A blank / missing override still uses the derived default.
  assert.equal(over(undefined, '').consoleUrl, 'https://console.ordainer.dev/console');
});

test('default consoleUrl never builds a broken console host from a bare api. prefix (falls back to the API origin)', () => {
  for (const [base, want] of [
    ['https://api.', 'https://api./console'], ['https://api.:8443', 'https://api.:8443/console'], ['https://api./gw', 'https://api./console'],
    ['https://api..example.test', 'https://api..example.test/console'],
  ]) {
    const c = cfg(base);
    assert.equal(c.consoleUrl, want, base);
    assert.ok(!c.consoleUrl.includes('console.'.concat('/')) && !/^https:\/\/console\./.test(c.consoleUrl), `${base}: no broken console. host`);
  }
  // A real label after the prefix still maps; the scheme and port are kept and the path is dropped.
  assert.equal(cfg('https://api.a').consoleUrl, 'https://console.a/console');
  assert.equal(cfg('https://api.example.test:8443/ordainer').consoleUrl, 'https://console.example.test:8443/console');
});

test('ORDAINER_CONSOLE_URL: a valid override is accepted (https, or http for loopback; a path is fine; padding and trailing slashes go)', () => {
  const over = (v) => loadConfig({ ORDAINER_ADMIN_KEY: KEY, ORDAINER_CONSOLE_URL: v });
  for (const [v, want] of [
    ['https://console.example.test/console', 'https://console.example.test/console'], ['  https://console.example.test:8443/console//  ', 'https://console.example.test:8443/console'],
    ['https://console.example.test', 'https://console.example.test'], ['http://localhost:3000/console', 'http://localhost:3000/console'],
    ['http://127.0.0.1:8080/console/', 'http://127.0.0.1:8080/console'], ['http://[::1]:9000/console', 'http://[::1]:9000/console'],
  ]) {
    const c = over(v);
    assert.equal(c.consoleUrlState, 'ok', v); assert.equal(c.consoleUrl, want, v); assert.equal(c.consoleUrlProblem, null); assert.deepEqual(c.problems, []);
  }
});

test('ORDAINER_CONSOLE_URL: an accepted override is emitted in parsed form, origin plus path (P371-01)', () => {
  const over = (v) => loadConfig({ ORDAINER_ADMIN_KEY: KEY, ORDAINER_CONSOLE_URL: v });
  for (const [v, want] of [
    ['https:console.example.test/console', 'https://console.example.test/console'], ['https:/console.example.test/console', 'https://console.example.test/console'],
    ['https://@console.example.test/c', 'https://console.example.test/c'], ['https://console.example.test:443/console', 'https://console.example.test/console'],
    ['https://%63onsole.example.test/console', 'https://console.example.test/console'], ['HTTPS://Console.Example.Test/console', 'https://console.example.test/console'],
  ]) {
    const c = over(v);
    assert.equal(c.consoleUrlState, 'ok', v); assert.equal(c.consoleUrl, want, v);
  }
});

test('ORDAINER_CONSOLE_URL: spaces, backslashes, invisible characters, a dots-only host and very long values are rejected (P371-01)', () => {
  for (const v of ['https://console.example.test/con sole', 'https://console.example.test\\console', 'https://console.example.test/\u200bc', 'https://console\u202e.example.test/c',
    'https://console.example.test/c\u00a0x', 'https://.', 'https://..', `https://console.example.test/${'a'.repeat(2100)}`]) {
    const c = loadConfig({ ORDAINER_ADMIN_KEY: KEY, ORDAINER_CONSOLE_URL: v });
    assert.equal(c.consoleUrlState, 'invalid', JSON.stringify(v).slice(0, 80)); assert.equal(c.consoleUrl, '');
    assert.ok(!c.problems[0].includes('console.example.test'), 'not echoed');
  }
});

test('ORDAINER_CONSOLE_URL: a blank or whitespace-only value uses the derived default (never an empty link)', () => {
  for (const v of ['', '   ', '\t\n']) {
    const c = loadConfig({ ORDAINER_ADMIN_KEY: KEY, ORDAINER_CONSOLE_URL: v });
    assert.equal(c.consoleUrlState, 'ok', JSON.stringify(v)); assert.equal(c.consoleUrl, 'https://console.ordainer.dev/console', JSON.stringify(v)); assert.deepEqual(c.problems, []);
  }
});

test('ORDAINER_CONSOLE_URL: every invalid value is rejected with a clear problem, no fallback, and the value is not echoed', () => {
  const bad = [
    'not a url', 'console.example.test/console', '//console.example.test', 'ftp://console.example.test', 'javascript:alert(1)', 'file:///etc/passwd',
    'http://console.example.test/console', 'http://localhost.evil.com', 'http://127.0.0.1@evil.com', 'https://', 'https://u:p@evil.test/c',
    'http://evil.test/c?k=1#x', 'https://console.example.test/console?x=1', 'https://console.example.test/console#f', 'https://console.example.test?', 'https://console.example.test/#',
    'https://console.example.test\0/console', 'https://console.example.test/\u0085',
  ];
  for (const v of bad) {
    const c = loadConfig({ ORDAINER_ADMIN_KEY: KEY, ORDAINER_CONSOLE_URL: v });
    assert.equal(c.consoleUrlState, 'invalid', JSON.stringify(v));
    assert.equal(c.consoleUrl, '', `${JSON.stringify(v)}: no fallback`);
    assert.match(c.consoleUrlProblem, /./);
    assert.equal(c.problems.length, 1, JSON.stringify(v)); assert.match(c.problems[0], /^ORDAINER_CONSOLE_URL /);
    for (const frag of ['evil', 'etc/passwd', 'alert(1)', 'u:p', 'console.example.test']) assert.ok(!c.problems[0].includes(frag), `${JSON.stringify(v)}: echoed ${frag}`);
    assert.equal(c.baseUrlState, 'ok', 'the API base URL is judged on its own');
  }
});

for (const era of ['legacy', 'modern']) {
  test(`[${era}] an invalid ORDAINER_CONSOLE_URL: every tool answers config_invalid with zero requests, nobody is asked, resources say so`, async () => {
    const api = await startFakeApi();
    const fetched = [];
    const h = await connect({ era, api, env: { ORDAINER_CONSOLE_URL: 'javascript:alert(1)' }, appOptions: { fetchImpl: async (...a) => { fetched.push(String(a[0])); throw new Error('must not be called'); } } });
    try {
      const U = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
      const args = {
        list_customers: {}, list_plans: {}, list_keys: {}, get_key_usage: { key_id: U }, list_decisions: {}, list_changes: {},
        create_customer: { name: 'x' }, create_plan: { name: 'x', max_allows: 1 }, set_cap: { plan_id: U, max_allows: 2 }, set_mode: { plan_id: U, mode: 'enforce' },
        create_key: { label: 'x', customer_id: U, plan_id: U }, rotate_key: { key_id: U },
      };
      for (const t of (await h.client.listTools()).tools) {
        const r = await h.call(t.name, args[t.name]);
        assert.equal(r.isError, true, t.name);
        assert.equal(sc(r).code, 'config_invalid', t.name);
        assert.match(sc(r).message, /ORDAINER_CONSOLE_URL .*No request was made/);
        assert.match(sc(r).fix, /ORDAINER_CONSOLE_URL/);
        assert.match(sc(r).message, /isn't a valid console address/);
        assert.match(sc(r).fix, /https:\/\/console\.ordainer\.dev\/console/);
        assert.match(sc(r).fix, /unset it to use the default/);
        assert.match(sc(r).fix, /restart the MCP server/);
        assert.ok(!everything(r).includes('alert(1)'), `${t.name}: the value is not echoed`);
      }
      const sum = (await h.client.readResource({ uri: 'ordainer://org/summary' })).contents[0].text;
      assert.match(sum, /ORDAINER_CONSOLE_URL/); assert.match(sum, /No request was made/);
      assert.match(sum, /unset it to use the default/); assert.ok(!sum.includes('alert(1)'), 'summary does not echo the value');
      assert.deepEqual(fetched, [], 'not one fetch, to any host');
      assert.equal(api.state.requests.length, 0);
      assert.equal(h.shown.length, 0);
    } finally { await h.close(); await api.close(); }
  });
}
