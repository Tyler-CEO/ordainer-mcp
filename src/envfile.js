// Option C (decision 12.1): a new secret goes to a local env file (mode 0600) and never to the model.
//
// Rules (design 3.3 and 4.5):
//  - variable ORDAINER_KEY by default, ORDAINER_KEY_<LABEL> with env_label (the welcome download's sanitiser);
//  - a label that sanitises to nothing, or to anything starting ADMIN, is refused;
//  - never write into a file that holds an ORDAINER_ADMIN_KEY= line;
//  - never silently overwrite: create refuses when the variable exists; rotate replaces a line only when it holds the key
//    being rotated (value starts with that key's 13-character key_prefix) and refuses otherwise;
//  - everything is checked BEFORE any admin call (planEnvTarget); a file problem normally creates nothing;
//  - if the write fails after the key was created, the secret is discarded and the caller reports env_write_failed with
//    the key id only;
//  - the target must stay inside the server's working folder, must be an env-looking file name, and is never a symlink.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { ToolFailure } from './errors.js';
import { hasUnsafe } from './text.js';

const BASE_VAR = 'ORDAINER_KEY';
const ADMIN_VAR = 'ORDAINER_ADMIN_KEY';
const MAX_ENV_BYTES = 1024 * 1024;
const LINE_RE = /^\s*(export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/;

// Same rules as the welcome download (src/show-once.js envVarName): uppercase ASCII, anything else becomes _, repeats
// collapse, leading/trailing _ stripped. Returns the cleaned suffix ('' when nothing is left).
export function sanitiseLabel(label) {
  const upper = String(label ?? '').replace(/[a-z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 32));
  return upper.replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

export function variableFor(envLabel) {
  if (envLabel === undefined || envLabel === null || envLabel === '') return BASE_VAR;
  const cleaned = sanitiseLabel(envLabel);
  if (!cleaned || cleaned.startsWith('ADMIN')) {
    throw new ToolFailure('env_label_invalid', {
      message: 'That label can\'t be used for a variable name.',
      fix: 'That label can\'t be used for a variable name (empty, or starts with ADMIN). Choose another env_label.',
    });
  }
  return `${BASE_VAR}_${cleaned}`;
}

export function sdkHintFor(varName) {
  if (varName === BASE_VAR) return null;
  return {
    node: `new Ordainer({ apiKey: process.env.${varName} })`,
    python: `Client(api_key=os.environ["${varName}"])`,
    ruby: `Ordainer::Client.new(api_key: ENV["${varName}"])`,
    note: `The SDKs read ${BASE_VAR} on their own. This key is in ${varName}, so pass it to the client explicitly.`,
  };
}

function invalid(message, fix) {
  return new ToolFailure('env_file_invalid', { message, fix: fix || 'Name an env file inside the working folder, such as .env or .env.email-send.' });
}

function parseLines(text) {
  const out = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, index) => {
    if (/^\s*#/.test(line)) return;
    const m = LINE_RE.exec(line);
    if (!m) return;
    let value = m[3];
    if ((value.startsWith('"') && value.endsWith('"') && value.length >= 2) || (value.startsWith("'") && value.endsWith("'") && value.length >= 2)) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, '');
    out.push({ index, exportPrefix: m[1] || '', name: m[2], value });
  });
  return { lines, vars: out };
}

// Resolve and validate the target path. Never reads the file's secrets into any output.
function resolveTarget(cwd, envFile) {
  const rel = envFile === undefined || envFile === null || envFile === '' ? '.env' : String(envFile);
  if (hasUnsafe(rel)) throw invalid('The env file name has a control or invisible character in it.');
  if (rel.includes('\0') || path.isAbsolute(rel)) throw invalid('The env file must be a path inside the working folder.');
  const root = fs.realpathSync(cwd);
  const abs = path.resolve(root, rel);
  const within = path.relative(root, abs);
  if (within.startsWith('..') || path.isAbsolute(within) || within === '') throw invalid('The env file must be inside the working folder.');
  const base = path.basename(abs);
  if (!(/^\.env(\..+)?$/.test(base) || /\.env$/.test(base))) throw invalid('The env file name must be .env, .env.<name>, or end in .env.');
  let dirReal;
  try {
    dirReal = fs.realpathSync(path.dirname(abs));
  } catch {
    throw new ToolFailure('env_write_failed', { message: 'The folder for that env file does not exist, so nothing was created.', fix: 'Create the folder or name a file in an existing folder, then try again.' });
  }
  const dirWithin = path.relative(root, dirReal);
  if (dirWithin.startsWith('..') || path.isAbsolute(dirWithin)) throw invalid('The env file must be inside the working folder.');
  const finalPath = path.join(dirReal, base);
  const relFinal = path.relative(root, finalPath) || base;
  // P367-01: the name passed in can be a safe symlink (lnk/.env); writeSecret re-plans with the
  // realpath-derived rel, so the same unsafe-character check must run on that rel (and on the
  // resolved file basename, if the path exists) before any admin call.
  if (hasUnsafe(relFinal)) throw invalid('The env file name has a control or invisible character in it.');
  try {
    const realFile = fs.realpathSync(finalPath);
    const realRel = path.relative(root, realFile);
    if (hasUnsafe(realRel) || hasUnsafe(path.basename(realFile))) {
      throw invalid('The env file name has a control or invisible character in it.');
    }
  } catch (e) {
    if (e instanceof ToolFailure) throw e;
    // Missing or unresolvable path: later planEnvTarget checks handle those.
  }
  return { root, rel: relFinal, abs: finalPath, dir: dirReal };
}

