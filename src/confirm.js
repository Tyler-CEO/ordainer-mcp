// Human confirm for writes, fail closed (design 4.3). One handler serves both protocol eras:
//   2026-07-28: the call returns input_required (one form elicitation + a signed requestState) and the client retries it
//               with inputResponses;
//   2025 era:   the SDK's legacy shim turns the same input_required return into a classic elicitation/create, then
//               re-enters the handler with the answer and the byte-exact requestState.
// The model cannot skip this: inputResponses and requestState are protocol fields the client sets after it showed the
// form, not tool arguments, and requestState is HMAC-signed (key random per process: stdio is one process, so one process
// serves every round of a flow). The signed payload binds: this admin key (as a one-way principal id), the tool, a digest
// of the arguments, a hash of the preview, a single-use nonce, and a 15-minute expiry. The nonce is consumed once,
// in this process.
import { createHash, randomBytes } from 'node:crypto';
import { createRequestStateCodec } from '@modelcontextprotocol/server';

export const CONFIRM_TTL_SECONDS = 15 * 60;

export function digest(value) {
  return createHash('sha256').update(stable(value)).digest('hex');
}

// JSON with sorted keys, so the same facts always hash the same.
export function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).filter((k) => value[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function createConfirmState({ principal, ttlSeconds = CONFIRM_TTL_SECONDS, now = () => Date.now(), key = randomBytes(32) } = {}) {
  const codec = createRequestStateCodec({
    key,
    ttlSeconds,
    bind: (ctx) => `${ctx.mcpReq.method}\0${principal}`,
  });
  const used = new Map(); // nonce -> forget-at (ms)

  function prune() {
    const t = now();
    for (const [n, until] of used) if (until < t) used.delete(n);
  }

  return {
    ttlSeconds,
    // The SDK calls this before every handler entry that carries requestState. A failure does not become a protocol
    // error: the handler answers with a tool result the agent can act on (nothing changes either way).
    verify: async (state, ctx) => {
      try {
        return await codec.verify(state, ctx);
      } catch (e) {
        return { invalid: typeof e?.message === 'string' ? e.message : 'invalid' };
      }
    },
    mint(payload, ctx) {
      return codec.mint({ v: 1, ...payload }, ctx);
    },
    newNonce() {
      return randomBytes(18).toString('base64url');
    },
    // true the first time a nonce is seen, false after
    consume(nonce) {
      prune();
      if (used.has(nonce)) return false;
      used.set(nonce, now() + (ttlSeconds + 120) * 1000);
      return true;
    },
    principal,
  };
}

// The Idempotency-Key for the one admin call, from the confirm nonce.
export function idempotencyKeyFor(nonce) {
  return `ordmcp-${createHash('sha256').update(`ordainer-mcp:idem:${nonce}`).digest('hex').slice(0, 48)}`;
}

// Does the client declare form elicitation? (2026-07-28: per-request _meta; 2025-11-25: at initialize. The SDK backfills both.)
export function supportsFormElicitation(caps) {
  const e = caps && caps.elicitation;
  if (!e || typeof e !== 'object') return false;
  const keys = Object.keys(e);
  if (keys.length === 0) return true; // 2025-06-18 clients declare `elicitation: {}` for form mode
  return Boolean(e.form);
}

export const CONFIRM_SCHEMA = {
  type: 'object',
  properties: {
    confirm: { type: 'boolean', title: 'Apply this change', description: 'Tick to apply exactly the change described above. Leave unticked or decline to change nothing.', default: false },
  },
  required: ['confirm'],
};
