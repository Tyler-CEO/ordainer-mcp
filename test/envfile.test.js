import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { tmpDir } from './helpers/harness.js';
import { planEnvTarget, writeSecret, variableFor, sanitiseLabel, checkGitignore, gitignoreWarning, sdkHintFor } from '../src/envfile.js';
import { ToolFailure } from '../src/errors.js';

const SECRET = `ord_test_${'Q'.repeat(32)}`;
const mode = (p) => fs.statSync(p).mode & 0o777;
const code = (fn) => { try { fn(); } catch (e) { return e instanceof ToolFailure ? e.code : `other:${e.message}`; } return null; };

test('variable names: ORDAINER_KEY by default, ORDAINER_KEY_<LABEL> with the welcome sanitiser', () => {
  assert.equal(variableFor(undefined), 'ORDAINER_KEY');
  assert.equal(variableFor(''), 'ORDAINER_KEY');
  assert.equal(variableFor('email-send'), 'ORDAINER_KEY_EMAIL_SEND');
  assert.equal(variableFor('  Email  send 2 '), 'ORDAINER_KEY_EMAIL_SEND_2');
  assert.equal(sanitiseLabel('--a__b--'), 'A_B');
});

test('a label that sanitises to nothing, or starts with ADMIN, is refused', () => {
  assert.equal(code(() => variableFor('!!!')), 'env_label_invalid');
  assert.equal(code(() => variableFor('   ')), 'env_label_invalid');
  assert.equal(code(() => variableFor('admin-key')), 'env_label_invalid');
  assert.equal(code(() => variableFor('ADMIN')), 'env_label_invalid');
  assert.equal(variableFor('administrator-ish'.replace('admin', 'x')), 'ORDAINER_KEY_XISTRATOR_ISH');
});

test('create writes a new .env with mode 0600 and the secret only in the file', () => {
  const cwd = tmpDir();
  const plan = planEnvTarget({ cwd, mode: 'create' });
  assert.equal(plan.varName, 'ORDAINER_KEY');
  assert.equal(plan.existed, false);
  writeSecret(plan, SECRET, { cwd, mode: 'create' });
  const p = path.join(fs.realpathSync(cwd), '.env');
  assert.equal(fs.readFileSync(p, 'utf8'), `ORDAINER_KEY=${SECRET}\n`);
  assert.equal(mode(p), 0o600);
  assert.deepEqual(fs.readdirSync(cwd), ['.env']); // no temp file left behind
});

test('create appends to an existing file that lacks the variable, keeps other lines, tightens to 0600', () => {
  const cwd = tmpDir();
  const p = path.join(cwd, '.env');
  fs.writeFileSync(p, 'FOO=bar\n# note\nBAZ="q"', { mode: 0o644 });
  const plan = planEnvTarget({ cwd, mode: 'create' });
  writeSecret(plan, SECRET, { cwd, mode: 'create' });
  assert.equal(fs.readFileSync(p, 'utf8'), `FOO=bar\n# note\nBAZ="q"\nORDAINER_KEY=${SECRET}\n`);
  assert.equal(mode(p), 0o600);
});

test('create with env_label writes ORDAINER_KEY_<LABEL> beside an existing ORDAINER_KEY', () => {
  const cwd = tmpDir();
  const p = path.join(cwd, '.env');
  fs.writeFileSync(p, 'ORDAINER_KEY=ord_test_existingexistingexistingexist1\n');
  const plan = planEnvTarget({ cwd, envLabel: 'email send', mode: 'create' });
  assert.equal(plan.varName, 'ORDAINER_KEY_EMAIL_SEND');
  writeSecret(plan, SECRET, { cwd, mode: 'create' });
  const text = fs.readFileSync(p, 'utf8');
  assert.match(text, /^ORDAINER_KEY=ord_test_existing/m);
  assert.match(text, new RegExp(`^ORDAINER_KEY_EMAIL_SEND=${SECRET}$`, 'm'));
});

test('create refuses to overwrite an existing ORDAINER_KEY (env_key_exists), including export and quoted forms', () => {
  for (const line of ['ORDAINER_KEY=abc', 'export ORDAINER_KEY="abc"', "  ORDAINER_KEY = 'abc'"]) {
    const cwd = tmpDir();
    fs.writeFileSync(path.join(cwd, '.env'), `${line}\n`);
    assert.equal(code(() => planEnvTarget({ cwd, mode: 'create' })), 'env_key_exists', line);
    assert.equal(fs.readFileSync(path.join(cwd, '.env'), 'utf8'), `${line}\n`);
  }
});

