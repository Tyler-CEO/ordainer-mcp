// Every failure a tool reports is a tool result with isError: true and one stable shape:
//   { code, message, retryable, fix, next_tool, request_id, http_status }
// Codes are stable and documented; messages may change. Business failures are never protocol errors.

export class ToolFailure extends Error {
  constructor(code, details = {}) {
    super(details.message || code);
    this.name = 'ToolFailure';
    this.code = code;
    this.details = details;
  }

  // From the shape mapApiError returns.
  static fromMapped(m) {
    return new ToolFailure(m.code, m);
  }
}

export class ApiError extends Error {
  // kind: 'http' (the API answered), 'network' (no answer), 'timeout'
  constructor({ kind, status = null, code = null, message = '', requestId = null, retryAfter = null, body = null }) {
    super(message || code || kind);
    this.name = 'ApiError';
    this.kind = kind;
    this.status = status;
    this.apiCode = code;
    this.requestId = requestId;
    this.retryAfter = retryAfter;
    this.body = body;
  }
}

export const FIX = {
  auth_missing: 'Set ORDAINER_ADMIN_KEY; the account owner creates it in Console → Admin keys.',
  auth_bad: 'This admin key no longer works (unknown, past 90 days, or revoked). Ask the owner for a new one; nothing was changed.',
  wrong_key_type: 'That is an agent key (ord_test_). This server needs an ord_admin_ key.',
  confirm_unsupported: 'This app can\'t show a confirmation, so changes are off here. Use the console or an app that supports MCP elicitation.',
  read_only_mode: 'This server was started read-only (ORDAINER_MCP_READ_ONLY), so changes are off. Reads still work.',
};

const NEXT_LIST = {
  customer: 'list_customers',
  plan: 'list_plans',
  key: 'list_keys',
};

// Turn what the API (or the network) did into the tool error shape. `write` = this call tried to change something.
// `thing` names what a 404 was about (customer | plan | key) so the fix can point at the right list tool.
export function mapApiError(err, { write = false, thing = null } = {}) {
  if (!(err instanceof ApiError)) {
    return { code: 'internal_error', message: 'The server hit an unexpected problem. Nothing was changed by this tool call that it knows of.', retryable: false, fix: 'Try again; if it repeats, report it.', next_tool: write ? 'list_changes' : null, request_id: null, http_status: null };
  }
  const base = { request_id: err.requestId, http_status: err.status };
  if (err.kind !== 'http') {
    if (write) {
      return { ...base, code: 'write_outcome_unknown', message: 'The server did not get an answer, so the change may or may not have applied.', retryable: false, fix: 'The change may or may not have applied. Call list_changes before trying again.', next_tool: 'list_changes' };
    }
    return { ...base, code: 'api_unavailable', message: 'Ordainer did not answer in time.', retryable: true, fix: 'Try again shortly. This is not an empty result.', next_tool: null };
  }
  const s = err.status;
  const c = err.apiCode || '';
  const apiMessage = err.message && err.message !== c ? err.message : '';
  if (s === 401) {
    if (c === 'missing_key') return { ...base, code: 'auth_failed', message: 'No admin key was sent.', retryable: false, fix: FIX.auth_missing, next_tool: null };
    return { ...base, code: 'auth_failed', message: 'The admin key was refused.', retryable: false, fix: FIX.auth_bad, next_tool: null };
  }
  if (s === 403 && c === 'agent_key_forbidden') return { ...base, code: 'wrong_key_type', message: 'An agent key was used where an admin key is needed.', retryable: false, fix: FIX.wrong_key_type, next_tool: null };
  if (s === 403 && c === 'missing_scope') {
    return { ...base, code: 'missing_scope', message: apiMessage || 'This admin key lacks a scope this needs.', retryable: false, fix: 'Ask the account owner for an admin key that includes the missing scope, or keep this agent read-only. Reads still work.', next_tool: null };
  }
  if (s === 404) {
    return { ...base, code: 'not_found', message: `No ${thing || 'item'} with that id in this organization.`, retryable: false, fix: `Check the id with ${NEXT_LIST[thing] || 'the matching list tool'}.`, next_tool: NEXT_LIST[thing] || null };
  }
  if (s === 409 && c === 'live_key_on_plan') return { ...base, code: 'live_key_refused', message: 'This plan has a live key.', retryable: false, fix: 'This plan has a live key, so it can\'t be changed through the admin API during the beta. Nothing changed.', next_tool: null };
  if (s === 409 && c === 'idempotency_conflict') return { ...base, code: 'internal_idempotency', message: 'The request id clashed with an earlier, different change.', retryable: false, fix: 'Start again from a new preview. Report this with the request_id.', next_tool: null };
  if (s === 409) return { ...base, code: 'conflict', message: apiMessage || 'That conflicts with the current state.', retryable: false, fix: 'Re-read with the matching list tool, then try again.', next_tool: thing ? NEXT_LIST[thing] : null };
  if (s === 400 && c === 'invalid_idempotency_key') return { ...base, code: 'internal_idempotency', message: 'The request id was not accepted.', retryable: false, fix: 'Start again from a new preview. Report this with the request_id.', next_tool: null };
  if (s === 400 && /live/i.test(apiMessage) && /ord_live_|live key|live environment/i.test(apiMessage)) {
    return { ...base, code: 'live_key_refused', message: apiMessage, retryable: false, fix: 'This server only works with test keys during the beta. Nothing changed.', next_tool: null };
  }
  if (s === 400) return { ...base, code: 'invalid_input', message: apiMessage || 'The request was not valid.', retryable: false, fix: 'Fix the input named in the message and call the tool again.', next_tool: null };
  if (s === 429 && c === 'too_many_failed_auth') return { ...base, code: 'too_many_failed_auth', message: 'Too many failed admin sign-ins from this address.', retryable: false, fix: 'Fix the admin key first, then wait a minute.', next_tool: null };
  if (s === 429) {
    const wait = err.retryAfter != null ? err.retryAfter : null;
    return { ...base, code: 'rate_limited', message: 'Ordainer is rate-limiting this admin key.', retry_after_s: wait, retryable: true, fix: `Too many calls this minute. Wait${wait != null ? ` ${wait} seconds` : ' a little'} and try again; reads still work.`, next_tool: null };
  }
  if (s === 503 && c === 'db_timeout') return { ...base, code: 'api_unavailable', message: 'The decisions read timed out.', retryable: true, fix: 'Wait, then retry with a narrower filter or a smaller page.', next_tool: null };
  if (s >= 500) {
    if (write) return { ...base, code: 'write_outcome_unknown', message: 'Ordainer answered with a server error, so the change may or may not have applied.', retryable: false, fix: 'The change may or may not have applied. Call list_changes before trying again.', next_tool: 'list_changes' };
    return { ...base, code: 'api_unavailable', message: 'Ordainer answered with a server error.', retryable: true, fix: 'Try again shortly. This is not an empty result.', next_tool: null };
  }
  return { ...base, code: 'api_error', message: apiMessage || `Ordainer answered ${s}.`, retryable: false, fix: 'Report this with the request_id.', next_tool: null };
}
