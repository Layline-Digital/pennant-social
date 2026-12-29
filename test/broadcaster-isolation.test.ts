/**
 * Broadcaster isolation: Pennant attribution stays on the pennant account.
 *
 * Dry-run dispatch for pennant keeps the Pennant footer. Other account
 * prefixes such as alan and accessparalegal keep the original message.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'Publish-FleetBroadcast.ps1');
const LAUNCHER = path.join(ROOT, 'pennant-launcher.js');
const MESSAGE = 'Isolation ping';
const PENNANT_FOOTER = 'by Alan Woodyard';
const MASTODON_LINE = 'via @pennant@pennant-social.laylinedigital.com by Alan Woodyard';
const BLUESKY_LINE = 'via @pennant.laylinedigital.com by Alan Woodyard';
const NOSTR_LINE = 'via nostr:npub1trdkj868kv87hhdkdf6wpku7lm7tacafvdmcy6y2zhj7k2vdee5qy4s70m by Alan Woodyard';
const MATRIX_LINE = 'via @pennant:laylinedigital.com by Alan Woodyard';
const RETIRED_BRAND = ['M', 'eridian'].join('');
const BANNED = [
  ['del', 've'],
  ['fos', 'ter'],
  ['lever', 'age'],
  ['rob', 'ust'],
  ['seam', 'less'],
  ['cutting', '-edge'],
  ['next', '-gen'],
  ['emp', 'ower'],
  ['un', 'lock'],
  ['stream', 'line'],
  ['util', 'ize'],
  ['syn', 'ergy'],
  ['para', 'digm'],
  ['hol', 'istic'],
  ['game', '-changer'],
  ['elev', 'ate'],
  ['har', 'ness'],
  ['important', 'ly'],
  ['ground', 'breaking'],
  ['transform', 'ative'],
].map((parts) => parts.join(''));

function commentText(source: string): string {
  const blocks = source.match(/\/\*[\s\S]*?\*\//g) || [];
  const slashes = source.split(/\r?\n/).flatMap((line) => {
    const idx = line.indexOf('//');
    return idx >= 0 ? [line.slice(idx)] : [];
  });
  const hashes = source.split(/\r?\n/).flatMap((line) => {
    const trimmed = line.trim();
    return trimmed.startsWith('#') ? [trimmed] : [];
  });
  return [...blocks, ...slashes, ...hashes].join('\n');
}

function assertNoBannedCopy(text: string, label: string): void {
  assert.strictEqual(text.includes('\u2014'), false, `${label} contains an em dash`);
  assert.strictEqual(text.includes(RETIRED_BRAND), false, `${label} names a retired brand`);
  for (const word of BANNED) {
    const pattern = new RegExp(`\\b${word.replace(/-/g, '\\-')}\\b`, 'i');
    assert.strictEqual(pattern.test(text), false, `${label} contains banned word ${word}`);
  }
}

function assertNoStackedParentheticals(text: string, label: string): void {
  assert.strictEqual(/\([^()\n]*\(/.test(text), false, `${label} has stacked parentheticals`);
  assert.strictEqual(/\)[ \t]*\(/.test(text), false, `${label} has stacked parentheticals`);
}

function payloadLines(stdout: string): string {
  const lines = stdout.split(/\r?\n/);
  const kept: string[] = [];
  let capture = false;
  for (const line of lines) {
    if (
      line.includes('[DRY-RUN] Status:')
      || line.includes('[DRY-RUN] Record Text:')
      || line.includes('[DRY-RUN] Message Body:')
      || line.includes('[DRY-RUN] formatted_body:')
    ) {
      capture = true;
      kept.push(line);
      continue;
    }
    if (line.includes('"content"')) {
      kept.push(line);
      continue;
    }
    if (capture) {
      if (
        line.startsWith('-->')
        || line.startsWith('[OK]')
        || line.includes('[DRY-RUN] Target:')
        || line.includes('[DRY-RUN] Handle:')
        || line.includes('[DRY-RUN] Target Room:')
        || line.includes('[DRY-RUN] format:')
        || line.includes('[DRY-RUN] Local NIP-01')
      ) {
        capture = false;
        continue;
      }
      kept.push(line);
    }
  }
  return kept.join('\n');
}

function assertNoPennantFooter(text: string, label: string): void {
  assert.strictEqual(text.includes('@pennant'), false, `${label} still contains @pennant\n${text}`);
  assert.strictEqual(text.includes(PENNANT_FOOTER), false, `${label} still contains by Alan Woodyard\n${text}`);
}

function runBroadcast(account: string, targets: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-File',
      SCRIPT,
      '-Account',
      account,
      '-Message',
      MESSAGE,
      '-Targets',
      targets,
      '-DryRun',
    ], {
      cwd: ROOT,
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
    }, 25000);
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

async function main(): Promise<void> {
  console.log('[*] Testing broadcaster attribution isolation...');
  const ps1 = fs.readFileSync(SCRIPT, 'utf8');
  const launcher = fs.readFileSync(LAUNCHER, 'utf8');
  const testSource = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8');
  const packageJson = fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8');

  assert.ok(ps1.includes(MASTODON_LINE));
  assert.strictEqual(ps1.includes('social.pennant.laylinedigital.com by Alan Woodyard'), false);
  assert.ok(ps1.includes('if ($Account.Trim().ToLower() -eq "pennant")'));
  assert.ok(ps1.includes('Add-PennantAttribution -Body $fullStatus -Protocol "mastodon" -AccountName $Account'));
  assert.ok(ps1.includes('Add-PennantAttribution -Body $Message -Protocol "bluesky" -AccountName $Account'));
  assert.ok(ps1.includes('Add-PennantAttribution -Body $statusMsg -Protocol "matrix" -AccountName $Account'));
  assert.ok(ps1.includes('if ($Account.Trim().ToLower() -ne "pennant")'));
  assert.ok(ps1.includes('--no-attribution'));
  assert.ok(packageJson.includes('node test/broadcaster-isolation.test.ts'));
  assert.ok(launcher.includes("path.join(APP_ROOT, 'Publish-FleetBroadcast.ps1')"));
  assert.ok(launcher.includes('"-File", BROADCAST_SCRIPT'));
  assert.ok(launcher.includes("os.platform() === 'win32'"));
  assertNoBannedCopy(commentText(ps1), 'broadcaster comments');
  assertNoBannedCopy(commentText(testSource), 'test comments');
  assertNoStackedParentheticals(commentText(ps1), 'broadcaster comments');
  assertNoStackedParentheticals(commentText(testSource), 'test comments');
  console.log('[+] PASS: Source gates attribution on the pennant account and names the current Mastodon host');

  const pennant = await runBroadcast('pennant', 'mastodon,bluesky,nostr');
  assert.strictEqual(pennant.code, 0, pennant.stderr || pennant.stdout);
  assert.strictEqual(pennant.stdout.includes('SUCCESS'), false);
  const pennantPayload = payloadLines(pennant.stdout);
  assert.ok(pennantPayload.includes('[DRY-RUN] Status:'), `pennant mastodon dry-run missing\n${pennant.stdout}`);
  assert.ok(pennantPayload.includes(MASTODON_LINE), `pennant mastodon footer missing\n${pennantPayload}`);
  assert.ok(pennantPayload.includes('[DRY-RUN] Record Text:'), `pennant bluesky dry-run missing\n${pennant.stdout}`);
  assert.ok(pennantPayload.includes(BLUESKY_LINE), `pennant bluesky footer missing\n${pennantPayload}`);
  assert.ok(pennant.stdout.includes(NOSTR_LINE) || pennant.stdout.includes('nostr:npub1'), `pennant nostr footer missing\n${pennant.stdout}`);
  console.log('[+] PASS: Pennant dry-run keeps Mastodon, Bluesky, and Nostr attribution');

  const pennantMatrix = await runBroadcast('Pennant', 'matrix');
  assert.strictEqual(pennantMatrix.code, 0, pennantMatrix.stderr || pennantMatrix.stdout);
  const pennantMatrixPayload = payloadLines(pennantMatrix.stdout);
  assert.ok(pennantMatrixPayload.includes(MATRIX_LINE), `Pennant matrix footer missing\n${pennantMatrixPayload}`);
  console.log('[+] PASS: Account match is case-insensitive for the pennant Matrix footer');

  for (const account of ['alan', 'accessparalegal']) {
    const isolated = await runBroadcast(account, 'mastodon,matrix');
    assert.strictEqual(isolated.code, 0, isolated.stderr || isolated.stdout);
    assert.strictEqual(isolated.stdout.includes('SUCCESS'), false);
    const isolatedPayload = payloadLines(isolated.stdout);
    assert.ok(isolatedPayload.includes(MESSAGE), `${account} dry-run did not print the original message\n${isolated.stdout}`);
    assertNoPennantFooter(isolatedPayload, `${account} payload`);
    console.log(`[+] PASS: ${account} dry-run has no Pennant footer`);
  }
}

main().then(() => {
  console.log('[+] PASS: Broadcaster isolation verified.');
  process.exit(0);
}).catch((err) => {
  console.error('[-] Broadcaster isolation tests failed:', err);
  process.exit(1);
});
