import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function runNode(script, args) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
  });
}

const parity = runNode('scripts/check-release-parity.mjs', ['--skip-network']);
assert.equal(parity.status, 0, parity.stdout + parity.stderr);
assert.match(parity.stdout, /Network checks: skipped/);
assert.match(parity.stdout, /PASS  local-versions  all 13 files report 0\.5\.0/);
assert.match(parity.stdout, /PASS  landing-html/);
assert.match(parity.stdout, /PASS  git-drift/);
assert.match(parity.stdout, /Result: PASS/);

const badCut = runNode('scripts/release-cut.mjs', ['v0.3.2']);
assert.notEqual(badCut.status, 0);
assert.match(badCut.stderr, /strict semver/);

const missingCut = runNode('scripts/release-cut.mjs', []);
assert.notEqual(missingCut.status, 0);

console.log('[+] PASS: release parity offline checks and release-cut argument guards.');
