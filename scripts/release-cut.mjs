#!/usr/bin/env node
/**
 * Write a new Pennant Social version across the release parity files.
 *
 * Usage: node scripts/release-cut.mjs <x.y.z>
 *
 * Updates the 13 version, redirect, doc, and workflow files, then runs
 * npm test and npm run build:web when that script exists. Prints the git
 * commands for manual sign-off. Does not commit, tag, or push.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SEMVER = /^\d+\.\d+\.\d+$/;

const TARGETS = [
  { relative: 'package.json', kind: 'json' },
  { relative: 'apps/hoist-desktop/src-tauri/tauri.conf.json', kind: 'json' },
  { relative: 'apps/hoist-desktop/src-tauri/Cargo.toml', kind: 'cargo' },
  { relative: 'apps/hoist-web/package.json', kind: 'json' },
  { relative: 'packages/core/package.json', kind: 'json' },
  { relative: 'apps/hoist-cli/package.json', kind: 'json' },
  { relative: 'workers/pennant-mcp/package.json', kind: 'json' },
  { relative: 'registry/com.laylinedigital.pennant-mcp/server.json', kind: 'json' },
  { relative: 'sites/pennant-landing/_redirects', kind: 'text' },
  { relative: 'sites/pennant-landing/dist/_redirects', kind: 'text' },
  { relative: 'docs/Quickstart.md', kind: 'text' },
  { relative: '.github/workflows/desktop-release.yml', kind: 'text' },
  { relative: '.github/workflows/verify-binaries.yml', kind: 'text' },
];

function repoPath(relative) {
  return path.join(ROOT, ...relative.split('/'));
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

function readJsonVersion(relative) {
  const parsed = JSON.parse(fs.readFileSync(repoPath(relative), 'utf8'));
  return typeof parsed.version === 'string' ? parsed.version : '';
}

function replaceJsonVersion(text, nextVersion) {
  const parsed = JSON.parse(text);
  if (typeof parsed.version !== 'string') {
    throw new Error('JSON file is missing a version field');
  }
  return text.replace(
    /("version"\s*:\s*")(\d+\.\d+\.\d+)(")/,
    `$1${nextVersion}$3`,
  );
}

function replaceCargoPackageVersion(text, nextVersion) {
  const lines = text.split(/\r?\n/);
  let inPackage = false;
  let replaced = false;
  const next = lines.map((line) => {
    const section = line.match(/^\s*\[([^\]]+)\]\s*$/);
    if (section) {
      inPackage = section[1] === 'package';
      return line;
    }
    if (inPackage && !replaced && /^\s*version\s*=\s*"[^"]+"\s*$/.test(line)) {
      replaced = true;
      return line.replace(/version\s*=\s*"[^"]+"/, `version = "${nextVersion}"`);
    }
    return line;
  });
  if (!replaced) {
    throw new Error('Cargo.toml is missing a [package] version');
  }
  const ending = text.endsWith('\n') ? '\n' : '';
  return next.join('\n').replace(/\n$/, '') + ending;
}

function replaceTextVersion(text, currentVersion, nextVersion) {
  if (!text.includes(currentVersion)) {
    throw new Error(`file does not contain current version ${currentVersion}`);
  }
  return text.split(currentVersion).join(nextVersion);
}

function buildUpdatedText(target, currentVersion, nextVersion) {
  const original = fs.readFileSync(repoPath(target.relative), 'utf8');
  if (target.kind === 'json') return replaceJsonVersion(original, nextVersion);
  if (target.kind === 'cargo') return replaceCargoPackageVersion(original, nextVersion);
  return replaceTextVersion(original, currentVersion, nextVersion);
}

function validateUpdatedText(target, text, nextVersion) {
  if (target.kind === 'json') {
    const parsed = JSON.parse(text);
    if (parsed.version !== nextVersion) {
      throw new Error(`${target.relative} version is ${parsed.version}, expected ${nextVersion}`);
    }
    return;
  }
  if (target.kind === 'cargo') {
    if (!text.includes(`version = "${nextVersion}"`)) {
      throw new Error(`${target.relative} package version was not updated`);
    }
    return;
  }
  if (!text.includes(nextVersion)) {
    throw new Error(`${target.relative} does not contain ${nextVersion}`);
  }
}

function runNpm(args) {
  const result = spawnSync('npm', args, {
    cwd: ROOT,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (result.error) {
    fail(result.error.message);
  }
  if (result.status !== 0) {
    fail(`npm ${args.join(' ')} failed with exit ${result.status}`);
  }
}

function printGitCommands(nextVersion) {
  const files = TARGETS.map((target) => target.relative).join(' ');
  console.log('');
  console.log('Manual sign-off commands. These were not executed:');
  console.log(`git add ${files}`);
  console.log(`git commit -m "chore(release): bump Pennant Social to ${nextVersion}"`);
  console.log(`git tag -a v${nextVersion} -m "v${nextVersion}"`);
  console.log('git push origin HEAD');
  console.log(`git push origin v${nextVersion}`);
}

function main() {
  const nextVersion = process.argv[2] || '';
  if (!SEMVER.test(nextVersion)) {
    fail('Usage: node scripts/release-cut.mjs <x.y.z>  (strict semver, for example 0.3.2)');
  }

  const currentVersion = readJsonVersion('package.json');
  if (!SEMVER.test(currentVersion)) {
    fail(`package.json version is not strict semver: ${currentVersion || '(missing)'}`);
  }

  for (const target of TARGETS) {
    if (!fs.existsSync(repoPath(target.relative))) {
      fail(`missing file: ${target.relative}`);
    }
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pennant-release-cut-'));
  const staged = [];
  try {
    for (const target of TARGETS) {
      const updated = buildUpdatedText(target, currentVersion, nextVersion);
      validateUpdatedText(target, updated, nextVersion);
      const tempFile = path.join(tempDir, target.relative.replaceAll('/', '__'));
      fs.writeFileSync(tempFile, updated, 'utf8');
      staged.push({ target, tempFile, updated });
    }

    for (const item of staged) {
      const destination = repoPath(item.target.relative);
      const backup = `${destination}.release-cut.bak`;
      fs.copyFileSync(destination, backup);
      try {
        fs.writeFileSync(destination, item.updated, 'utf8');
        fs.unlinkSync(backup);
      } catch (error) {
        if (fs.existsSync(backup)) {
          fs.copyFileSync(backup, destination);
          fs.unlinkSync(backup);
        }
        throw error;
      }
      console.log(`updated ${item.target.relative}`);
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }

  console.log(`Version files now report ${nextVersion}`);
  runNpm(['test']);

  const pkg = JSON.parse(fs.readFileSync(repoPath('package.json'), 'utf8'));
  if (pkg.scripts && typeof pkg.scripts['build:web'] === 'string') {
    runNpm(['run', 'build:web']);
  } else {
    console.log('build:web is not defined; skipped');
  }

  printGitCommands(nextVersion);
}

try {
  main();
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
