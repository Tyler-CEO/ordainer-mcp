// One output filter for everything this server says: tool results, previews, elicitation text, errors, resources and
// log lines. It masks FULL secrets only:
//   agent keys  ord_test_ / ord_live_ + 32 base64url characters   (src/keys.js)
//   admin keys  ord_admin_ + 43 base64url characters              (src/admin-keys.js)
// A run that is longer than that is masked whole (a secret with text stuck to its end is still a secret), and a run that
// is shorter is not a key. Masked forms such as `ord_test_…a1b2` (note the single ellipsis character) and the 13-character
// `key_prefix` that list_keys returns (`ord_test_` + 4 characters) are not secrets and pass through untouched.
// The filter also masks the exact literals it is given (the configured admin key, a secret that was just created), whatever
// their shape, so a key that does not look like a key (a test fixture, a future format) still never leaves the process.

const AGENT_KEY = /ord_(test|live)_[A-Za-z0-9_-]{32,}/g;
const ADMIN_KEY = /ord_admin_[A-Za-z0-9_-]{43,}/g;

function maskSecret(secret) {
  const s = String(secret);
  const m = /^(ord_(?:test|live|admin)_)/.exec(s);
  const prefix = m ? m[1] : '';
  return `${prefix}…${s.slice(-4)}`;
}

// A literal shorter than 8 characters is never registered: masking "test" everywhere would wreck every message.
function makeRedactor(literals = []) {
  const known = new Set();
  const add = (value) => {
    if (typeof value === 'string' && value.length >= 8) known.add(value);
  };
  literals.forEach(add);

  function redactString(text) {
    if (typeof text !== 'string' || text.length === 0) return text;
    let out = text;
    for (const lit of known) {
      if (out.includes(lit)) out = out.split(lit).join(maskSecret(lit));
    }
    out = out.replace(ADMIN_KEY, (m) => maskSecret(m));
    out = out.replace(AGENT_KEY, (m) => maskSecret(m));
    return out;
  }

  function redactDeep(value, depth = 0) {
    if (depth > 20) return '[too deep]';
    if (typeof value === 'string') return redactString(value);
    if (Array.isArray(value)) return value.map((v) => redactDeep(v, depth + 1));
    if (value && typeof value === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(value)) out[redactString(k)] = redactDeep(v, depth + 1);
      return out;
    }
    return value;
  }

  function containsSecret(value) {
    return JSON.stringify(value ?? null) !== JSON.stringify(redactDeep(value ?? null));
  }

  return { redactString, redactDeep, containsSecret, add, maskSecret };
}

export { makeRedactor, maskSecret, AGENT_KEY, ADMIN_KEY };