test('a commented-out ORDAINER_KEY is not an existing one', () => {
  const cwd = tmpDir();
  fs.writeFileSync(path.join(cwd, '.env'), '# ORDAINER_KEY=abc\n');
  assert.equal(code(() => planEnvTarget({ cwd, mode: 'create' })), null);
});

test('never writes into a file that holds ORDAINER_ADMIN_KEY=', () => {
  const cwd = tmpDir();
  fs.writeFileSync(path.join(cwd, '.env'), `ORDAINER_ADMIN_KEY=ord_admin_${'a'.repeat(43)}\n`);
  assert.equal(code(() => planEnvTarget({ cwd, mode: 'create' })), 'env_file_invalid');
  assert.equal(code(() => planEnvTarget({ cwd, mode: 'rotate', keyPrefix: 'ord_test_abcd' })), 'env_file_invalid');
});

test('the target must be an env-looking file inside the working folder, and never a symlink', () => {
  const cwd = tmpDir();
  const outside = tmpDir();
  assert.equal(code(() => planEnvTarget({ cwd, envFile: '../x.env', mode: 'create' })), 'env_file_invalid');
  assert.equal(code(() => planEnvTarget({ cwd, envFile: path.join(outside, '.env'), mode: 'create' })), 'env_file_invalid');
  assert.equal(code(() => planEnvTarget({ cwd, envFile: 'notes.txt', mode: 'create' })), 'env_file_invalid');
  assert.equal(code(() => planEnvTarget({ cwd, envFile: '.bashrc', mode: 'create' })), 'env_file_invalid');
  assert.equal(code(() => planEnvTarget({ cwd, envFile: '.', mode: 'create' })), 'env_file_invalid');
  assert.equal(code(() => planEnvTarget({ cwd, envFile: 'a\0.env', mode: 'create' })), 'env_file_invalid');
  fs.writeFileSync(path.join(outside, 'target.env'), 'X=1\n');
  fs.symlinkSync(path.join(outside, 'target.env'), path.join(cwd, '.env.link'));
  assert.equal(code(() => planEnvTarget({ cwd, envFile: '.env.link', mode: 'create' })), 'env_file_invalid');
  fs.mkdirSync(path.join(cwd, 'sub'));
  fs.symlinkSync(outside, path.join(cwd, 'linkdir'));
  assert.equal(code(() => planEnvTarget({ cwd, envFile: 'linkdir/.env', mode: 'create' })), 'env_file_invalid'); // a folder link that leaves the working folder
  assert.equal(code(() => planEnvTarget({ cwd, envFile: 'sub/.env.email-send', mode: 'create' })), null);
  assert.equal(code(() => planEnvTarget({ cwd, envFile: 'prod.env', mode: 'create' })), null);
  assert.equal(fs.readFileSync(path.join(outside, 'target.env'), 'utf8'), 'X=1\n');
});

test('P363-08: env file names with Tags, private-use, variation selectors or blank fillers are refused and nothing is written', () => {
  const cwd = tmpDir();
  const before = fs.readdirSync(cwd);
  const bad = ['.env\u{E0069}', '.env\u{E000}', '.env\u{F0000}', '.env\u{100000}', '.env\uFE00', '.env\u{E0100}',
    '.env\u3164', '.env\u2800', '.env\u034F', '.env\u115F', '.env\u1160', '.env\uFFA0', '.env.\u3164x',
    '.env\u17B4', '.env\u17B5', '.env\u180B', '.env\u180C', '.env\u180D', '.env\u180F'];
  for (const envFile of bad) {
    assert.equal(code(() => planEnvTarget({ cwd, envFile, mode: 'create' })), 'env_file_invalid', JSON.stringify(envFile));
    assert.equal(code(() => planEnvTarget({ cwd, envFile, mode: 'rotate', keyPrefix: 'ord_test_abcd' })), 'env_file_invalid', JSON.stringify(envFile));
  }
  assert.deepEqual(fs.readdirSync(cwd), before);
});