// Pre-flight, before any admin call. mode: 'create' | 'rotate'. For rotate, keyPrefix is the key's 13-character key_prefix.
// Returns { path, rel, varName, replaceLine (index or null), existed, existingText }.
export function planEnvTarget({ cwd, envFile, envLabel, mode, keyPrefix, shapeOnly = false }) {
  const varName = variableFor(mode === 'rotate' ? undefined : envLabel);
  const t = resolveTarget(cwd, envFile);
  let st = null;
  try { st = fs.lstatSync(t.abs); } catch (e) { if (e.code !== 'ENOENT') throw new ToolFailure('env_write_failed', { message: 'Could not read that env file, so nothing was created.', fix: 'Fix the path or permissions and try again.' }); }
  if (st && st.isSymbolicLink()) throw invalid('That env file is a symbolic link; this server does not write through links.');
  if (st && !st.isFile()) throw invalid('That env path is not a regular file.');
  if (st && st.size > MAX_ENV_BYTES) throw invalid('That env file is too large.');
  try {
    fs.accessSync(t.dir, fs.constants.W_OK);
    if (st) fs.accessSync(t.abs, fs.constants.R_OK);
  } catch {
    throw new ToolFailure('env_write_failed', { message: 'That env file can\'t be written, so nothing was created.', fix: 'Fix the path or permissions, or name another file with env_file, then try again.' });
  }
  const text = st ? fs.readFileSync(t.abs, 'utf8') : '';
  const { vars } = parseLines(text);
  if (vars.some((v) => v.name === ADMIN_VAR)) {
    throw invalid(`That file holds ${ADMIN_VAR}; this server never writes an agent key into it.`, 'Name a different env file (for example .env.email-send).');
  }
  if (shapeOnly) return { path: t.abs, rel: t.rel };
  const base = { path: t.abs, rel: t.rel, varName, envLabel: mode === 'rotate' ? undefined : envLabel, existed: Boolean(st), existingText: text, replaceLine: null };
  if (mode === 'create') {
    if (vars.some((v) => v.name === varName)) {
      throw new ToolFailure('env_key_exists', {
        message: `That file already has ${varName}, so nothing was created.`,
        fix: `That file already has ${varName}, so nothing was created. Name a new file with env_file (e.g. .env.email-send), pass env_label for a second key in this file, or rotate the existing key with rotate_key.`,
        next_tool: 'rotate_key',
      });
    }
    return base;
  }
  // rotate
  if (!st) return base; // a new file: nothing to replace, nothing to overwrite
  const match = vars.filter((v) => /^ORDAINER_KEY(_[A-Z0-9_]+)?$/.test(v.name) && keyPrefix && v.value.startsWith(keyPrefix));
  if (match.length !== 1) {
    throw new ToolFailure('env_key_mismatch', {
      message: match.length === 0 ? 'That file does not hold this key, so nothing was rotated.' : 'That file holds this key more than once, so nothing was rotated.',
      fix: 'That file\'s key is a different one (or the file does not hold this key), so nothing was rotated. Name the file that holds this key, or a new file.',
    });
  }
  return { ...base, varName: match[0].name, replaceLine: match[0].index, exportPrefix: match[0].exportPrefix };
}

// Write the secret. Re-checks the plan against the file as it is NOW, then replaces the file atomically with mode 0600.
export function writeSecret(plan, secret, { cwd, mode, keyPrefix }) {
  try {
    const fresh = planEnvTarget({ cwd, envFile: plan.rel, envLabel: plan.envLabel, mode, keyPrefix });
    // a create must still be a create of the same variable; a rotate must still match the same line
    if (mode === 'create' && fresh.varName !== plan.varName) throw new Error('variable changed');
    const vars = parseLines(fresh.existingText);
    let lines;
    if (mode === 'rotate' && fresh.replaceLine !== null) {
      lines = fresh.existingText.split(/\r?\n/);
      lines[fresh.replaceLine] = `${fresh.exportPrefix || ''}${fresh.varName}=${secret}`;
    } else {
      lines = fresh.existingText === '' ? [] : fresh.existingText.replace(/\r?\n$/, '').split(/\r?\n/);
      const name = mode === 'create' ? plan.varName : fresh.varName;
      if (vars.vars.some((v) => v.name === name)) throw new Error('variable appeared');
      lines.push(`${name}=${secret}`);
    }
    const out = `${lines.join('\n').replace(/\n*$/, '')}\n`;
    const tmp = path.join(path.dirname(plan.path), `.${path.basename(plan.path)}.ordainer-mcp-${process.pid}-${Date.now()}.tmp`);
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeSync(fd, out);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, plan.path);
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      throw e;
    }
    fs.chmodSync(plan.path, 0o600);
  } catch (e) {
    if (e instanceof ToolFailure) throw e;
    throw new ToolFailure('env_write_failed', { message: 'Could not write the env file.' });
  }
}

// `git check-ignore`: covered true / false, or null when it can't be checked (not a git repo, no git).
export function checkGitignore(absPath) {
  return new Promise((resolve) => {
    execFile('git', ['check-ignore', '-q', '--', absPath], { cwd: path.dirname(absPath), timeout: 3000 }, (err) => {
      if (!err) return resolve({ covered: true, checked: true });
      if (err.code === 1) return resolve({ covered: false, checked: true });
      return resolve({ covered: null, checked: false });
    });
  });
}

export function gitignoreWarning(result) {
  if (result.covered === true) return null;
  if (result.covered === false) return 'This env file isn\'t covered by .gitignore. Add it before committing.';
  return 'Could not check whether this env file is covered by .gitignore (not a git folder, or git is not available). Make sure it is never committed.';
}
