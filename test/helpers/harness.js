// Connect an in-process MCP client (the official v2 SDK client) to the server, in either protocol era.
//   era 'legacy' : 2025-11-25 (initialize handshake); a confirm arrives as a classic elicitation/create request
//   era 'modern' : 2026-07-28 (no initialize, per-request _meta); a confirm arrives as an input_required result
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client, InMemoryTransport, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/client/validators/cf-worker';
import { createApp, createServer } from '../../src/server.js';
import { startFakeApi } from './fake-api.js';

// The structured body of a result: structuredContent on success; on an error (which carries none) the JSON on the last text line.
export function sc(r) {
  if (r.structuredContent !== undefined) return r.structuredContent;
  if (!r.isError) return undefined;
  const text = r.content?.[0]?.text ?? '';
  if (/^(Input validation error|MCP error)/.test(text)) return { code: 'sdk_input_validation', message: text }; // produced by the SDK before our handler runs
  return JSON.parse(text.slice(text.lastIndexOf('\n') + 1));
}

const schemaValidator = new CfWorkerJsonSchemaValidator();

export function tmpDir(prefix = 'ordmcp-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// elicit: 'none' (client does not declare elicitation) | 'accept' | 'decline' | 'cancel' | 'accept-unticked' | async (params) => result
export async function connect({ era, api, elicit = 'accept', cwd = tmpDir(), env = {}, readOnly = false, appOptions = {} } = {}) {
  const log = [];
  const app = createApp({
    env: { ORDAINER_BASE_URL: api.baseUrl, ORDAINER_ADMIN_KEY: api.adminSecret, ...(readOnly ? { ORDAINER_MCP_READ_ONLY: 'true' } : {}), ...env },
    cwd,
    log: (level, message) => log.push(`${level}: ${message}`),
    ...appOptions,
  });
  const shown = []; // every elicitation message the "person" was shown
  const wire = []; // era 'modern': every result body the server sent
  const sent = []; // era 'modern': every request the client sent { url, init } (for replay and tamper tests)
  let replayHandler = null;
  const handlerFor = (mode) => async (request) => {
    shown.push(request.params.message);
    if (typeof mode === 'function') return mode(request.params);
    if (mode === 'decline') return { action: 'decline' };
    if (mode === 'cancel') return { action: 'cancel' };
    if (mode === 'accept-unticked') return { action: 'accept', content: { confirm: false } };
    return { action: 'accept', content: { confirm: true } };
  };
  const capabilities = elicit === 'none' ? {} : { elicitation: { form: {} } };
  let client;
  let close;
  if (era === 'legacy') {
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const server = createServer(app);
    await server.connect(st);
    client = new Client({ name: 'test-host', version: '9.9.9' }, { capabilities });
    if (elicit !== 'none') client.setRequestHandler('elicitation/create', handlerFor(elicit));
    await client.connect(ct);
    close = async () => { await client.close(); await server.close(); };
  } else {
    const handler = createMcpHandler(() => createServer(app));
    replayHandler = handler;
    const transport = new StreamableHTTPClientTransport(new URL('http://mcp.test/mcp'), {
      fetch: async (url, init) => {
        sent.push({ url: String(url), init: { ...init, headers: Object.fromEntries(new Headers(init.headers)), body: typeof init.body === 'string' ? init.body : undefined } });
        const res = await handler.fetch(new Request(url, init));
        const copy = res.clone();
        copy.text().then((t) => { for (const m of t.split('\n')) if (m.startsWith('data:')) { try { wire.push(JSON.parse(m.slice(5))); } catch { /* ignore */ } } else if (m.startsWith('{')) { try { wire.push(JSON.parse(m)); } catch { /* ignore */ } } }).catch(() => {});
        return res;
      },
    });
    client = new Client({ name: 'test-host', version: '9.9.9' }, { capabilities, versionNegotiation: { mode: { pin: '2026-07-28' } } });
    if (elicit !== 'none') client.setRequestHandler('elicitation/create', handlerFor(elicit));
    await client.connect(transport);
    close = async () => { await client.close(); await handler.close(); };
  }
  // Every result of every call in the suite is checked against the tool's outputSchema (P363-01): a success must conform,
  // an error must carry NO structuredContent and its last text line must be the JSON error body.
  let toolsByName = null;
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    toolsByName ??= new Map((await client.listTools()).tools.map((t) => [t.name, t]));
    const tool = toolsByName.get(name);
    if (tool && r) {
      if (r.isError) {
        if (r.structuredContent !== undefined) throw new Error(`${name}: an error result must not carry structuredContent`);
        const body = sc(r);
        if (!body || typeof body.code !== 'string' || typeof body.message !== 'string') throw new Error(`${name}: error text does not end in the JSON error body`);
      } else if (tool.outputSchema) {
        const v = schemaValidator.getValidator(tool.outputSchema)(JSON.parse(JSON.stringify(r.structuredContent))); // as it travels over a real transport
        if (!v.valid) throw new Error(`${name}: result does not match its outputSchema: ${v.errorMessage}`);
      }
    }
    return r;
  };
  // Send a captured request again (era 'modern'), optionally with its body rewritten. Returns the parsed JSON-RPC result.
  const replay = async (entry, mutate = (b) => b) => {
    const body = JSON.stringify(mutate(JSON.parse(entry.init.body)));
    const res = await replayHandler.fetch(new Request(entry.url, { ...entry.init, body, headers: { ...entry.init.headers, 'content-length': undefined } }));
    const text = await res.text();
    const line = text.split('\n').find((l) => l.startsWith('data:'));
    return JSON.parse(line ? line.slice(5) : text);
  };
  return { client, app, api, call, shown, wire, sent, replay, log, cwd, era: client.getProtocolEra(), close };
}

export async function withApi(fn) {
  const api = await startFakeApi();
  try { return await fn(api); } finally { await api.close(); }
}

// Everything the server sent for one call, as one string: for "never a full secret" searches.
export function everything(res) {
  return JSON.stringify(res);
}