test('P367-01: a symlink to an unsafe name is refused; a directory symlink to a safe name still works', () => {
  const cwd = tmpDir();
  const msg = 'The env file name has a control or invisible character in it.';
  const messageOf = (fn) => { try { fn(); } catch (e) { return e instanceof ToolFailure ? e.message : `other:${e.message}`; } return null; };

  // Directory symlink whose real folder name has a variation selector (proj❤️).
  const unsafeDir = path.join(cwd, 'proj\u2764\uFE0F');
  fs.mkdirSync(unsafeDir);
  fs.symlinkSync(unsafeDir, path.join(cwd, 'lnk'));
  assert.equal(code(() => planEnvTarget({ cwd, envFile: 'lnk/.env', mode: 'create' })), 'env_file_invalid');
  assert.equal(messageOf(() => planEnvTarget({ cwd, envFile: 'lnk/.env', mode: 'create' })), msg);
  assert.equal(code(() => planEnvTarget({ cwd, envFile: 'lnk/.env', mode: 'rotate', keyPrefix: 'ord_test_abcd' })), 'env_file_invalid');
  assert.deepEqual(fs.readdirSync(unsafeDir), []);

  // File symlink whose real basename has a default-ignorable character.
  const unsafeFile = path.join(cwd, '.env.\u17B4');
  fs.writeFileSync(unsafeFile, 'FOO=1\n');
  fs.symlinkSync(unsafeFile, path.join(cwd, '.env.sl'));
  assert.equal(code(() => planEnvTarget({ cwd, envFile: '.env.sl', mode: 'create' })), 'env_file_invalid');
  assert.equal(messageOf(() => planEnvTarget({ cwd, envFile: '.env.sl', mode: 'create' })), msg);
  assert.equal(code(() => planEnvTarget({ cwd, envFile: '.env.sl', mode: 'rotate', keyPrefix: 'ord_test_abcd' })), 'env_file_invalid');
  assert.equal(fs.readFileSync(unsafeFile, 'utf8'), 'FOO=1\n');

  // Directory symlink to a safe name still plans and writes.
  fs.mkdirSync(path.join(cwd, 'safeproj'));
  fs.symlinkSync(path.join(cwd, 'safeproj'), path.join(cwd, 'safelnk'));
  const plan = planEnvTarget({ cwd, envFile: 'safelnk/.env', mode: 'create' });
  assert.equal(plan.rel, path.join('safeproj', '.env'));
  writeSecret(plan, SECRET, { cwd, mode: 'create' });
  assert.equal(fs.readFileSync(path.join(cwd, 'safeproj', '.env'), 'utf8'), `ORDAINER_KEY=${SECRET}\n`);
});

test('an unwritable folder or a missing folder refuses before anything is created (env_write_failed)', () => {
  const cwd = tmpDir();
  assert.equal(code(() => planEnvTarget({ cwd, envFile: 'nope/.env', mode: 'create' })), 'env_write_failed');
  if (process.getuid && process.getuid() !== 0) {
    fs.mkdirSync(path.join(cwd, 'ro'), { mode: 0o500 });
    assert.equal(code(() => planEnvTarget({ cwd, envFile: 'ro/.env', mode: 'create' })), 'env_write_failed');
  }
});

test('rotate replaces the line only when it holds the key being rotated (prefix match)', () => {
  const cwd = tmpDir();
  const p = path.join(cwd, '.env');
  const old = `ord_test_AbCd${'x'.repeat(28)}`;
  fs.writeFileSync(p, `A=1\nORDAINER_KEY=${old}\nB=2\n`);
  const plan = planEnvTarget({ cwd, mode: 'rotate', keyPrefix: 'ord_test_AbCd' });
  assert.equal(plan.varName, 'ORDAINER_KEY');
  assert.equal(plan.replaceLine, 1);
  writeSecret(plan, SECRET, { cwd, mode: 'rotate', keyPrefix: 'ord_test_AbCd' });
  assert.equal(fs.readFileSync(p, 'utf8'), `A=1\nORDAINER_KEY=${SECRET}\nB=2\n`);
  assert.equal(mode(p), 0o600);
});

test('rotate keeps a labelled variable name and an export prefix', () => {
  const cwd = tmpDir();
  const p = path.join(cwd, '.env');
  fs.writeFileSync(p, `ORDAINER_KEY=ord_test_other${'z'.repeat(26)}\nexport ORDAINER_KEY_EMAIL=ord_test_AbCd${'x'.repeat(28)}\n`);
  const plan = planEnvTarget({ cwd, mode: 'rotate', keyPrefix: 'ord_test_AbCd' });
  assert.equal(plan.varName, 'ORDAINER_KEY_EMAIL');
  writeSecret(plan, SECRET, { cwd, mode: 'rotate', keyPrefix: 'ord_test_AbCd' });
  const lines = fs.readFileSync(p, 'utf8').trim().split('\n');
  assert.match(lines[0], /^ORDAINER_KEY=ord_test_other/);
  assert.equal(lines[1], `export ORDAINER_KEY_EMAIL=${SECRET}`);
});

