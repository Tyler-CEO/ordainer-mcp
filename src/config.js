// Server configuration, read from the environment once at start. The admin key is never a tool argument and never
// appears in any output (the redactor is given it as a literal).
import { createHash } from 'node:crypto';

export const DEFAULT_BASE_URL = 'https://api.ordainer.dev';
export const ADMIN_KEY_RE = /^ord_admin_[A-Za-z0-9_-]{43}$/;

function truthy(value) {
  return typeof value === 'string' && ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

function isLoopback(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1';
}

// The console lives at /console on the console host, not the API host. An api.* API hostname
// (api.ordainer.dev) maps to the same scheme and port on console.* so create_key can link to
// https://console.ordainer.dev/console/keys (a real page) instead of the API origin, which only
// reaches the console through a 301. Every other host, including loopback, keeps the API origin.
// The scheme and port are kept and the base URL's path is dropped. The prefix is only mapped when a real label
// follows it: a bare `api.` (or `api..x`) would give a broken host such as `console.`, so it keeps the API origin.
function defaultConsoleUrl(baseUrl) {
  const u = new URL(baseUrl || DEFAULT_BASE_URL);
  if (u.hostname.startsWith('api.')) {
    const rest = u.hostname.slice('api.'.length);
    if (rest && !rest.startsWith('.')) u.hostname = `console.${rest}`;
  }
  return `${u.origin}/console`;
}

// ORDAINER_CONSOLE_URL is held to the same rules as ORDAINER_BASE_URL (absolute https://, or http:// for loopback only;
// no user name, password, ?query or #fragment, no control character), except that a path is expected. Returns
// { url } or { problem }. The value is never echoed in the problem text.
function checkConsoleUrl(raw) {
  // eslint-disable-next-line no-control-regex
  if (/[?#\u0000-\u001f\u007f-\u009f]/.test(raw)) return { problem: 'must not contain a query string, a #fragment, or a control character' };
  if (raw.length > 2048) return { problem: 'is longer than 2,048 characters' };
  if (/[\s\p{Cf}\\]/u.test(raw)) return { problem: 'must not contain spaces, backslashes or invisible characters' };
  const trimmed = raw.replace(/\/+$/, '');
  let u;
  try { u = new URL(trimmed); } catch { return { problem: 'is not a valid URL (expected something like https://console.ordainer.dev/console)' }; }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLoopback(u.hostname))) {
    return { problem: 'must start with https:// (http:// is allowed only for localhost, 127.0.0.1 or [::1])' };
  }
  if (u.username || u.password) return { problem: 'must not contain a user name or password' };
  if (u.search || u.hash) return { problem: 'must not contain a query string or a #fragment' };
  if (!u.hostname || /^\.+$/.test(u.hostname)) return { problem: 'has no host name' };
  // P371-01: emit the parsed form (origin + path), not the raw text, so the link is always well formed.
  return { url: `${u.origin}${u.pathname}`.replace(/\/+$/, '') };
}

export function loadConfig(env = process.env, { cwd = process.cwd() } = {}) {
  const problems = [];
  // Unset (or blank) means the production default. Anything else must be a valid https:// URL, or http:// for localhost,
  // 127.0.0.1 or ::1 only, with no ?, # or control character in the raw value (a bare ? or # leaves search/hash empty
  // but still swallows the API path). A bad value FAILS CLOSED: baseUrl is empty, every tool answers config_invalid,
  // and no request is made. It never falls back to production (the admin key would go to a host the person did not mean).
  const baseUrlProvided = typeof env.ORDAINER_BASE_URL === 'string';
  const rawEnvBase = baseUrlProvided ? env.ORDAINER_BASE_URL.trim() : '';
  const baseUrlBlank = baseUrlProvided && !rawEnvBase;
  let baseUrl = DEFAULT_BASE_URL;
  let baseUrlProblem = null;
  // eslint-disable-next-line no-control-regex
  const RAW_BASE_FORBIDDEN = /[?#\u0000-\u001f\u007f-\u009f]/;
  if (rawEnvBase) {
    if (RAW_BASE_FORBIDDEN.test(rawEnvBase)) {
      baseUrlProblem = 'must not contain a query string, a #fragment, or a control character';
    } else {
      const rawBase = rawEnvBase.replace(/\/+$/, '');
      try {
        const u = new URL(rawBase);
        if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLoopback(u.hostname))) {
          baseUrlProblem = 'must start with https:// (http:// is allowed only for localhost, 127.0.0.1 or [::1])';
        } else if (u.username || u.password) {
          baseUrlProblem = 'must not contain a user name or password';
        } else if (u.search || u.hash) {
          baseUrlProblem = 'must not contain a query string or a #fragment';
        } else if (!u.hostname) {
          baseUrlProblem = 'has no host name';
        } else {
          baseUrl = rawBase;
        }
      } catch {
        baseUrlProblem = 'is not a valid URL (expected something like https://api.ordainer.dev)';
      }
    }
    if (baseUrlProblem) baseUrl = '';
  }
  if (baseUrlProblem) problems.push(`ORDAINER_BASE_URL ${baseUrlProblem}.`);
  const adminKey = typeof env.ORDAINER_ADMIN_KEY === 'string' ? env.ORDAINER_ADMIN_KEY.trim() : '';
  let adminKeyState = 'ok';
  if (!adminKey) adminKeyState = 'missing';
  else if (!ADMIN_KEY_RE.test(adminKey)) adminKeyState = 'malformed';
  // Unset or blank means the derived default. Any other value must pass checkConsoleUrl or it is rejected the way a bad
  // ORDAINER_BASE_URL is: a problem is logged at start, consoleUrl is empty (never a fallback) and the tools answer config_invalid.
  const rawConsole = typeof env.ORDAINER_CONSOLE_URL === 'string' ? env.ORDAINER_CONSOLE_URL.trim() : '';
  let consoleUrl = '';
  let consoleUrlProblem = null;
  if (rawConsole) {
    const r = checkConsoleUrl(rawConsole);
    if (r.problem) consoleUrlProblem = r.problem; else consoleUrl = r.url;
  } else {
    consoleUrl = defaultConsoleUrl(baseUrl);
  }
  if (consoleUrlProblem) problems.push(`ORDAINER_CONSOLE_URL ${consoleUrlProblem}.`);
  return {
    baseUrl,
    baseUrlState: baseUrlProblem ? 'invalid' : 'ok',
    baseUrlProblem,
    baseUrlBlank,
    adminKey,
    adminKeyState,
    // A stable, non-reversible id for "who is calling": it binds the confirm token to this admin key without the key.
    principal: adminKey ? createHash('sha256').update(`ordainer-mcp:principal:${adminKey}`).digest('hex').slice(0, 24) : 'no-key',
    readOnly: truthy(env.ORDAINER_MCP_READ_ONLY),
    consoleUrl,
    consoleUrlState: consoleUrlProblem ? 'invalid' : 'ok',
    consoleUrlProblem,
    cwd,
    problems,
  };
}
