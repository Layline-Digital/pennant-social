/**
 * Pennant Social v0.5.0 - Onboarding, Brand Workspaces, and Security Hardening Tests
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import {
  isPrivateOrReservedIp,
  validateDiscoveryUrl,
  safeDiscoveryFetch,
  validateNostrRelayUrl,
  escapeHtmlText,
  redactSecrets,
  MAX_DISCOVERY_BYTES,
} from '../packages/core/src/security/ssrf-guard.ts';
import {
  generatePkcePair,
  generateOAuthState,
  verifyOAuthState,
  startLoopbackOAuthListener,
} from '../packages/core/src/security/oauth-pkce.ts';
import {
  encryptBackupAes256Gcm,
  decryptBackupAes256Gcm,
  redactProfileForExport,
} from '../packages/core/src/security/encrypted-backup.ts';
import {
  checkMixedBrands,
  createDefaultWorkspaceState,
  resolveActiveWorkspace,
} from '../packages/core/src/onboarding/brand-workspaces.ts';
import {
  extractMastodonInstance,
  buildMastodonAppPayload,
  verifyBlueskySession,
  deriveNpubFromNsec,
  generateNostrIdentity,
  parseNip65Relays,
  parseKind0Profile,
  discoverMatrixHomeserver,
  exchangeMatrixPasswordForToken,
  formatMatrixRoomPickerItem,
  revokeAccountRemote,
  validateBatchImport,
  fetchUpdateNotice,
  MAX_BATCH_IMPORT_BYTES,
} from '../packages/core/src/onboarding/protocol-onboarding.ts';
import { BroadcastDaemon, formatLivePostUrl } from '../packages/core/src/queue/broadcast-daemon.ts';
import { SessionVault } from '../packages/core/src/crypto/session-vault.ts';
import {
  COMPOSER_CHECKOUT_OFFERS,
  ComposerStateMachine,
} from '../apps/hoist-web/src/components/composer/composer-state.ts';
import {
  PUSH_APNS_TOPICS,
  PUSH_RATE_LIMIT,
  createDefaultPushPreferences,
  unsubscribePushAnnouncements,
  updatePushAnnouncementPreferences,
} from '../packages/core/src/notifications/push-announcements.ts';
import { validateApiCsrf, isValidLoopbackHost } from '../pennant-launcher.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function testSsrfGuard(): Promise<void> {
  // Reserved IP blocking
  for (const ip of [
    '127.0.0.1',
    '127.255.255.254',
    '10.0.0.1',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.10',
    '169.254.169.254',
    '::1',
    'fc00::1',
    'fd12:3456:789a::1',
    'fe80::1',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
  ]) {
    assert.strictEqual(isPrivateOrReservedIp(ip), true, `Expected ${ip} to be blocked`);
  }
  assert.strictEqual(isPrivateOrReservedIp('93.184.216.34'), false);
  assert.strictEqual(isPrivateOrReservedIp('2606:2800:220:1:248:1893:25c8:1946'), false);

  // Protocol & literal checks
  assert.throws(() => validateDiscoveryUrl('http://example.com/.well-known/matrix/client'), /https:\/\//);
  assert.throws(() => validateDiscoveryUrl('https://127.0.0.1/api'), /reserved IP/);
  assert.throws(() => validateDiscoveryUrl('https://169.254.169.254/latest/meta-data'), /reserved IP/);
  assert.throws(() => validateDiscoveryUrl('https://localhost/test'), /loopback/);
  assert.throws(() => validateDiscoveryUrl('https://user:pass@example.com/'), /embedded credentials/);

  // DNS resolution block
  await assert.rejects(
    safeDiscoveryFetch('https://rebind.example.com/.well-known/matrix/client', {
      lookupImpl: async () => [{ address: '10.0.0.5', family: 4 }],
      fetchImpl: async () => {
        throw new Error('fetch must not be called');
      },
    }),
    /DNS resolution/,
  );

  // Redirect re-validation block
  await assert.rejects(
    safeDiscoveryFetch('https://public.example.com/start', {
      lookupImpl: async (host) => host === 'public.example.com'
        ? [{ address: '93.184.216.34', family: 4 }]
        : [{ address: '192.168.1.50', family: 4 }],
      fetchImpl: async () => new Response('', {
        status: 302,
        headers: { Location: 'https://internal.example.com/secret' },
      }),
    }),
    /DNS resolution/,
  );

  // 64 KiB body cap
  await assert.rejects(
    safeDiscoveryFetch('https://big.example.com/data', {
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: async () => new Response('x'.repeat(MAX_DISCOVERY_BYTES + 10), {
        status: 200,
        headers: { 'Content-Type': 'text/plain' },
      }),
    }),
    /byte limit/,
  );

  // Timeout check
  await assert.rejects(
    safeDiscoveryFetch('https://slow.example.com/data', {
      timeoutMs: 30,
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        });
      }),
    }),
    /timed out/,
  );
}

async function testPkceAndLoopbackListener(): Promise<void> {
  const pkce = generatePkcePair();
  assert.strictEqual(pkce.codeChallengeMethod, 'S256');
  const expectedChallenge = crypto.createHash('sha256').update(pkce.codeVerifier, 'ascii').digest('base64url');
  assert.strictEqual(pkce.codeChallenge, expectedChallenge);

  const state = generateOAuthState();
  assert.strictEqual(verifyOAuthState(state, state), true);
  assert.strictEqual(verifyOAuthState(state, `${state}x`), false);
  assert.strictEqual(verifyOAuthState(state, ''), false);

  // Valid single-use callback bound strictly to 127.0.0.1
  const listener = await startLoopbackOAuthListener({ expectedState: state, ttlMs: 5000 });
  assert.ok(listener.callbackUrl.startsWith('http://127.0.0.1:'));
  const cbResp = await fetch(`${listener.callbackUrl}?code=abc123&state=${encodeURIComponent(state)}`);
  assert.strictEqual(cbResp.status, 200);
  const result = await listener.waitForCallback();
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.code, 'abc123');

  // Bad state rejected
  const badListener = await startLoopbackOAuthListener({ expectedState: state, ttlMs: 5000 });
  const badResp = await fetch(`${badListener.callbackUrl}?code=abc123&state=wrong-state`);
  assert.strictEqual(badResp.status, 403);
  const badResult = await badListener.waitForCallback();
  assert.strictEqual(badResult.ok, false);
}

async function testNostrWssAndIdentity(): Promise<void> {
  assert.strictEqual(validateNostrRelayUrl('wss://relay.damus.io').valid, true);
  assert.strictEqual(validateNostrRelayUrl('ws://relay.damus.io').valid, false);
  assert.strictEqual(validateNostrRelayUrl('ws://127.0.0.1:7777').valid, false);
  assert.strictEqual(validateNostrRelayUrl('ws://127.0.0.1:7777', { allowInsecureLocalWs: true }).valid, true);
  assert.strictEqual(validateNostrRelayUrl('ws://evil.example:7777', { allowInsecureLocalWs: true }).valid, false);

  const id = generateNostrIdentity();
  assert.ok(id.nsec.startsWith('nsec1'));
  assert.ok(id.npub.startsWith('npub1'));
  assert.strictEqual(id.pubkeyHex.length, 64);

  const derived = deriveNpubFromNsec(id.nsec);
  assert.strictEqual(derived.ok, true);
  assert.strictEqual(derived.npub, id.npub);
  assert.strictEqual(derived.pubkeyHex, id.pubkeyHex);

  const relays = parseNip65Relays({
    kind: 10002,
    tags: [
      ['r', 'wss://relay.damus.io'],
      ['r', 'ws://insecure.example'],
      ['r', 'wss://nos.lol'],
    ],
  });
  assert.deepStrictEqual(relays, ['wss://relay.damus.io/', 'wss://nos.lol/']);

  const kind0 = parseKind0Profile({
    kind: 0,
    content: JSON.stringify({ name: '<b>Alice</b>', display_name: 'Alice "A"', picture: 'https://example.com/a.png' }),
  });
  assert.strictEqual(kind0.name, '&lt;b&gt;Alice&lt;/b&gt;');
  assert.strictEqual(kind0.displayName, 'Alice &quot;A&quot;');
}

async function testMatrixDiscoveryAndE2ee(): Promise<void> {
  const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
  const discovered = await discoverMatrixHomeserver('@alice:example.org', async () => new Response(
    JSON.stringify({ 'm.homeserver': { base_url: 'https://matrix.example.org' } }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  ), publicLookup);
  assert.strictEqual(discovered.ok, true);
  assert.strictEqual(discovered.homeserver, 'https://matrix.example.org');
  const pw = 'super-secret-matrix-pw';
  const login = await exchangeMatrixPasswordForToken(
    'https://matrix.example.org',
    '@alice:example.org',
    pw,
    async (_url, init) => {
      const body = JSON.parse(String(init?.body || '{}')) as { initial_device_display_name?: string };
      assert.strictEqual(body.initial_device_display_name, 'Pennant Social');
      return new Response(JSON.stringify({
        access_token: 'syt_test_token_123456',
        user_id: '@alice:example.org',
        device_id: 'DEV1',
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  );
  assert.strictEqual(login.ok, true);
  assert.strictEqual(login.deviceName, 'Pennant Social');
  assert.strictEqual(JSON.stringify(login).includes(pw), false, 'Password must never be returned');

  const redacted = redactSecrets('Failed with syt_secret_token_987654 and Bearer mytoken123 and abcd-efgh-ijkl-mnop');
  assert.strictEqual(redacted.includes('syt_secret_token_987654'), false);
  assert.strictEqual(redacted.includes('mytoken123'), false);
  assert.strictEqual(redacted.includes('abcd-efgh-ijkl-mnop'), false);

  const e2eeRoom = formatMatrixRoomPickerItem({
    roomId: '!secret:example.org',
    name: '<script>alert(1)</script> Ops',
    canonicalAlias: '#ops:example.org',
    hasEncryption: true,
    canPost: false,
  });
  assert.strictEqual(e2eeRoom.displayLabel, '#ops:example.org');
  assert.strictEqual(e2eeRoom.hasEncryption, true);
  assert.ok(e2eeRoom.encryptionWarning?.includes('E2EE'));
  assert.strictEqual(e2eeRoom.canPost, false);

  const escapedRoom = formatMatrixRoomPickerItem({
    roomId: '!abc:example.org',
    name: '<b>Team</b>',
    hasEncryption: false,
  });
  assert.strictEqual(escapedRoom.escapedLabel, '&lt;b&gt;Team&lt;/b&gt;');
  assert.strictEqual(escapedRoom.displayLabel.includes('!abc'), false);
}

async function testCsrfAndOriginDefense(): Promise<void> {
  assert.strictEqual(isValidLoopbackHost('127.0.0.1:7420', 7420), true);
  assert.strictEqual(isValidLoopbackHost('localhost:7420', 7420), true);
  assert.strictEqual(isValidLoopbackHost('evil.example:7420', 7420), false);

  assert.strictEqual(validateApiCsrf({ headers: { host: 'evil.example:7420' } }, 7420).ok, false);
  assert.strictEqual(validateApiCsrf({ headers: { host: '127.0.0.1:7420', origin: 'https://evil.example' } }, 7420).ok, false);
  assert.strictEqual(validateApiCsrf({ headers: { host: '127.0.0.1:7420', 'sec-fetch-site': 'cross-site' } }, 7420).ok, false);
  assert.strictEqual(validateApiCsrf({
    headers: { host: '127.0.0.1:7420', 'x-pennant-token': 'wrong' },
  }, 7420, { expectedToken: 'right' }).ok, false);
  assert.strictEqual(validateApiCsrf({
    headers: { host: '127.0.0.1:7420' },
  }, 7420, { expectedToken: 'right', requireToken: true }).ok, false);
  assert.strictEqual(validateApiCsrf({
    headers: { host: '127.0.0.1:7420', 'x-pennant-token': 'right', origin: 'http://127.0.0.1:7420' },
  }, 7420, { expectedToken: 'right', requireToken: true }).ok, true);
}

async function testBatchImportAndBackup(): Promise<void> {
  const jsonInput = JSON.stringify([
    { protocol: 'bluesky', handle: 'alice.bsky.social', displayName: '<img src=x onerror=alert(1)>' },
    { protocol: 'bluesky', handle: 'existing.bsky.social' },
    { protocol: 'unknown', handle: 'bad' },
    { protocol: 'nostr', handle: 'bob', relay: 'ws://insecure.example' },
  ]);
  const preview = validateBatchImport(jsonInput, 'json', ['existing.bsky.social']);
  assert.strictEqual(preview.ok, true);
  assert.strictEqual(preview.counts.new, 1);
  assert.strictEqual(preview.counts.duplicate, 1);
  assert.strictEqual(preview.counts.invalid, 2);
  assert.strictEqual(preview.rows[0].displayName.includes('<img'), false);
  assert.ok(preview.rows[0].displayName.includes('&lt;img'));

  const tooBig = validateBatchImport('a'.repeat(MAX_BATCH_IMPORT_BYTES + 1), 'json');
  assert.strictEqual(tooBig.ok, false);

  const csvPreview = validateBatchImport(
    'protocol,handle,displayName\nmastodon,@carol@social.example,Carol\nbluesky,existing.bsky.social,Existing',
    'csv',
    ['existing.bsky.social'],
  );
  assert.strictEqual(csvPreview.counts.new, 1);
  assert.strictEqual(csvPreview.counts.duplicate, 1);

  // AES-256-GCM encrypted backup round-trip
  const secretData = { profiles: [{ profileId: 'alice', token: 'top-secret-token' }] };
  const envelope = encryptBackupAes256Gcm(secretData, 'correct-horse-battery');
  assert.strictEqual(envelope.cipher, 'aes-256-gcm');
  assert.strictEqual(JSON.stringify(envelope).includes('top-secret-token'), false);
  const decrypted = decryptBackupAes256Gcm<typeof secretData>(envelope, 'correct-horse-battery');
  assert.deepStrictEqual(decrypted, secretData);
  assert.throws(() => decryptBackupAes256Gcm(envelope, 'wrong-passphrase'), /decryption failed/);

  // Redacted export default
  const redacted = redactProfileForExport({
    profileId: 'alice',
    atproto: { handle: 'alice.bsky.social', password: 'abcd-efgh-ijkl-mnop' },
  });
  assert.strictEqual(JSON.stringify(redacted).includes('abcd-efgh-ijkl-mnop'), false);
  assert.strictEqual(redacted.redacted, true);
}

async function testPartialSuccessRetryAndLiveUrls(): Promise<void> {
  const dbPath = path.join(os.tmpdir(), `pennant-v050-retry-${Date.now()}.db`);
  const db = new Database(dbPath);
  const vault = new SessionVault();
  vault.registerProfile({
    profileId: 'alpha',
    atproto: { handle: 'alpha.bsky.social', accessJwt: 'jwt-ok', did: 'did:plc:alpha' },
    mastodon: { instance: 'https://social.example', token: 'masto-ok' },
  });

  let bskyCalls = 0;
  let mastoCalls = 0;
  let failMasto = true;

  const daemon = new BroadcastDaemon({
    db,
    sessionVault: vault,
    maxRetries: 1,
    fetchImpl: async (url) => {
      const target = String(url);
      if (target.includes('bsky.social')) {
        bskyCalls += 1;
        return new Response(JSON.stringify({ uri: 'at://did:plc:alpha/app.bsky.feed.post/3abc' }), { status: 200 });
      }
      if (target.includes('social.example')) {
        mastoCalls += 1;
        if (failMasto) return new Response('rate limit', { status: 429 });
        return new Response(JSON.stringify({ id: '998877' }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    },
  });

  try {
    const jobId = daemon.enqueueBroadcast({
      targets: [
        { profileId: 'alpha', protocol: 'bluesky', text: 'hello' },
        { profileId: 'alpha', protocol: 'mastodon', text: 'hello' },
      ],
    });

    const first = await daemon.dispatchJob(jobId);
    assert.strictEqual(first.finalStatus, 'partial');
    assert.strictEqual(bskyCalls, 1);
    assert.strictEqual(mastoCalls, 1);

    failMasto = false;
    const retry = await daemon.retryFailedTargets(jobId);
    assert.strictEqual(retry.finalStatus, 'dispatched');
    assert.strictEqual(bskyCalls, 1, 'Succeeded target must NOT be resent on retry-failed');
    assert.strictEqual(mastoCalls, 2, 'Failed target must be retried');

    assert.strictEqual(
      formatLivePostUrl('bluesky', 'https://bsky.social', 'at://did:plc:alpha/app.bsky.feed.post/3abc', 'alpha.bsky.social'),
      'https://bsky.app/profile/alpha.bsky.social/post/3abc',
    );
    assert.strictEqual(
      formatLivePostUrl('mastodon', 'https://social.example/api/v1/statuses', '998877', '@alpha@social.example'),
      'https://social.example/@alpha/998877',
    );
  } finally {
    daemon.close();
    db.close();
    try { fs.rmSync(dbPath, { force: true }); } catch { /* ignore cleanup lock */ }
  }
}

