/**
 * Matrix HTML escaping for fleet dry-run dispatch.
 *
 * The formatted body matches matrixAttributionHtml. Dry-run prints that
 * body without Matrix credentials and without a live room send.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  ATTRIBUTION_AUTHOR,
  appendAttributionFooter,
  matrixAttributionHtml,
} from '../packages/core/src/attribution/protocol-badge.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'Publish-FleetBroadcast.ps1');
const BADGE = path.join(ROOT, 'packages', 'core', 'src', 'attribution', 'protocol-badge.ts');
const MESSAGE = 'Fish & chips <room> "quoted" it\'s ready';
const URL = 'https://example.com/q?a=1&b=2';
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

function assertAlanWoodyard(text: string, label: string): void {
  assert.strictEqual(text.includes('Alan Woodyard'), true, `${label} must credit Alan Woodyard`);
  assert.strictEqual(/\bAlan\s+[A-Z]\.\s+Woodyard\b/.test(text), false, `${label} must use the full author name`);
}

function assertMatrixInjectionEscaped(payload: string): void {
  const html = matrixAttributionHtml(appendAttributionFooter(payload, 'matrix'));
  const stripped = html
    .replaceAll('<p>', '')
    .replaceAll('</p>', '')
    .replaceAll('<br/>', '')
    .replace(/<a href="https:\/\/matrix\.to\/#\/[^"]+">/g, '')
    .replaceAll('</a>', '');
  assert.strictEqual(stripped.includes('<'), false, payload);
  assert.strictEqual(stripped.includes('>'), false, payload);
  assert.strictEqual(/href\s*=\s*["']?\s*javascript:/i.test(html), false, payload);
  assert.strictEqual(/<script/i.test(html), false, payload);
  assert.strictEqual(/<[a-z]/i.test(stripped), false, payload);
  assertAlanWoodyard(html, payload);
}

function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (key.startsWith('MATRIX_')) continue;
    env[key] = value;
  }
  return env;
}

function runMatrixDryRun(): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-File',
      SCRIPT,
      '-Account',
      'pennant',
      '-Message',
      MESSAGE,
      '-Url',
      URL,
      '-Targets',
      'matrix',
      '-DryRun',
    ], {
      cwd: ROOT,
      env: childEnv(),
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
    }, 20000);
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
  console.log('[*] Testing Matrix HTML escaping and dry-run output...');
  const badgeSource = fs.readFileSync(BADGE, 'utf8');
  const ps1 = fs.readFileSync(SCRIPT, 'utf8');
  const testSource = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8');
  const sectionStart = ps1.indexOf('# 6. MATRIX CLIENT-SERVER REST DISPATCH');
  assert.ok(sectionStart >= 0, 'Matrix dispatch section is missing');
  const matrixSection = ps1.slice(sectionStart);

  assert.strictEqual(ATTRIBUTION_AUTHOR, 'Alan Woodyard');
  assertAlanWoodyard(badgeSource, 'protocol badge');
  assertAlanWoodyard(testSource, 'matrix test');
  assert.ok(badgeSource.includes("replace(/'/g, '&#39;')"));
  assert.ok(badgeSource.includes('replace(/"/g, \'&quot;\')'));
  assert.ok(ps1.includes(".Replace('&', '&amp;')"));
  assert.ok(ps1.includes(".Replace('<', '&lt;')"));
  assert.ok(ps1.includes(".Replace('>', '&gt;')"));
  assert.ok(ps1.includes('.Replace(\'"\', \'&quot;\')'));
  assert.ok(ps1.includes('.Replace("\'", \'&#39;\')'));
  assert.ok(matrixSection.includes('format         = "org.matrix.custom.html"'));
  assert.ok(matrixSection.includes('formatted_body = $formattedBody'));
  assert.ok(matrixSection.includes('[DRY-RUN] format: org.matrix.custom.html'));
  assert.ok(matrixSection.includes('[DRY-RUN] formatted_body:'));
  assert.ok(matrixSection.includes('Invoke-RestMethod -Uri $targetUrl -Method Put -TimeoutSec 15'));
  assert.ok(ps1.includes('wss://relay.damus.io, wss://nos.lol, and wss://relay.primal.net'));
  assertNoBannedCopy(matrixSection, 'matrix section');
  assertNoBannedCopy(commentText(badgeSource), 'protocol badge comments');
  assertNoBannedCopy(commentText(testSource), 'test comments');
  assertNoStackedParentheticals(commentText(matrixSection), 'matrix comments');
  assertNoStackedParentheticals(commentText(badgeSource), 'protocol badge comments');
  assertNoStackedParentheticals(commentText(testSource), 'test comments');

  const plain = appendAttributionFooter(`${MESSAGE}\n\n${URL}`, 'matrix');
  const expected = matrixAttributionHtml(plain);
  assert.ok(expected.includes('Fish &amp; chips &lt;room&gt; &quot;quoted&quot; it&#39;s ready'));
  assert.ok(expected.includes('https://example.com/q?a=1&amp;b=2'));
  assert.ok(expected.includes('href="https://matrix.to/#/@pennant:laylinedigital.com"'));
  assert.strictEqual(expected.includes('<room>'), false);
  assert.strictEqual(expected.includes('<script'), false);
  assertAlanWoodyard(expected, 'formatted body');
  assertNoBannedCopy(expected, 'formatted body');
  assertNoStackedParentheticals(expected, 'formatted body');

  for (const injection of [
    '<script>alert(1)</script>',
    '<img src=x onerror=alert(1)>',
    '<a href="javascript:alert(1)">click</a>',
    '</p><script>alert(1)</script><p>',
    '<svg/onload=alert(1)>',
    '"><img src=x onerror=alert(1)>',
    '@evil:example.com" onmouseover="alert(1)',
    'javascript:alert(1)',
    '<iframe src="https://evil.example/phish"></iframe>',
    '<math><mi xlink:href="javascript:alert(1)">x</mi></math>',
  ]) {
    assertMatrixInjectionEscaped(injection);
  }

  const dry = await runMatrixDryRun();
  assert.strictEqual(dry.code, 0, dry.stderr || dry.stdout);
  assert.strictEqual(dry.stdout.includes('Matrix Event Dispatched'), false);
  assert.strictEqual(dry.stdout.includes('SUCCESS'), false);
  assert.ok(dry.stdout.includes('[DRY-RUN] format: org.matrix.custom.html'));
  const marker = '[DRY-RUN] formatted_body:';
  const line = dry.stdout.split(/\r?\n/).find((entry) => entry.includes(marker));
  assert.ok(line, `dry-run did not print formatted_body\n${dry.stdout}`);
  const printed = line.slice(line.indexOf(marker) + marker.length).trim();
  assert.strictEqual(printed, expected);
  assertAlanWoodyard(printed, 'dry-run output');
  assertNoBannedCopy(printed, 'dry-run output');
  assertNoStackedParentheticals(printed, 'dry-run output');
  console.log('[+] PASS: Matrix HTML escaping and dry-run output verified.');
}

main().then(() => {
  process.exit(0);
}).catch((err) => {
  console.error('[-] Matrix sanitization tests failed:', err);
  process.exit(1);
});
