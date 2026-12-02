// Thin, MCP-owned HTTP client for /v1/admin/*. Deliberately NOT the Node SDK's OrdainerAdmin: that client retries a
// timed-out or 503 write once, has no rotate / decisions / me methods, and depending on it would tie this package's
// publish to an SDK publish.
//
// Rules (design 4.4, 4.7):
//  - reads retry ONCE on a network error, timeout or 5xx; if they still fail they throw, they never return empty data;
//  - writes are sent exactly once with an Idempotency-Key and are NEVER retried, whatever happens;
//  - reads are throttled locally (5/s, burst 10); a write is never delayed by it;
//  - redirects are never followed (the admin key would ride along); the key is only ever sent to the configured origin.
import { ApiError } from './errors.js';

const MAX_BODY_BYTES = 2 * 1024 * 1024;

export class TokenBucket {
  constructor({ perSecond = 5, burst = 10, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
    this.perSecond = perSecond;
    this.burst = burst;
    this.tokens = burst;
    this.now = now;
    this.sleep = sleep;
    this.last = now();
  }

  async take() {
    for (;;) {
      const t = this.now();
      this.tokens = Math.min(this.burst, this.tokens + ((t - this.last) / 1000) * this.perSecond);
      this.last = t;
      if (this.tokens >= 1) {
        this.tokens -= 1;
        return;
      }
      await this.sleep(Math.ceil(((1 - this.tokens) / this.perSecond) * 1000));
    }
  }
}

export class AdminClient {
  constructor({ baseUrl, adminKey, fetchImpl = globalThis.fetch, userAgent = 'ordainer-mcp', readTimeoutMs = 5000, writeTimeoutMs = 15000, bucket = new TokenBucket() }) {
    this.baseUrl = baseUrl;
    this.adminKey = adminKey;
    this.fetch = fetchImpl;
    this.userAgent = userAgent;
    this.readTimeoutMs = readTimeoutMs;
    this.writeTimeoutMs = writeTimeoutMs;
    this.bucket = bucket;
    this.calls = []; // method + path of every admin call actually sent (no headers, no bodies): tests and debugging
  }

  setUserAgent(ua) {
    this.userAgent = ua;
  }

  async #once(method, path, { query, body, idempotencyKey, timeoutMs }) {
    if (!this.baseUrl) throw new Error('no usable base URL: refusing to make a request'); // fail closed, never a default host
    const url = new URL(this.baseUrl + path);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
      }
    }
    const headers = { Authorization: `Bearer ${this.adminKey}`, Accept: 'application/json', 'User-Agent': this.userAgent };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    this.calls.push(`${method} ${url.pathname}`);
    let res;
    try {
      res = await this.fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual', signal: controller.signal });
    } catch (e) {
      clearTimeout(timer);
      if (controller.signal.aborted) throw new ApiError({ kind: 'timeout', message: 'timeout' });
      throw new ApiError({ kind: 'network', message: 'network' });
    }
    let text;
    try {
      text = await readCapped(res, MAX_BODY_BYTES);
    } catch (e) {
      clearTimeout(timer);
      if (controller.signal.aborted) throw new ApiError({ kind: 'timeout', message: 'timeout' });
      throw new ApiError({ kind: 'network', message: 'network' });
    }
    clearTimeout(timer);
    let json = null;
    if (text) {
      try { json = JSON.parse(text); } catch { json = null; }
    }
    if (res.status >= 300 && res.status < 400) {
      throw new ApiError({ kind: 'http', status: res.status, code: 'redirect_refused', message: 'The API answered with a redirect, which this server does not follow.' });
    }
    if (res.status >= 200 && res.status < 300) {
      if (json === null || typeof json !== 'object') {
        // A 2xx that is not JSON is not an answer we can trust: report it, never pretend it was empty.
        throw new ApiError({ kind: 'http', status: 502, code: 'bad_response', message: 'The API answered with something that was not JSON.' });
      }
      return { status: res.status, json, requestId: res.headers.get('x-request-id') };
    }
    const e = json && typeof json === 'object' ? json.error : null;
    const ra = res.headers.get('retry-after');
    throw new ApiError({
      kind: 'http',
      status: res.status,
      code: e && typeof e.code === 'string' ? e.code : null,
      message: e && typeof e.message === 'string' ? e.message : '',
      requestId: (e && typeof e.request_id === 'string' && e.request_id) || res.headers.get('x-request-id') || null,
      retryAfter: ra && /^\d+$/.test(ra) ? Number(ra) : null,
      body: e,
    });
  }

  // GET. Retries once on a network error, a timeout or a 5xx (never on a 4xx).
  async get(path, query) {
    await this.bucket.take();
    try {
      return await this.#once('GET', path, { query, timeoutMs: this.readTimeoutMs });
    } catch (e) {
      const retryable = e instanceof ApiError && (e.kind !== 'http' || e.status >= 500);
      if (!retryable) throw e;
    }
    await this.bucket.take();
    return this.#once('GET', path, { query, timeoutMs: this.readTimeoutMs });
  }

  // A change. One attempt, one Idempotency-Key, no retry on anything.
  async write(method, path, body, idempotencyKey) {
    if (!idempotencyKey) throw new Error('a write needs an Idempotency-Key');
    return this.#once(method, path, { body: body === undefined ? {} : body, idempotencyKey, timeoutMs: this.writeTimeoutMs });
  }
}

async function readCapped(res, max) {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      try { await reader.cancel(); } catch { /* ignore */ }
      throw new Error('response too large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}
