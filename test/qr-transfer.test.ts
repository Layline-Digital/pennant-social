/**
 * Local QR pairing for SessionVault credentials and column layout.
 *
 * Expired payloads, wrong PINs, tampered ciphertext, and malformed schemas
 * must leave the target vault unchanged.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SessionVault } from '../packages/core/src/crypto/session-vault.ts';
import {
  QR_TRANSFER_AAD_PREFIX,
  QR_TRANSFER_ALG,
  QR_TRANSFER_IV_BYTES,
  QR_TRANSFER_KDF,
  QR_TRANSFER_MAX_CLOCK_SKEW_MS,
  QR_TRANSFER_NONCE_BYTES,
  QR_TRANSFER_PBKDF2_ITERATIONS,
  QR_TRANSFER_SALT_BYTES,
  QR_TRANSFER_TTL_MS,
  QrTransferError,
  clearQrReplayCache,
  encryptQrPlaintext,
  exportSessionQr,
  importSessionQr,
  qrTransferSecondsLeft,
  renderPairingQrSvg,
} from '../packages/core/src/crypto/qr-transfer.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PIN = '042817';
const NOW = 1_700_000_000_000;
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
  return [...blocks, ...slashes].join('\n');
}

function sliceBetween(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  const to = text.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `missing markers ${start}`);
  return text.slice(from, to + end.length);
}

function assertCleanCopy(text: string, label: string): void {
  assert.strictEqual(text.includes('\u2014'), false, `${label} contains an em dash`);
  assert.strictEqual(text.includes(RETIRED_BRAND), false, `${label} names a retired brand`);
  assert.strictEqual(/\([^()\n]*\(/.test(text), false, `${label} has stacked parentheticals`);
  assert.strictEqual(/\)[ \t]*\(/.test(text), false, `${label} has stacked parentheticals`);
  assert.strictEqual(text.includes('Alan Woodyard'), true, `${label} must credit Alan Woodyard`);
  for (const word of BANNED) {
    const pattern = new RegExp(`\\b${word.replace(/-/g, '\\-')}\\b`, 'i');
    assert.strictEqual(pattern.test(text), false, `${label} contains banned word ${word}`);
  }
}

function seedVault(): SessionVault {
  const vault = new SessionVault();
  vault.setDeploymentMode('local');
  vault.registerProfile({
    profileId: 'brand-alpha',
    name: 'Brand Alpha',
    mastodon: { token: 'secret-masto-token-alpha', instance: 'https://mastodon.social' },
    atproto: { handle: 'alpha.bsky.social', password: 'secret-app-password' },
    nostr: { nsec: 'nsec1examplekeyvalue000000000000000000000000000000000000', pubkey: 'abc123' },
    matrix: { token: 'secret-matrix-token', homeserver: 'https://matrix.org', roomId: '!room:matrix.org' },
  });
  vault.setColumnLayout([
    { id: 'bsky_pub', label: 'Bluesky', protocol: 'ATProto', badge: 'badge-bsky', query: 'bsky.app', account: '' },
    { id: 'nostr_relay', label: 'Damus', protocol: 'Nostr', sub: 'wss://relay.damus.io' },
  ]);
  return vault;
}

function fingerprint(vault: SessionVault): string {
  return JSON.stringify(vault.captureDeviceSnapshot());
}

async function expectRejected(vault: SessionVault, run: () => Promise<unknown>, code: string): Promise<void> {
  const before = fingerprint(vault);
  const applies = vault.applyDeviceSnapshot;
  let calls = 0;
  vault.applyDeviceSnapshot = (snapshot) => {
    calls += 1;
    return applies.call(vault, snapshot);
  };
  try {
    await assert.rejects(run, (err: unknown) => {
      assert.ok(err instanceof QrTransferError, 'expected QrTransferError');
      assert.strictEqual(err.code, code);
      return true;
    });
    assert.strictEqual(calls, 0, 'failed import must not apply a snapshot');
    assert.strictEqual(fingerprint(vault), before);
  } finally {
    vault.applyDeviceSnapshot = applies;
  }
}

async function run(): Promise<void> {
  console.log('[*] Testing QR device pairing...');
  const source = seedVault();
  const envelope = await exportSessionQr(source, PIN, NOW);

  assert.strictEqual(envelope.alg, QR_TRANSFER_ALG);
  assert.strictEqual(envelope.kdf, QR_TRANSFER_KDF);
  assert.strictEqual(envelope.iterations, QR_TRANSFER_PBKDF2_ITERATIONS);
  assert.strictEqual(envelope.expiresAt, NOW + QR_TRANSFER_TTL_MS);
  assert.strictEqual(Buffer.from(envelope.iv, 'base64').length, QR_TRANSFER_IV_BYTES);
  assert.strictEqual(Buffer.from(envelope.salt, 'base64').length, QR_TRANSFER_SALT_BYTES);
  assert.strictEqual(Buffer.from(envelope.nonce, 'base64').length, QR_TRANSFER_NONCE_BYTES);
  const packed = JSON.stringify(envelope);
  assert.strictEqual(packed.includes('secret-masto-token-alpha'), false);
  assert.strictEqual(packed.includes('secret-app-password'), false);
  assert.strictEqual(packed.includes('nsec1example'), false);

  const again = await exportSessionQr(source, PIN, NOW);
  assert.notStrictEqual(again.iv, envelope.iv);
  assert.notStrictEqual(again.salt, envelope.salt);
  assert.notStrictEqual(again.nonce, envelope.nonce);
  assert.ok(QR_TRANSFER_AAD_PREFIX.startsWith('pennant-qr-v1:'));

  const target = new SessionVault();
  target.registerProfile({
    profileId: 'keep-me',
    name: 'Keep Me',
    mastodon: { token: 'stay-put', instance: 'https://example.test' },
  });
  target.setColumnLayout([{ id: 'old', label: 'Old', protocol: 'Queue' }]);
  target.setDeploymentMode('hosted');

  await expectRejected(target, () => importSessionQr(target, envelope, '000000', NOW + 1000), 'rejected');
  await expectRejected(target, () => importSessionQr(target, envelope, PIN, envelope.expiresAt), 'expired');

  const tampered = { ...envelope, ciphertext: flipCiphertext(envelope.ciphertext) };
  await expectRejected(target, () => importSessionQr(target, tampered, PIN, NOW + 1000), 'rejected');

  const shifted = { ...envelope, expiresAt: envelope.expiresAt + 60_000 };
  await expectRejected(target, () => importSessionQr(target, shifted, PIN, NOW + 1000), 'rejected');

  const swappedNonce = { ...envelope, nonce: again.nonce };
  await expectRejected(target, () => importSessionQr(target, swappedNonce, PIN, NOW + 1000), 'rejected');

  const tooFarFuture = await encryptQrPlaintext({
    v: 1,
    nonce: again.nonce,
    expiresAt: NOW + QR_TRANSFER_TTL_MS + QR_TRANSFER_MAX_CLOCK_SKEW_MS + 1000,
    deploymentMode: 'local',
    profiles: [],
    columns: [],
  }, PIN, NOW + QR_TRANSFER_TTL_MS + QR_TRANSFER_MAX_CLOCK_SKEW_MS + 1000, again.nonce);
  await expectRejected(target, () => importSessionQr(target, tooFarFuture, PIN, NOW), 'malformed');

  const mismatchedRecordNonce = await encryptQrPlaintext({
    v: 1,
    nonce: again.nonce,
    expiresAt: NOW + QR_TRANSFER_TTL_MS,
    deploymentMode: 'local',
    profiles: [],
    columns: [],
  }, PIN, NOW + QR_TRANSFER_TTL_MS, envelope.nonce);
  await expectRejected(target, () => importSessionQr(target, mismatchedRecordNonce, PIN, NOW + 1000), 'malformed');

  const badUrlSchema = await encryptQrPlaintext({
    v: 1,
    nonce: again.nonce,
    expiresAt: NOW + QR_TRANSFER_TTL_MS,
    deploymentMode: 'local',
    profiles: [{ profileId: 'bad-url', mastodon: { token: 'tok', instance: 'javascript:alert(1)' } }],
    columns: [],
  }, PIN, NOW + QR_TRANSFER_TTL_MS, again.nonce);
  await expectRejected(target, () => importSessionQr(target, badUrlSchema, PIN, NOW + 1000), 'malformed');

  const badControlHeader = await encryptQrPlaintext({
    v: 1,
    nonce: again.nonce,
    expiresAt: NOW + QR_TRANSFER_TTL_MS,
    deploymentMode: 'local',
    profiles: [{ profileId: 'bad-hdr', customHeaders: { 'X-Test': 'ok\r\nInjected: 1' } }],
    columns: [],
  }, PIN, NOW + QR_TRANSFER_TTL_MS, again.nonce);
  await expectRejected(target, () => importSessionQr(target, badControlHeader, PIN, NOW + 1000), 'malformed');

  const badSchema = await encryptQrPlaintext({
    v: 1,
    expiresAt: NOW + QR_TRANSFER_TTL_MS,
    deploymentMode: 'local',
    profiles: [{ profileId: 'brand-alpha', extra: true }],
    columns: [],
  }, PIN, NOW + QR_TRANSFER_TTL_MS);
  await expectRejected(target, () => importSessionQr(target, badSchema, PIN, NOW + 1000), 'malformed');

  await expectRejected(target, () => importSessionQr(target, { ...envelope, note: 'x' }, PIN, NOW + 1000), 'malformed');
  await assert.rejects(() => exportSessionQr(source, '12345', NOW), (err: unknown) => {
    assert.ok(err instanceof QrTransferError);
    assert.strictEqual(err.code, 'malformed');
    assert.strictEqual(err.message, 'Pairing PIN must be 6 digits');
    return true;
  });

  assert.strictEqual(target.getInternalCredentials('keep-me')?.mastodon?.token, 'stay-put');
  assert.strictEqual(target.getColumnLayout()[0].id, 'old');
  assert.strictEqual(target.getDeploymentMode(), 'hosted');

  const imported = await importSessionQr(target, envelope, PIN, NOW + QR_TRANSFER_TTL_MS - 1);
  assert.strictEqual(imported.profiles.length, 1);

  // Replay of the same valid envelope must be rejected
  await expectRejected(target, () => importSessionQr(target, envelope, PIN, NOW + QR_TRANSFER_TTL_MS - 1), 'rejected');
  clearQrReplayCache();
  assert.strictEqual(target.hasProfile('keep-me'), false);
  assert.strictEqual(target.getInternalCredentials('brand-alpha')?.mastodon?.token, 'secret-masto-token-alpha');
  assert.strictEqual(target.getInternalCredentials('brand-alpha')?.mastodon?.instance, 'https://mastodon.social');
  assert.strictEqual(target.getInternalCredentials('brand-alpha')?.atproto?.password, 'secret-app-password');
  assert.strictEqual(target.getInternalCredentials('brand-alpha')?.nostr?.nsec?.startsWith('nsec1'), true);
  assert.strictEqual(target.getInternalCredentials('brand-alpha')?.matrix?.token, 'secret-matrix-token');
  assert.strictEqual(target.getInternalCredentials('brand-alpha')?.matrix?.homeserver, 'https://matrix.org');
  assert.strictEqual(target.getInternalCredentials('brand-alpha')?.matrix?.roomId, '!room:matrix.org');
  assert.strictEqual(packed.includes('https://mastodon.social'), false);
  assert.strictEqual(packed.includes('!room:matrix.org'), false);
  assert.strictEqual(packed.includes('secret-matrix-token'), false);
  assert.deepStrictEqual(target.getColumnLayout().map((column) => column.id), ['bsky_pub', 'nostr_relay']);
  assert.strictEqual(target.getDeploymentMode(), 'local');
  assert.strictEqual(JSON.stringify(target.listPublicProfiles()).includes('secret-masto-token-alpha'), false);

  const transferSource = fs.readFileSync(path.join(ROOT, 'packages/core/src/crypto/qr-transfer.ts'), 'utf8');
  const hoist = fs.readFileSync(path.join(ROOT, 'apps/hoist-web/index.html'), 'utf8');
  const dist = fs.readFileSync(path.join(ROOT, 'apps/hoist-web/dist/index.html'), 'utf8');
  const composer = fs.readFileSync(path.join(ROOT, 'apps/hoist-web/src/components/composer/Composer.svelte'), 'utf8');
  const pkg = fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8');
  assert.ok(pkg.includes('node test/qr-transfer.test.ts'));
  assert.strictEqual(transferSource.includes('console.log'), false);
  assert.strictEqual(transferSource.includes('console.info'), false);
  assert.strictEqual(transferSource.includes('console.debug'), false);
  for (const html of [hoist, dist]) {
    const modal = sliceBetween(html, '<!-- qr-sync-start -->', '<!-- qr-sync-end -->');
    const qrBuild = sliceBetween(html, 'function qrProfilesFromDeck()', 'function qrCurrentSnapshot()');
    assert.ok(qrBuild.includes('acct.instanceUrl'));
    assert.ok(qrBuild.includes('acct.roomId'));
    assert.strictEqual(qrBuild.includes('console.log'), false);
    assert.ok(modal.includes('Sync Device via QR'));
    assert.ok(modal.includes(QR_TRANSFER_ALG));
    assert.ok(modal.includes(QR_TRANSFER_KDF));
    assert.ok(modal.includes(String(QR_TRANSFER_TTL_MS)));
    assert.ok(modal.includes(String(QR_TRANSFER_PBKDF2_ITERATIONS)));
    assert.ok(modal.includes(QR_TRANSFER_AAD_PREFIX));
    assertCleanCopy(sliceBetween(html, '<!-- qr-sync-copy-start -->', '<!-- qr-sync-copy-end -->'), 'qr sync modal');
  }
  const composerModal = sliceBetween(composer, '<!-- qr-sync-start -->', '<!-- qr-sync-end -->');
  assert.ok(composerModal.includes('Sync Device via QR'));
  assert.ok(composer.includes('qr-transfer.ts'));
  assertCleanCopy(sliceBetween(composer, '<!-- qr-sync-copy-start -->', '<!-- qr-sync-copy-end -->'), 'composer qr sync');
  assertCleanCopy(commentText(transferSource), 'qr-transfer');

  assert.strictEqual(qrTransferSecondsLeft(NOW + QR_TRANSFER_TTL_MS, NOW), 60);
  assert.strictEqual(qrTransferSecondsLeft(envelope.expiresAt, envelope.expiresAt), 0);
  assert.strictEqual(qrTransferSecondsLeft(envelope.expiresAt, envelope.expiresAt - 1), 1);
  const svg = renderPairingQrSvg('PENNANT');
  assert.strictEqual(renderPairingQrSvg('PENNANT'), svg);
  assert.notStrictEqual(renderPairingQrSvg('PENNANT!'), svg);
  assert.ok(svg.startsWith('<svg '));
  assert.ok(svg.includes('viewBox="0 0 29 29"'));
  assert.ok(svg.includes('shape-rendering="crispEdges"'));
  assert.ok(svg.includes('fill="#000000"'));
  assert.ok(svg.includes('fill="#ffffff"'));
  assert.ok(svg.includes('M4 4h7v1h-7z'));
  assert.ok(svg.includes('M18 4h7v1h-7z'));
  assert.ok(svg.includes('M4 18h7v1h-7z'));
  assert.strictEqual(svg.includes('http'), false);
  assert.strictEqual(svg.includes('PENNANT'), false);
  const sealedSvg = renderPairingQrSvg(packed);
  assert.strictEqual(sealedSvg.includes('secret-masto-token-alpha'), false);
  assert.strictEqual(sealedSvg.includes('secret-app-password'), false);
  assert.strictEqual(sealedSvg.includes('secret-matrix-token'), false);
  assert.strictEqual(sealedSvg.includes('nsec1example'), false);
  assert.strictEqual(sealedSvg.includes('https://mastodon.social'), false);
  assert.strictEqual(sealedSvg.includes('!room:matrix.org'), false);
  assert.throws(() => renderPairingQrSvg(''), (err: unknown) => {
    assert.ok(err instanceof QrTransferError);
    return true;
  });
  assert.throws(() => renderPairingQrSvg('Q'.repeat(4000)), (err: unknown) => {
    assert.ok(err instanceof QrTransferError);
    assert.strictEqual(err.message, 'Pairing payload is too large for a QR code');
    return true;
  });

  const landingHeaders = fs.readFileSync(path.join(ROOT, 'sites/pennant-landing/dist/_headers'), 'utf8');
  const hoistHeaders = fs.readFileSync(path.join(ROOT, 'apps/hoist-web/dist/_headers'), 'utf8');
  const landingPage = fs.readFileSync(path.join(ROOT, 'sites/pennant-landing/dist/index.html'), 'utf8');
  assert.ok(landingPage.includes('Layline Digital'));
  assert.strictEqual(landingPage.includes(RETIRED_BRAND), false);
  for (const headers of [landingHeaders, hoistHeaders]) {
    assert.ok(headers.includes('X-Content-Type-Options: nosniff'));
    assert.ok(headers.includes('X-Frame-Options: DENY'));
    assert.ok(headers.includes('Referrer-Policy: same-origin'));
    assert.ok(headers.includes('Content-Security-Policy:'));
    assert.ok(headers.includes("style-src 'self' 'unsafe-inline'"));
    assert.ok(headers.includes('wss:'));
    assert.ok(headers.includes('ws:'));
    assert.ok(headers.includes('Alan Woodyard'));
    assertCleanCopy(headers, 'security headers');
  }
  assert.ok(landingHeaders.includes('/.well-known/nostr.json'));
  assert.ok(hoistHeaders.includes('camera=(self)'));

  for (const html of [hoist, dist]) {
    assert.ok(html.includes('BarcodeDetector'));
    assert.ok(html.includes('Envelope Spec (AES-256-GCM / PBKDF2-SHA256)'));
    assert.ok(html.includes('id="qr-countdown"'));
    assert.ok(html.includes('/* pennant-qr-svg-start */'));
    assert.strictEqual(html.includes('api.qrserver.com'), false);
    assert.strictEqual(html.includes('chart.googleapis.com'), false);
    const blockStart = html.indexOf('/* pennant-qr-svg-start */');
    const blockEnd = html.indexOf('/* pennant-qr-svg-end */');
    const browserQr = new Function(`${html.slice(blockStart, blockEnd)}\nreturn pennantQrSvg;`)();
    assert.strictEqual(browserQr('PENNANT'), svg);
    assert.strictEqual(browserQr('A'.repeat(80)), renderPairingQrSvg('A'.repeat(80)));
  }
  assert.ok(composer.includes('BarcodeDetector'));
  assert.ok(composer.includes('renderPairingQrSvg'));
  assert.ok(composerModal.includes('Envelope Spec (AES-256-GCM / PBKDF2-SHA256)'));
  assert.ok(composerModal.includes('60000'));

  console.log('[+] PASS: QR transfer keeps the vault unchanged on bad payloads.');
}

function flipCiphertext(value: string): string {
  const bytes = Buffer.from(value, 'base64');
  bytes[0] = bytes[0] ^ 0xff;
  return bytes.toString('base64');
}

run().catch((err) => {
  console.error('[-] Test failed:', err);
  process.exit(1);
});
