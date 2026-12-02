// server.json (official MCP registry) must agree with package.json and with the variables the code really reads.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const pkg = JSON.parse(read('package.json'));
const server = JSON.parse(read('server.json'));

test('server.json matches package.json (name, mcpName, version, licence stays MIT, not private)', () => {
  assert.equal(server.name, 'ai.ordainer/mcp');
  assert.equal(pkg.mcpName, server.name);
  assert.equal(server.packages.length, 1);
  const p = server.packages[0];
  assert.equal(p.registryType, 'npm'); assert.equal(p.registryBaseUrl, 'https://registry.npmjs.org');
  assert.equal(p.identifier, pkg.name); assert.equal(p.version, pkg.version); assert.equal(server.version, pkg.version);
  assert.deepEqual(p.transport, { type: 'stdio' });
  assert.ok(server.description.length <= 100);
  assert.equal(pkg.license, 'MIT'); assert.ok(!pkg.private);
});

test('server.json environment variables are exactly the ones the code reads; only the admin key is secret and required', () => {
  const vars = server.packages[0].environmentVariables;
  const src = ['src/config.js', 'src/index.js', 'src/server.js'].map(read).join('\n');
  for (const v of vars) assert.ok(src.includes(v.name), `${v.name} is read by the code`);
  assert.deepEqual(vars.map((v) => v.name), ['ORDAINER_ADMIN_KEY', 'ORDAINER_BASE_URL', 'ORDAINER_MCP_READ_ONLY', 'ORDAINER_CONSOLE_URL']);
  assert.deepEqual(vars.filter((v) => v.isSecret).map((v) => v.name), ['ORDAINER_ADMIN_KEY']);
  assert.deepEqual(vars.filter((v) => v.isRequired).map((v) => v.name), ['ORDAINER_ADMIN_KEY']);
  assert.ok(!JSON.stringify(server).match(/ord_(admin|test|live)_[A-Za-z0-9_-]{8,}/));
});