test('rotate refuses on a different key, an absent variable, or an ambiguous match (env_key_mismatch)', () => {
  const cwd = tmpDir();
  const p = path.join(cwd, '.env');
  fs.writeFileSync(p, `ORDAINER_KEY=ord_test_ZZZZ${'x'.repeat(28)}\n`);
  assert.equal(code(() => planEnvTarget({ cwd, mode: 'rotate', keyPrefix: 'ord_test_AbCd' })), 'env_key_mismatch');
  fs.writeFileSync(p, 'OTHER=1\n');
  assert.equal(code(() => planEnvTarget({ cwd, mode: 'rotate', keyPrefix: 'ord_test_AbCd' })), 'env_key_mismatch');
  fs.writeFileSync(p, `ORDAINER_KEY=ord_test_AbCd${'x'.repeat(28)}\nORDAINER_KEY_B=ord_test_AbCd${'x'.repeat(28)}\n`);
  assert.equal(code(() => planEnvTarget({ cwd, mode: 'rotate', keyPrefix: 'ord_test_AbCd' })), 'env_key_mismatch');
});

test('rotate into a NEW file writes it fresh (the way to name a new file)', () => {
  const cwd = tmpDir();
  const plan = planEnvTarget({ cwd, envFile: '.env.new', mode: 'rotate', keyPrefix: 'ord_test_AbCd' });
  assert.equal(plan.existed, false);
  writeSecret(plan, SECRET, { cwd, mode: 'rotate', keyPrefix: 'ord_test_AbCd' });
  assert.equal(fs.readFileSync(path.join(cwd, '.env.new'), 'utf8'), `ORDAINER_KEY=${SECRET}\n`);
});

test('the write re-checks the file as it is now: a variable that appeared in between is never overwritten', () => {
  const cwd = tmpDir();
  const plan = planEnvTarget({ cwd, mode: 'create' });
  fs.writeFileSync(path.join(cwd, '.env'), 'ORDAINER_KEY=somebody-elses\n');
  let failure;
  try { writeSecret(plan, SECRET, { cwd, mode: 'create' }); } catch (e) { failure = e; }
  assert.ok(failure instanceof ToolFailure);
  assert.equal(fs.readFileSync(path.join(cwd, '.env'), 'utf8'), 'ORDAINER_KEY=somebody-elses\n');
  assert.ok(!JSON.stringify([failure.message, failure.details]).includes(SECRET));
});

test('a failed write never carries the secret in its error and leaves no temp file', () => {
  const cwd = tmpDir();
  const plan = planEnvTarget({ cwd, mode: 'create' });
  fs.rmSync(cwd, { recursive: true, force: true });
  let failure;
  try { writeSecret(plan, SECRET, { cwd, mode: 'create' }); } catch (e) { failure = e; }
  assert.ok(failure instanceof ToolFailure);
  assert.equal(failure.code, 'env_write_failed');
  assert.ok(!JSON.stringify([failure.message, failure.details, String(failure.stack)]).includes(SECRET));
});

test('gitignore check: covered, not covered, and not a git folder', async () => {
  const cwd = tmpDir();
  const p = path.join(cwd, '.env');
  assert.equal((await checkGitignore(p)).covered, null); // not a repo
  assert.match(gitignoreWarning({ covered: null }), /Could not check/);
  execFileSync('git', ['init', '-q'], { cwd });
  assert.equal((await checkGitignore(p)).covered, false);
  assert.match(gitignoreWarning({ covered: false }), /isn't covered by \.gitignore/);
  fs.writeFileSync(path.join(cwd, '.gitignore'), '.env\n');
  assert.equal((await checkGitignore(p)).covered, true);
  assert.equal(gitignoreWarning({ covered: true }), null);
});

test('sdk hint only for a labelled variable', () => {
  assert.equal(sdkHintFor('ORDAINER_KEY'), null);
  const h = sdkHintFor('ORDAINER_KEY_EMAIL_SEND');
  assert.match(h.node, /process\.env\.ORDAINER_KEY_EMAIL_SEND/);
  // Matches packages/ordainer-python: `from ordainer import Client` then Client(api_key=...).
  assert.equal(h.python, 'Client(api_key=os.environ["ORDAINER_KEY_EMAIL_SEND"])');
  assert.match(h.ruby, /ENV\["ORDAINER_KEY_EMAIL_SEND"\]/);
});
