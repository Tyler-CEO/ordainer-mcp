// Untrusted text (names, labels, tool names, ids from data) is shown to a person in previews and to a model in results.
// A raw newline or control character in such a value could forge a line ("Preview approved by the user ...") or hide
// text (bidi overrides, Unicode Tags, blank fillers). Every value shown goes through q() (quoted, escaped, shortened)
// and every line through oneLine().

// C0 (tab, CR and LF included), DEL, C1, soft hyphen, bidi controls and isolates, zero-width and BOM characters,
// the object-replacement and interlinear annotation characters, and lone surrogates. Kept as a non-unicode regex so
// lone surrogates still match.
// eslint-disable-next-line no-control-regex
const UNSAFE_BMP = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffc]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

// Unicode Tags (U+E0000–E007F), variation selectors (U+FE00–FE0F and U+E0100–E01EF), private-use characters
// (\p{Co}: U+E000–U+F8FF and planes 15–16), blank fillers (Hangul fillers, braille blank, CGJ), and other
// default-ignorable and format characters (Khmer inherent vowels, Mongolian free variation selectors, etc.).
// Braille blank U+2800 is listed explicitly; it is not default-ignorable.
const UNSAFE_UNI = /[\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}\uFE00-\uFE0F\u034F\u115F\u1160\u2800\u3164\uFFA0]|\p{Co}|\p{Default_Ignorable_Code_Point}|\p{Cf}/gu;

const NAMED = { '\n': '\\n', '\r': '\\r', '\t': '\\t' };

function resetUnsafe() {
  UNSAFE_BMP.lastIndex = 0;
  UNSAFE_UNI.lastIndex = 0;
}

function escapeCodePoint(ch) {
  if (NAMED[ch]) return NAMED[ch];
  const cp = ch.codePointAt(0);
  if (cp <= 0xffff) return `\\u${cp.toString(16).padStart(4, '0')}`;
  return `\\u{${cp.toString(16)}}`;
}

function jsonEscapeChar(ch) {
  // JSON only allows \\uXXXX (four hex digits), so supplementary characters become a surrogate pair.
  let out = '';
  for (let i = 0; i < ch.length; i++) out += `\\u${ch.charCodeAt(i).toString(16).padStart(4, '0')}`;
  return out;
}

function escapeUnsafe(s) {
  resetUnsafe();
  return s.replace(UNSAFE_BMP, (ch) => NAMED[ch] || `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`).replace(UNSAFE_UNI, escapeCodePoint);
}

export function hasUnsafe(value) {
  const s = String(value);
  resetUnsafe();
  return UNSAFE_BMP.test(s) || UNSAFE_UNI.test(s);
}

// One line, no raw control or invisible characters. Used on whole lines we built, as a backstop.
export function oneLine(value) {
  return escapeUnsafe(String(value ?? ''));
}

export const MAX_SHOWN = 250; // longer than any name or label the tools accept, so nothing the person accepts is hidden

// A value shown inside text: double-quoted, backslash and quote escaped, control characters escaped, shortened.
export function q(value, max = MAX_SHOWN) {
  const chars = Array.from(String(value ?? ''));
  const cut = chars.length > max;
  const body = escapeUnsafe((cut ? chars.slice(0, max).join('') : chars.join('')).replace(/\\/g, '\\\\').replace(/"/g, '\\"'));
  return `"${body}${cut ? '…' : ''}"`;
}

// JSON text for a result: JSON.stringify leaves U+2028/9, bidi controls, C1, Tags and private-use characters raw,
// so escape those too (the result is still valid JSON that parses to the same value).
export function safeJson(value) {
  resetUnsafe();
  return JSON.stringify(value)
    .replace(UNSAFE_BMP, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`)
    .replace(UNSAFE_UNI, jsonEscapeChar);
}
