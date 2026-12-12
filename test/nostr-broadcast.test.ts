/**
 * Dry-run NIP-01 signing for the fleet broadcaster.
 *
 * Confirms the event id, pubkey, kind 1 payload, and Alan Woodyard footer
 * from the local signature. One accepted relay is enough for exit code 0.
 * Zero accepted relays produce exit code 1. Each failed relay is still
 * logged as a warning.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { schnorr } from '@noble/curves/secp256k1.js';
import {
  bytesToHex,
  hexToBytes,
  preSignNostrNote,
  resolvePrivateKeyBytes,
  resolveV4VLightningAddress,
  DEFAULT_V4V_LIGHTNING_ADDRESS,
  V4V_ZAP_RELAY,
} from '../packages/core/src/scheduler/edge-bridge.ts';
import {
  NOSTR_ATTRIBUTION_LINE,
  RELAY_URLS,
  cli,
  composeNostrContent,
  publishToRelay,
  runNostrBroadcast,
  signBroadcastNote,
} from '../scripts/nostr-broadcast.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HELPER = path.join(ROOT, 'scripts', 'nostr-broadcast.mjs');
const NSEC = 'nsec1vl029mgpspedva04g90vltkh6fvh240eqtv9xxl2xknz82kr939q9cv358';
const CREATED = '2026-10-26T15:00:00.000Z';
const MESSAGE = 'Fleet ping';
const URL = 'https://example.com/fleet';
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

function childEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    PATHEXT: process.env.PATHEXT,
    COMSPEC: process.env.ComSpec,
    PENNANT_NOSTR_BLOCK_SOCKETS: '1',
    ...extra,
  };
}

function runNode(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HELPER, ...args], { cwd: ROOT, env });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => { child.kill(); }, 8000);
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

class FakeSocket {
  url: string;
  accepted: boolean;
  sent: string[] = [];
  private listeners = new Map<string, Array<(payload?: { data?: string }) => void>>();

  constructor(url: string, accepted = true) {
    this.url = url;
    this.accepted = accepted;
  }

  addEventListener(type: string, fn: (payload?: { data?: string }) => void): void {
    const list = this.listeners.get(type) || [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  emit(type: string, payload?: { data?: string }): void {
    for (const fn of this.listeners.get(type) || []) fn(payload);
  }

  send(data: string): void {
    this.sent.push(data);
    const parsed = JSON.parse(data);
    const event = parsed[1];
    const message = this.accepted ? '' : 'rejected by relay';
    this.emit('message', { data: JSON.stringify(['OK', event.id, this.accepted, message]) });
  }

  close(): void {
    this.emit('close');
  }
}

async function main(): Promise<void> {
  console.log('[*] Testing dry-run NIP-01 signing and attribution...');
  const helperSource = fs.readFileSync(HELPER, 'utf8');
  const ps1 = fs.readFileSync(path.join(ROOT, 'Publish-FleetBroadcast.ps1'), 'utf8');
  const packageJson = fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8');
  const sectionStart = ps1.indexOf('# 5. NOSTR (NIP-01) DISPATCH');
  const sectionEnd = ps1.indexOf('# 6. MATRIX CLIENT-SERVER REST DISPATCH');
  assert.ok(sectionStart >= 0 && sectionEnd > sectionStart);
  const nostrSection = ps1.slice(sectionStart, sectionEnd);

  const testSource = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8');
  assert.ok(helperSource.includes('Alan Woodyard <alan@alanwoodyard.com>'));
  assert.ok(testSource.includes('Alan Woodyard <alan@alanwoodyard.com>'));
  assert.ok(helperSource.includes('process.env.NOSTR_NSEC'));
  assert.ok(helperSource.includes("JSON.stringify(['EVENT', event])"));
  assert.strictEqual(helperSource.includes('writeFile'), false);
  assert.strictEqual(helperSource.includes('appendFile'), false);
  assert.strictEqual(helperSource.includes('createWriteStream'), false);
  assertNoBannedCopy(helperSource, 'nostr helper');
  assertNoBannedCopy(nostrSection, 'broadcaster nostr section');
  assertNoBannedCopy(commentText(testSource), 'test comments');
  assertNoStackedParentheticals(commentText(helperSource), 'nostr helper comments');
  assertNoStackedParentheticals(commentText(nostrSection), 'broadcaster nostr comments');
  assertNoStackedParentheticals(commentText(testSource), 'test comments');
  assert.ok(nostrSection.includes('scripts\\nostr-broadcast.mjs'));
  assert.ok(nostrSection.includes('& node'));
  assert.ok(nostrSection.includes('--dry-run'));
  assert.ok(nostrSection.includes('SetEnvironmentVariable("NOSTR_NSEC"'));
  assert.ok(nostrSection.includes('wss://relay.damus.io'));
  assert.ok(nostrSection.includes('wss://nos.lol'));
  assert.ok(packageJson.includes('node test/nostr-broadcast.test.ts'));

  assert.strictEqual(
    NOSTR_ATTRIBUTION_LINE,
    'via nostr:npub1trdkj868kv87hhdkdf6wpku7lm7tacafvdmcy6y2zhj7k2vdee5qy4s70m by Alan Woodyard',
  );
  assert.ok(NOSTR_ATTRIBUTION_LINE.endsWith('by Alan Woodyard'));
  assert.deepStrictEqual(RELAY_URLS, [
    'wss://relay.damus.io',
    'wss://nos.lol',
    'wss://relay.primal.net',
  ]);

  const content = composeNostrContent(MESSAGE, URL);
  assert.strictEqual(content, `${MESSAGE}\n\n${URL}\n\n${NOSTR_ATTRIBUTION_LINE}`);
  assert.strictEqual(composeNostrContent(content, URL), content);
  assert.strictEqual(composeNostrContent(`${MESSAGE}\n\n${URL}`, ''), `${MESSAGE}\n\n${URL}\n\n${NOSTR_ATTRIBUTION_LINE}`);
  assertNoBannedCopy(content, 'signed note');
  assertNoStackedParentheticals(content, 'signed note');
  assertNoStackedParentheticals(NOSTR_ATTRIBUTION_LINE, 'attribution line');

  const signed = signBroadcastNote({ message: MESSAGE, url: URL, nsec: NSEC, createdAt: CREATED });
  const event = signed.signedEvent;
  const expectedUnix = Math.floor(Date.parse(CREATED) / 1000);
  const canonical = JSON.stringify([0, event.pubkey, event.created_at, event.kind, event.tags, event.content]);
  const expectedId = crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
  const priv = resolvePrivateKeyBytes(NSEC);
  const pub = schnorr.getPublicKey(priv);
  assert.strictEqual(event.kind, 1);
  assert.strictEqual(event.content, content);
  assert.strictEqual(event.created_at, expectedUnix);
  assert.strictEqual(event.pubkey, bytesToHex(pub));
  assert.strictEqual(event.id, expectedId);
  assert.deepStrictEqual(event.tags, []);
  assert.strictEqual(schnorr.verify(hexToBytes(event.sig), hexToBytes(event.id), pub), true);
  assert.strictEqual(signed.signedEventJson.includes(NSEC), false);
  assert.deepStrictEqual(signed.relays, RELAY_URLS);
  console.log('[+] PASS: Local kind 1 signature matches the NIP-01 event id');

  const lines: string[] = [];
  let opened = 0;
  const dry = await runNostrBroadcast({
    message: MESSAGE,
    url: URL,
    nsec: NSEC,
    createdAt: CREATED,
    dryRun: true,
  }, {
    openSocket() {
      opened += 1;
      throw new Error('dry-run opened a socket');
    },
    write(text: string) { lines.push(text); },
  });
  assert.strictEqual(opened, 0);
  assert.strictEqual(dry.dryRun, true);
  assert.strictEqual(dry.receipts.length, 0);
  assert.ok(lines.includes(`event_id: ${event.id}`));
  assert.ok(lines.includes(`pubkey: ${event.pubkey}`));
  const dryJson = JSON.parse(lines.find((line) => line.startsWith('{')) || '{}');
  assert.strictEqual(dryJson.dryRun, true);
  assert.strictEqual(dryJson.id, event.id);
  assert.strictEqual(dryJson.pubkey, event.pubkey);
  assert.strictEqual(dryJson.kind, 1);
  assert.strictEqual(dryJson.content, content);
  assert.strictEqual(JSON.stringify(lines).includes(NSEC), false);
  console.log('[+] PASS: Dry-run prints the event id and pubkey with no socket');

  const sockets: FakeSocket[] = [];
  const liveLines: string[] = [];
  const live = await runNostrBroadcast({
    message: MESSAGE,
    url: URL,
    nsec: NSEC,
    createdAt: CREATED,
    dryRun: false,
  }, {
    openSocket(url: string) {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      queueMicrotask(() => socket.emit('open'));
      return socket;
    },
    write(text: string) { liveLines.push(text); },
  });
  assert.strictEqual(sockets.length, RELAY_URLS.length);
  assert.deepStrictEqual(sockets.map((socket) => socket.url), RELAY_URLS);
  for (const socket of sockets) {
    assert.strictEqual(socket.sent.length, 1);
    const frame = JSON.parse(socket.sent[0]);
    assert.strictEqual(frame[0], 'EVENT');
    assert.strictEqual(frame[1].id, event.id);
    assert.strictEqual(frame[1].kind, 1);
    assert.strictEqual(frame[1].pubkey, event.pubkey);
    assert.strictEqual(frame[1].content, content);
  }
  assert.strictEqual(live.receipts.length, RELAY_URLS.length);
  assert.ok(live.receipts.every((receipt: { ok: boolean }) => receipt.ok));
  assert.ok(liveLines.some((line) => line.startsWith('wss://relay.damus.io ["OK"')));
  assert.ok(liveLines.some((line) => line.startsWith('wss://nos.lol ["OK"')));
  assert.ok(liveLines.some((line) => line.startsWith('wss://relay.primal.net ["OK"')));
  console.log('[+] PASS: Live dispatch sends EVENT and records relay OK receipts');

  const direct = await publishToRelay(RELAY_URLS[0], event, (url: string) => {
    const socket = new FakeSocket(url);
    queueMicrotask(() => socket.emit('open'));
    return socket;
  });
  assert.strictEqual(direct.ok, true);
  assert.deepStrictEqual(direct.frame, ['OK', event.id, true, '']);

  const cliRun = await runNode([
    '--dry-run',
    '--message', MESSAGE,
    '--url', URL,
    '--created-at', CREATED,
  ], childEnv({ NOSTR_NSEC: NSEC }));
  assert.strictEqual(cliRun.code, 0, cliRun.stderr);
  assert.ok(cliRun.stdout.includes(`event_id: ${event.id}`));
  assert.ok(cliRun.stdout.includes(`pubkey: ${event.pubkey}`));
  assert.strictEqual(cliRun.stdout.includes(NSEC), false);
  assert.strictEqual(cliRun.stderr.includes(NSEC), false);
  const cliJson = JSON.parse(cliRun.stdout.trim().split(/\r?\n/).find((line) => line.startsWith('{')) || '{}');
  assert.strictEqual(cliJson.content, content);
  assert.strictEqual(cliJson.id, event.id);
  console.log('[+] PASS: CLI dry-run reads NOSTR_NSEC from the environment');

  const missing = await runNode([
    '--dry-run',
    '--message', MESSAGE,
    '--created-at', CREATED,
  ], childEnv());
  assert.strictEqual(missing.code, 1);
  assert.ok(missing.stderr.includes('NOSTR_NSEC is not set.'));
  assert.strictEqual(missing.stdout.includes('event_id:'), false);

  const refused = await runNode([
    '--dry-run',
    '--nsec', 'nsec1notasecretvalue',
    '--message', MESSAGE,
  ], childEnv({ NOSTR_NSEC: NSEC }));
  assert.strictEqual(refused.code, 2);
  assert.strictEqual(refused.stderr.includes('nsec1notasecretvalue'), false);
  assert.strictEqual(refused.stdout.includes(NSEC), false);
  assert.strictEqual(refused.stdout.includes('event_id:'), false);
  console.log('[+] PASS: Command line secrets are refused and the note stays local');

  const quorumRelays = ['wss://relay.damus.io', 'wss://nos.lol'];
  const quorumArgs = ['--message', MESSAGE, '--created-at', CREATED];
  const quorumEnv = { NOSTR_NSEC: NSEC };
  const quorumLines: string[] = [];
  const quorumWarnings: string[] = [];
  const quorumCode = await cli(quorumArgs, quorumEnv, {
    relays: quorumRelays,
    openSocket(url: string) {
      const socket = new FakeSocket(url, url === 'wss://nos.lol');
      queueMicrotask(() => socket.emit('open'));
      return socket;
    },
    write(text: string) { quorumLines.push(text); },
    warn(text: string) { quorumWarnings.push(text); },
  });
  assert.strictEqual(quorumCode, 0);
  assert.ok(quorumLines.some((line) => line.startsWith('wss://nos.lol ["OK"') && line.includes('true')));
  assert.strictEqual(quorumWarnings.length, 1);
  assert.ok(quorumWarnings[0].startsWith('wss://relay.damus.io ["OK"'));
  assert.ok(quorumWarnings[0].includes('false'));
  assert.ok(quorumLines.some((line) => line.startsWith('wss://relay.damus.io ["OK"')));
  assert.strictEqual(JSON.stringify(quorumLines).includes(NSEC), false);
  assert.strictEqual(JSON.stringify(quorumWarnings).includes(NSEC), false);

  const noneLines: string[] = [];
  const noneWarnings: string[] = [];
  const noneCode = await cli(quorumArgs, quorumEnv, {
    relays: quorumRelays,
    openSocket(url: string) {
      const socket = new FakeSocket(url, false);
      queueMicrotask(() => socket.emit('open'));
      return socket;
    },
    write(text: string) { noneLines.push(text); },
    warn(text: string) { noneWarnings.push(text); },
  });
  assert.strictEqual(noneCode, 1);
  assert.strictEqual(noneWarnings.length, quorumRelays.length);
  assert.ok(noneWarnings.every((line) => line.includes('false')));
  assert.strictEqual(noneLines.some((line) => line.includes('true')), false);
  console.log('[+] PASS: One accepted relay exits 0 and zero accepted relays exits 1');

  assert.strictEqual(DEFAULT_V4V_LIGHTNING_ADDRESS, 'pennant@laylinedigital.com');
  assert.strictEqual(V4V_ZAP_RELAY, 'wss://relay.damus.io');
  assert.strictEqual(resolveV4VLightningAddress(undefined, undefined), null);
  assert.strictEqual(resolveV4VLightningAddress(null, '1'), null);
  for (const token of ['', '1', 'true', 'yes', 'on', 'default', 'DEFAULT']) {
    assert.strictEqual(resolveV4VLightningAddress(token, undefined), DEFAULT_V4V_LIGHTNING_ADDRESS, token);
  }
  assert.strictEqual(
    resolveV4VLightningAddress('  Pennant@LaylineDigital.com  ', undefined),
    DEFAULT_V4V_LIGHTNING_ADDRESS,
  );
  assert.throws(() => resolveV4VLightningAddress('not-an-address', undefined), /lightning address/);
  assert.throws(() => resolveV4VLightningAddress(`${'a'.repeat(243)}@example.com`, undefined), /lightning address/);

  const untagged = preSignNostrNote(content, NSEC, CREATED, RELAY_URLS, null);
  assert.deepStrictEqual(untagged.signedEvent.tags, []);
  assert.strictEqual(untagged.signedEvent.id, event.id);
  assert.strictEqual(untagged.zapAddress, null);

  const zapped = signBroadcastNote({
    message: MESSAGE,
    url: URL,
    nsec: NSEC,
    createdAt: CREATED,
    zapAddress: '',
  });
  const zapTag = ['zap', zapped.signedEvent.pubkey, V4V_ZAP_RELAY, '1'];
  assert.strictEqual(zapped.zapAddress, DEFAULT_V4V_LIGHTNING_ADDRESS);
  assert.deepStrictEqual(zapped.signedEvent.tags, [zapTag]);
  const zapCanonical = JSON.stringify([
    0,
    zapped.signedEvent.pubkey,
    zapped.signedEvent.created_at,
    zapped.signedEvent.kind,
    zapped.signedEvent.tags,
    zapped.signedEvent.content,
  ]);
  const zapId = crypto.createHash('sha256').update(zapCanonical, 'utf8').digest('hex');
  assert.strictEqual(zapped.signedEvent.id, zapId);
  assert.notStrictEqual(zapped.signedEvent.id, event.id);
  assert.strictEqual(
    schnorr.verify(hexToBytes(zapped.signedEvent.sig), hexToBytes(zapped.signedEvent.id), hexToBytes(zapped.signedEvent.pubkey)),
    true,
  );
  const customZap = signBroadcastNote({
    message: MESSAGE,
    url: URL,
    nsec: NSEC,
    createdAt: CREATED,
    zapAddress: 'desk@example.com',
    env: { V4V_LIGHTNING_ADDRESS: '1' },
  });
  assert.strictEqual(customZap.zapAddress, 'desk@example.com');
  assert.deepStrictEqual(customZap.signedEvent.tags, [['zap', customZap.signedEvent.pubkey, V4V_ZAP_RELAY, '1']]);
  const forcedOff = signBroadcastNote({
    message: MESSAGE,
    url: URL,
    nsec: NSEC,
    createdAt: CREATED,
    zapAddress: null,
    env: { V4V_LIGHTNING_ADDRESS: '1' },
  });
  assert.strictEqual(forcedOff.zapAddress, null);
  assert.strictEqual(forcedOff.signedEvent.id, event.id);

  const previousZap = process.env.V4V_LIGHTNING_ADDRESS;
  process.env.V4V_LIGHTNING_ADDRESS = 'default';
  try {
    const fromEnv = preSignNostrNote(content, NSEC, CREATED, RELAY_URLS);
    assert.strictEqual(fromEnv.zapAddress, DEFAULT_V4V_LIGHTNING_ADDRESS);
    assert.deepStrictEqual(fromEnv.signedEvent.tags, [zapTag]);
    assert.strictEqual(fromEnv.signedEvent.id, zapped.signedEvent.id);
  } finally {
    if (previousZap === undefined) delete process.env.V4V_LIGHTNING_ADDRESS;
    else process.env.V4V_LIGHTNING_ADDRESS = previousZap;
  }
  const restored = preSignNostrNote(content, NSEC, CREATED, RELAY_URLS);
  assert.deepStrictEqual(restored.signedEvent.tags, []);
  assert.strictEqual(restored.signedEvent.id, event.id);

  const zapCli = await runNode([
    '--dry-run',
    '--zap',
    '--message', MESSAGE,
    '--url', URL,
    '--created-at', CREATED,
  ], childEnv({ NOSTR_NSEC: NSEC }));
  assert.strictEqual(zapCli.code, 0, zapCli.stderr);
  const zapJson = JSON.parse(zapCli.stdout.trim().split(/\r?\n/).find((line) => line.startsWith('{')) || '{}');
  assert.strictEqual(zapJson.zapAddress, DEFAULT_V4V_LIGHTNING_ADDRESS);
  assert.deepStrictEqual(zapJson.tags, [zapTag]);
  assert.strictEqual(zapJson.id, zapped.signedEvent.id);
  assert.notStrictEqual(zapJson.id, event.id);

  const addressCli = await runNode([
    '--dry-run',
    '--zap-address', 'desk@example.com',
    '--message', MESSAGE,
    '--created-at', CREATED,
  ], childEnv({ NOSTR_NSEC: NSEC, V4V_LIGHTNING_ADDRESS: '1' }));
  assert.strictEqual(addressCli.code, 0, addressCli.stderr);
  const addressJson = JSON.parse(addressCli.stdout.trim().split(/\r?\n/).find((line) => line.startsWith('{')) || '{}');
  assert.strictEqual(addressJson.zapAddress, 'desk@example.com');
  assert.strictEqual(addressJson.tags[0][0], 'zap');
  assert.strictEqual(addressJson.tags[0][1], event.pubkey);
  assert.strictEqual(addressJson.tags[0][2], V4V_ZAP_RELAY);
  assert.strictEqual(addressJson.tags[0][3], '1');
  console.log('[+] PASS: NIP-57 zap tag stays off unless a lightning address is set');
}

main().then(() => {
  console.log('[+] PASS: Nostr dry-run signing and attribution verified.');
}).catch((err) => {
  const raw = err instanceof Error ? (err.stack || err.message) : String(err);
  console.error('[-] Nostr broadcast test failed:', raw.replace(/nsec1[a-z0-9]+/gi, '[redacted]'));
  process.exit(1);
});
