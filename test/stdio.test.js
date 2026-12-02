// End to end over a real stdio subprocess (bin/ordainer-mcp.js) using the official SDK client, in both protocol eras.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { startFakeApi } from './helpers/fake-api.js';
import { tmpDir } from './helpers/harness.js';

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/ordainer-mcp.js');

for (const era of ['legacy', 'modern']) {
  test(`[${era}] stdio subprocess: lists 12 tools, reads, and a confirmed write with the key going to a 0600 file`, async () => {
    const api = await startFakeApi();
    const cwd = tmpDir();
    const shown = [];
    const transport = new StdioClientTransport({
      command: process.execPath, args: [BIN], cwd,
      env: { PATH: process.env.PATH, ORDAINER_BASE_URL: api.baseUrl, ORDAINER_ADMIN_KEY: api.adminSecret },
      stderr: 'pipe',
    });
    let stderr = '';
    transport.stderr?.on('data', (d) => { stderr += d; });
    const client = new Client({ name: 'stdio-host', version: '1.0.0' }, { capabilities: { elicitation: { form: {} } }, ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}) });
    client.setRequestHandler('elicitation/create', async (req) => { shown.push(req.params.message); return { action: 'accept', content: { confirm: true } }; });
    try {
      await client.connect(transport);
      assert.equal(client.getProtocolEra(), era);
      const tools = (await client.listTools()).tools;
      assert.equal(tools.length, 12);
      const c = await client.callTool({ name: 'create_customer', arguments: { name: 'Stdio Co' } });
      assert.equal(c.isError, undefined, JSON.stringify(c).slice(0, 300));
      assert.equal(shown.length, 1);
      const cid = api.state.customers[0].id;
      const p = await client.callTool({ name: 'create_plan', arguments: { name: 'P', max_allows: 3, customer_id: cid } });
      assert.equal(p.isError, undefined, JSON.stringify(p).slice(0, 300));
      const k = await client.callTool({ name: 'create_key', arguments: { label: 'svc', customer_id: cid, plan_id: api.state.plans[0].id } });
      assert.equal(k.isError, undefined, JSON.stringify(k).slice(0, 300));
      const secret = api.state.keys[0].secret;
      assert.ok(!JSON.stringify(k).includes(secret));
      assert.ok(!shown.join('\n').includes(secret));
      assert.ok(!stderr.includes(secret) && !stderr.includes(api.adminSecret), 'no secret on stderr');
      const envPath = path.join(cwd, '.env');
      assert.equal(fs.readFileSync(envPath, 'utf8'), `ORDAINER_KEY=${secret}\n`);
      assert.equal(fs.statSync(envPath).mode & 0o777, 0o600);
      const list = await client.callTool({ name: 'list_keys', arguments: {} });
      assert.ok(!JSON.stringify(list).includes(secret));
      assert.equal(list.structuredContent.keys.length, 1);
    } finally { await client.close(); await api.close(); }
  });
}

test('stdio: nothing but JSON-RPC on stdout, and a missing admin key still starts (tools answer auth_failed)', async () => {
  const transport = new StdioClientTransport({ command: process.execPath, args: [BIN], cwd: tmpDir(), env: { PATH: process.env.PATH }, stderr: 'pipe' });
  let stderr = '';
  transport.stderr?.on('data', (d) => { stderr += d; });
  const client = new Client({ name: 'h', version: '1' }, { capabilities: {} });
  try {
    await client.connect(transport);
    const r = await client.callTool({ name: 'list_customers', arguments: {} });
    assert.match(r.content[0].text, /^auth_failed:/); assert.equal(r.structuredContent, undefined);
    assert.match(stderr, /ORDAINER_ADMIN_KEY/);
    assert.doesNotMatch(stderr, /is blank/);
  } finally { await client.close(); }
});

test('stdio: an invalid ORDAINER_BASE_URL fails closed over a real subprocess (config_invalid, no request, text-only error, stderr says why)', async () => {
  const api = await startFakeApi();
  const transport = new StdioClientTransport({
    command: process.execPath, args: [BIN], cwd: tmpDir(),
    env: { PATH: process.env.PATH, ORDAINER_BASE_URL: 'htp:/typo', ORDAINER_ADMIN_KEY: api.adminSecret }, stderr: 'pipe',
  });
  let stderr = '';
  transport.stderr?.on('data', (d) => { stderr += d; });
  const client = new Client({ name: 'h', version: '1' }, { capabilities: {} });
  try {
    await client.connect(transport);
    const r = await client.callTool({ name: 'list_customers', arguments: {} });
    assert.equal(r.isError, true);
    assert.equal(r.structuredContent, undefined, 'P363-01: an error carries no structuredContent');
    assert.match(r.content[0].text, /^config_invalid: ORDAINER_BASE_URL .*No request was made/);
    assert.equal(api.state.requests.length, 0);
    assert.match(stderr, /ORDAINER_BASE_URL is not usable/);
    assert.ok(!stderr.includes(api.adminSecret));
  } finally { await client.close(); await api.close(); }
});

test('stdio: an invalid ORDAINER_CONSOLE_URL logs one plain fix-it line at start, never echoes the value, and sends nothing', async () => {
  const api = await startFakeApi();
  const transport = new StdioClientTransport({
    command: process.execPath, args: [BIN], cwd: tmpDir(),
    env: { PATH: process.env.PATH, ORDAINER_BASE_URL: api.url, ORDAINER_CONSOLE_URL: 'ftp://secret-host-zz9', ORDAINER_ADMIN_KEY: api.adminSecret }, stderr: 'pipe',
  });
  let stderr = '';
  transport.stderr?.on('data', (d) => { stderr += d; });
  const client = new Client({ name: 'h', version: '1' }, { capabilities: {} });
  try {
    await client.connect(transport);
    const r = await client.callTool({ name: 'list_customers', arguments: {} });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /^config_invalid: ORDAINER_CONSOLE_URL is set, but it isn't a valid console address/);
    assert.equal(api.state.requests.length, 0);
    assert.match(stderr, /ORDAINER_CONSOLE_URL is set, but it isn't a valid console address: it must start with https:\/\//);
    assert.match(stderr, /unset it to use the default console link, then restart the MCP server/);
    assert.ok(!stderr.includes('secret-host-zz9'), 'the value is not echoed');
    assert.equal((stderr.match(/ORDAINER_CONSOLE_URL/g) || []).length, 1, 'P371-02: one startup line for the console problem, not two');
    assert.ok(!stderr.includes(api.adminSecret));
  } finally { await client.close(); await api.close(); }
});

test('stdio: a blank ORDAINER_BASE_URL uses the default and writes one info line (no tool call, nothing is sent)', async () => {
  const transport = new StdioClientTransport({
    command: process.execPath, args: [BIN], cwd: tmpDir(),
    env: { PATH: process.env.PATH, ORDAINER_BASE_URL: '  \t  ', ORDAINER_ADMIN_KEY: `ord_admin_${'a'.repeat(43)}` },
    stderr: 'pipe',
  });
  let stderr = '';
  transport.stderr?.on('data', (d) => { stderr += d; });
  const client = new Client({ name: 'h', version: '1' }, { capabilities: {} });
  try {
    await client.connect(transport);
    assert.match(stderr, /\[ordainer-mcp\] info: ORDAINER_BASE_URL is blank, using default \(https:\/\/api\.ordainer\.dev\)\./);
    assert.equal((stderr.match(/is blank, using default/g) || []).length, 1);
    assert.doesNotMatch(stderr, /not usable/);
  } finally { await client.close(); }
});