async function testBrandWorkspacesAndComposerPolish(): Promise<void> {
  const defaultState = createDefaultWorkspaceState(['alpha']);
  assert.strictEqual(resolveActiveWorkspace(defaultState, 'default')?.name, 'Primary Brand');

  const workspaces = [
    { id: 'brand-a', name: 'Brand A', accountIds: ['alpha'] },
    { id: 'brand-b', name: 'Brand B', accountIds: ['beta'] },
  ];
  assert.strictEqual(checkMixedBrands(['alpha'], workspaces).mixed, false);
  const mixed = checkMixedBrands(['alpha', 'beta'], workspaces);
  assert.strictEqual(mixed.mixed, true);
  assert.ok(mixed.warning?.includes('Brand A and Brand B'));

  const composer = new ComposerStateMachine({ baseText: 'Launch day' });
  composer.setWorkspaces(workspaces, 'brand-a');
  composer.addTarget({ profileId: 'alpha', protocol: 'bluesky' });
  composer.addTarget({ profileId: 'beta', protocol: 'mastodon' });
  const snap = composer.getSnapshot();
  assert.strictEqual(snap.mixedBrandCheck.mixed, true);
  assert.ok(snap.preSendSummary.includes('Brand A'));
  assert.ok(snap.preSendSummary.includes('Mixing brands'));
  assert.ok(composer.formatCopyFallbackText('bluesky').includes('Launch day'));

  // Protocol shortcuts & revoke checks
  const extracted = extractMastodonInstance('@alice@fosstodon.org');
  assert.strictEqual(extracted.ok, true);
  assert.strictEqual(extracted.instanceUrl, 'https://fosstodon.org');
  assert.strictEqual(buildMastodonAppPayload('http://127.0.0.1:9999/oauth/callback').client_name, 'Pennant Social');

  const bskyCheck = await verifyBlueskySession(
    'alice.bsky.social',
    'abcd-efgh-ijkl-mnop',
    'https://bsky.social',
    async () => new Response(JSON.stringify({ handle: 'alice.bsky.social', did: 'did:plc:123', avatar: 'https://cdn.example/a.png' }), { status: 200 }),
  );
  assert.strictEqual(bskyCheck.ok, true);
  assert.strictEqual(bskyCheck.avatar, 'https://cdn.example/a.png');

  const revoked = await revokeAccountRemote(
    {
      mastodon: { instance: 'https://social.example', token: 'masto-tok' },
      matrix: { homeserver: 'https://matrix.example', token: 'syt_tok' },
    },
    async () => new Response('{}', { status: 200 }),
  );
  assert.strictEqual(revoked.ok, true);
  assert.deepStrictEqual(revoked.revoked.sort(), ['mastodon', 'matrix']);

  // Static update check strips HTML
  assert.strictEqual(escapeHtmlText('<script>'), '&lt;script&gt;');
  const update = await fetchUpdateNotice('0.5.0', async () => new Response(
    JSON.stringify({ version: '0.5.1', notes: '<b>Bug fixes</b><script>alert(1)</script> ready.' }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  ), async () => [{ address: '93.184.216.34', family: 4 }]);
  assert.strictEqual(update.ok, true);
  assert.strictEqual(update.updateAvailable, true);
  assert.strictEqual(update.latestVersion, '0.5.1');
  assert.strictEqual(update.releaseNotes, 'Bug fixes ready.');
}

async function testUiOnboardingAndSafeMedia(): Promise<void> {
  const indexPath = path.join(REPO_ROOT, 'apps', 'hoist-web', 'index.html');
  const distPath = path.join(REPO_ROOT, 'apps', 'hoist-web', 'dist', 'index.html');
  for (const filePath of [indexPath, distPath]) {
    const html = fs.readFileSync(filePath, 'utf8');
    // 1. Shortcuts button never wraps
    assert.ok(html.includes('btn-shortcuts-hud') && html.includes('white-space: nowrap !important'), `${filePath}: shortcuts button must never wrap`);
    // 2. Safe Media default filter and switch
    assert.ok(html.includes('safe-media-enabled'), `${filePath}: body should default to safe-media-enabled`);
    assert.ok(html.includes('id="btn-toggle-safe-media"'), `${filePath}: missing Safe Media toggle`);
    assert.ok(html.includes('media-unauth-blur'), `${filePath}: missing unauthenticated media blur class`);
    assert.ok(html.includes('pawoo.net') && html.includes('baraag.net'), `${filePath}: missing NSFW public Mastodon guard`);
    // 3. Add Account button wired to onboarding drawer
    assert.ok(html.includes('id="btn-header-add-account"'), `${filePath}: missing + Add Account button`);
    assert.ok(html.includes('openAddAccountOnboarding'), `${filePath}: + Add Account must open onboarding drawer`);
    // 4. Batch Import Preview & protocol helper links
    assert.ok(html.includes('id="batch-import-file"'), `${filePath}: missing batch import file upload`);
    assert.ok(html.includes('id="btn-dl-import-json"') && html.includes('id="btn-dl-import-csv"'), `${filePath}: missing batch import template downloads`);
    assert.ok(html.includes('batch-preview-table'), `${filePath}: missing batch import preview table`);
    assert.ok(html.includes('https://bsky.app/settings/app-passwords'), `${filePath}: missing Bluesky app passwords helper link`);
    assert.ok(html.includes('Matrix SSO / Room Picker'), `${filePath}: missing Matrix SSO/room picker note`);
    assert.ok(html.includes('Nostr Relay Status'), `${filePath}: missing Nostr relay status note`);
    // 5. Composer pre-send summary directly above Transmit button
    const summaryIdx = html.indexOf('id="composer-pre-send-summary"');
    const submitIdx = html.indexOf('id="btn-submit-broadcast"');
    assert.ok(summaryIdx > 0 && submitIdx > summaryIdx, `${filePath}: pre-send summary must render above Transmit button`);
    // 6. Content hygiene checks
    assert.strictEqual(html.includes('alanwoodyard.photo'), false, `${filePath}: must exclude alanwoodyard.photo`);
    assert.strictEqual(html.includes('seewhatsticks.store'), false, `${filePath}: must exclude seewhatsticks.store`);
  }
  // Check composer-state pre-send summary includes per-network counts & media status
  const composer = new ComposerStateMachine({ baseText: 'Checking summary' });
  composer.addTarget({ profileId: 'alpha', protocol: 'bluesky' });
  const snap = composer.getSnapshot();
  assert.ok(snap.preSendSummary.includes('bluesky:'), 'preSendSummary should include per-network count');
  assert.ok(snap.preSendSummary.includes('Media:'), 'preSendSummary should include media/alt-text status');
}

async function testPushAnnouncementsCommsAndRevoke(): Promise<void> {
  // 1. Optional Push Announcements (Mobile/iOS): opt-in default false, zero ad tracking, clean token removal
  const initPrefs = createDefaultPushPreferences('2026-12-30T00:00:00.000Z');
  assert.strictEqual(initPrefs.releases_new_features, false);
  assert.strictEqual(initPrefs.tester_perks_feedback, false);
  assert.strictEqual(initPrefs.adTracking, false);
  assert.strictEqual(initPrefs.deviceToken, null);
  assert.deepStrictEqual(initPrefs.topics, []);

  const enabled = updatePushAnnouncementPreferences(initPrefs, {
    releases_new_features: true,
    tester_perks_feedback: false,
    deviceToken: 'apns-device-token-1234567890abcdef',
  });
  assert.strictEqual(enabled.preferences.releases_new_features, true);
  assert.strictEqual(enabled.preferences.adTracking, false);
  assert.strictEqual(enabled.preferences.deviceToken, 'apns-device-token-1234567890abcdef');
  assert.deepStrictEqual(enabled.preferences.topics, [PUSH_APNS_TOPICS.releases_new_features]);
  assert.strictEqual(enabled.workerPayload.action, 'subscribe');
  assert.strictEqual(enabled.workerPayload.rateLimit.maxPerTopicPerDay, PUSH_RATE_LIMIT.maxPerTopicPerDay);
  assert.strictEqual(enabled.workerPayload.adTracking, false);

  // Toggling off both categories cleanly removes device token and unsubscribes
  const toggledOff = updatePushAnnouncementPreferences(enabled.preferences, {
    releases_new_features: false,
    tester_perks_feedback: false,
  });
  assert.strictEqual(toggledOff.preferences.deviceToken, null);
  assert.deepStrictEqual(toggledOff.preferences.topics, []);
  assert.strictEqual(toggledOff.workerPayload.action, 'unsubscribe');
  assert.strictEqual(toggledOff.workerPayload.deviceToken, null);

  // Explicit unsubscribe removes token
  const enabledBoth = updatePushAnnouncementPreferences(initPrefs, {
    releases_new_features: true,
    tester_perks_feedback: true,
    deviceToken: 'apns-device-token-fedcba0987654321',
  });
  const unsub = unsubscribePushAnnouncements(enabledBoth.preferences);
  assert.strictEqual(unsub.removedToken, true);
  assert.strictEqual(unsub.preferences.deviceToken, null);
  assert.deepStrictEqual(unsub.preferences.topics, []);
  assert.strictEqual(unsub.workerPayload.action, 'unsubscribe');

  // 2. BroadcastDaemon.disconnectProfileWithRevoke revokes remote session before local delete
  const db = new Database(':memory:');
  try {
    const vault = new SessionVault();
    vault.registerProfile({
      profileId: 'revoke-user',
      name: 'Revoke User',
      mastodon: { instance: 'https://pennant-social.laylinedigital.com', token: 'masto-secret', clientId: 'cid', clientSecret: 'csec' },
      matrix: { homeserver: 'https://matrix.example', token: 'mat-secret', roomId: '!room:matrix.example' },
    });
    const daemon = new BroadcastDaemon({ db, sessionVault: vault });

    const calledUrls: string[] = [];
    const mockFetch = (async (input: string | URL | Request) => {
      calledUrls.push(String(input));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const result = await daemon.disconnectProfileWithRevoke('revoke-user', mockFetch);
    assert.strictEqual(result.deleted, true);
    assert.strictEqual(result.revocation.ok, true);
    assert.ok(calledUrls.some((u) => u.endsWith('/api/v1/oauth/revoke')));
    assert.ok(calledUrls.some((u) => u.endsWith('/_matrix/client/v3/logout')));
    assert.strictEqual(vault.hasProfile('revoke-user'), false);
    daemon.close();
  } finally {
    db.close();
  }

  // 3. Monthly pricing readiness & About Comms Hub in HTML + README
  const studioOffer = COMPOSER_CHECKOUT_OFFERS.find((o) => o.tier === 'pennant-studio');
  const agencyOffer = COMPOSER_CHECKOUT_OFFERS.find((o) => o.tier === 'pennant-agency');
  assert.ok(studioOffer && studioOffer.priceLabel.includes('$5/mo or $49/yr'));
  assert.ok(agencyOffer && agencyOffer.priceLabel.includes('$15/mo or $149/yr'));

  const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
  assert.ok(readme.includes('Studio ($5/mo or $49/yr)'));
  assert.ok(readme.includes('Agency ($15/mo or $149/yr'));
  assert.ok(readme.includes('v0.5.0'));

  for (const filePath of [
    path.join(REPO_ROOT, 'apps', 'hoist-web', 'index.html'),
    path.join(REPO_ROOT, 'apps', 'hoist-web', 'dist', 'index.html'),
  ]) {
    const html = fs.readFileSync(filePath, 'utf8');
    assert.ok(html.includes('id="cfg-push-releases"') && html.includes('releases_new_features'));
    assert.ok(html.includes('id="cfg-push-tester-perks"') && html.includes('tester_perks_feedback'));
    assert.ok(html.includes('id="btn-push-unsubscribe"'));
    assert.ok(html.includes('Get release notes, 1-click unsubscribe'));
    assert.ok(html.includes('pennant-social.laylinedigital.com/@pennant'));
    assert.ok(html.includes('id="link-support-feedback"'));
    assert.ok(html.includes('Studio $5/mo or $49/yr'));
    assert.ok(html.includes('Agency $15/mo or $149/yr'));
    assert.ok(html.includes('/revoke'));
    assert.strictEqual(html.includes('Meridian'), false);
  }
}

async function main(): Promise<void> {
  console.log('[*] Running Pennant Social v0.5.0 Onboarding & Security tests...');
  await testSsrfGuard();
  await testPkceAndLoopbackListener();
  await testNostrWssAndIdentity();
  await testMatrixDiscoveryAndE2ee();
  await testCsrfAndOriginDefense();
  await testBatchImportAndBackup();
  await testPartialSuccessRetryAndLiveUrls();
  await testBrandWorkspacesAndComposerPolish();
  await testUiOnboardingAndSafeMedia();
  await testPushAnnouncementsCommsAndRevoke();
  console.log('[+] PASS: All v0.5.0 onboarding, workspace, and security hardening tests passed.');
}

main().catch((err) => {
  console.error('[-] v0.5.0 test failed:', err);
  process.exit(1);
});
