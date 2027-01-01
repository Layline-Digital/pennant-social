/**
 * Pennant Social v0.6.0 - Daily-Driver Composer, Partial-Failure Recovery,
 * Signal Summary, Actionable Errors, and Security Polish Tests
 *
 * Licensed under the MIT License.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import {
  ComposerStateMachine,
  computeMediaResizeTarget,
  extractFirstLinkCard,
  formatSignalSummary,
} from '../apps/hoist-web/src/components/composer/composer-state.ts';
import {
  BroadcastDaemon,
  PENNANT_ED25519_PUBLIC_KEY_SPKI_B64,
  exportAccountConfigEnvelope,
  importAccountConfigEnvelope,
  mapActionableError,
  scanForSecretLeaks,
} from '../packages/core/src/index.ts';
import { PENNANT_ED25519_PUBLIC_KEY_SPKI_B64 as MCP_ED25519_KEY } from '../workers/pennant-mcp/src/ed25519.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function testComposerPreviewDraftsAndResize(): void {
  const composer = new ComposerStateMachine({
    targets: [
      { profileId: 'bsky-main', protocol: 'bluesky' },
      { profileId: 'masto-main', protocol: 'mastodon' },
      { profileId: 'nostr-main', protocol: 'nostr' },
      { profileId: 'matrix-main', protocol: 'matrix' },
    ],
    appendAttributionBadge: false,
  });

  composer.setBaseText('Shipping **v0.6.0** daily driver! Read https://pennant.laylinedigital.com/docs and ping @npub1vl029mgpspedva04g90vltkh6fvh240eqtv9xxl2x2z82wm2tshq3ng093');
  composer.setContentWarning('Release notes');

  const snap = composer.getSnapshot();
  assert.strictEqual(snap.previews.length, 4);

  const bsky = snap.previews.find((p) => p.protocol === 'bluesky');
  assert.ok(bsky && bsky.limit === 300);
  assert.ok(bsky.linkCard && bsky.linkCard.domain === 'pennant.laylinedigital.com');

  const masto = snap.previews.find((p) => p.protocol === 'mastodon');
  assert.ok(masto && masto.limit === 500 && masto.contentWarning === 'Release notes');

  const nostr = snap.previews.find((p) => p.protocol === 'nostr');
  assert.ok(nostr && nostr.text.includes('nostr:npub1'));

  const matrix = snap.previews.find((p) => p.protocol === 'matrix');
  assert.ok(matrix && matrix.renderedHtml?.includes('<strong>v0.6.0</strong>'));

  // One-click thread split
  composer.setBaseText('Word '.repeat(90));
  assert.strictEqual(composer.getSnapshot().validations.some((v) => v.isOverLimit), true);
  assert.strictEqual(composer.applyOneClickThreadSplit(), true);
  assert.strictEqual(composer.getSnapshot().splitThread, true);
  assert.strictEqual(composer.getSnapshot().isSubmittable, true);

  // Draft export/load & preset apply
  const draft = composer.exportDraft('Release Draft');
  assert.strictEqual(draft.title, 'Release Draft');
  composer.setBaseText('Different text');
  composer.loadDraft(draft);
  assert.ok(composer.getSnapshot().baseText.startsWith('Word '));

  composer.applyPreset({
    id: 'p1',
    name: 'Federated Only',
    targets: [{ profileId: 'masto-main', protocol: 'mastodon' }],
    createdAt: new Date().toISOString(),
  });
  assert.strictEqual(composer.getSnapshot().targets.length, 1);
  assert.strictEqual(composer.getSnapshot().targets[0].protocol, 'mastodon');

  // Media resize calculation
  const resizePlan = computeMediaResizeTarget(4000, 3000, 3 * 1024 * 1024, 'bluesky');
  assert.strictEqual(resizePlan.needsResize, true);
  assert.strictEqual(resizePlan.targetWidth, 2000);
  assert.strictEqual(resizePlan.targetHeight, 1500);

  const linkCard = extractFirstLinkCard('Check https://example.com/hello');
  assert.strictEqual(linkCard?.domain, 'example.com');
}

async function testPartialFailureRecoveryAndSignalSummary(): Promise<void> {
  const db = new Database(':memory:');
  let mastoCalls = 0;
  let bskyCalls = 0;
  const fetchImpl = (async (input: string | URL) => {
    const url = String(input);
    if (url.includes('mastodon')) {
      mastoCalls++;
      return new Response(JSON.stringify({ id: 'status-999' }), { status: 200 });
    }
    if (url.includes('createRecord')) {
      bskyCalls++;
      if (bskyCalls === 1) {
        return new Response(JSON.stringify({ error: 'Upstream timeout' }), { status: 503 });
      }
      return new Response(JSON.stringify({ uri: 'at://did:plc:abc/app.bsky.feed.post/xyz' }), { status: 200 });
    }
    return new Response('{}', { status: 200 });
  }) as unknown as typeof fetch;

  const daemon = new BroadcastDaemon({ db, fetchImpl });
  daemon.sessionVault.registerProfile({
    profileId: 'acct-1',
    name: 'Account 1',
    mastodon: { instance: 'https://mastodon.example', token: 'masto-tok' },
    atproto: { handle: 'alice.bsky.social', did: 'did:plc:abc', accessJwt: 'jwt', pdsUrl: 'https://bsky.social' },
  });

  const jobId = daemon.enqueue({
    targets: [
      { profileId: 'acct-1', protocol: 'mastodon', text: 'Hello mastodon' },
      { profileId: 'acct-1', protocol: 'bluesky', text: 'Hello bluesky' },
    ],
  });

  const first = await daemon.dispatchJob(jobId);
  assert.strictEqual(first.finalStatus, 'partial');
  assert.strictEqual(mastoCalls, 1);
  assert.strictEqual(bskyCalls, 1);

  const statesBefore = daemon.getDestinationStates(jobId);
  assert.strictEqual(statesBefore.find((s) => s.protocol === 'mastodon')?.state, 'succeeded');
  assert.strictEqual(statesBefore.find((s) => s.protocol === 'bluesky')?.state, 'failed');

  // Retry failed only must strictly skip Mastodon
  const retry = await daemon.retryFailedTargets(jobId);
  assert.strictEqual(retry.finalStatus, 'dispatched');
  assert.strictEqual(mastoCalls, 1, 'Succeeded Mastodon target must not be resent');
  assert.strictEqual(bskyCalls, 2);
  assert.ok(retry.skippedTargets?.some((t) => t.protocol === 'mastodon'));

  const statesAfter = daemon.getDestinationStates(jobId);
  const summary = formatSignalSummary(statesAfter, '2027-01-01T00:00:00.000Z');
  assert.ok(summary.includes('MASTODON'));
  assert.ok(summary.includes('BLUESKY'));
  db.close();
}

function testErrorMappingsSecretLeaksBackupAndParity(): void {
  // Error mappings
  assert.strictEqual(mapActionableError({ status: 401 }).code, '401');
  assert.strictEqual(mapActionableError({ code: 'invalid_grant' }).title, 'Session or OAuth token expired');
  assert.strictEqual(mapActionableError({ message: 'pow: difficulty 16 required' }).code, 'relay_pow');
  assert.strictEqual(mapActionableError({ status: 429 }).code, '429');

  // Secret leak detection
  assert.strictEqual(scanForSecretLeaks('Just a normal status update about sailing.').length, 0);
  const leaks = scanForSecretLeaks('Oops API_KEY=supersecretvalue123 and Bearer abcdefghijklmnopqrstuvwxyz123456');
  assert.ok(leaks.length >= 2);
  assert.ok(scanForSecretLeaks('My key is nsec1vl029mgpspedva04g90vltkh6fvh240eqtv9xxl2x2z82wm2tshq3ng093').length >= 1);

  // Encrypted local account-config export/import
  const envelope = exportAccountConfigEnvelope(
    {
      profiles: [{ profileId: 'p1', bus: 'bluesky', handle: 'alice.bsky.social' }],
      presets: [{ id: 'pr1', name: 'All', targets: ['bluesky', 'mastodon'] }],
      columns: [{ id: 'c1', protocol: 'ATProto' }],
    },
    'correct-horse-battery-staple',
  );
  const restored = importAccountConfigEnvelope(envelope, 'correct-horse-battery-staple');
  assert.strictEqual(restored.profiles.length, 1);
  assert.strictEqual(restored.presets?.length, 1);
  assert.strictEqual(restored.columns?.length, 1);

  // Ed25519 SPKI parity across verifiers
  assert.strictEqual(
    PENNANT_ED25519_PUBLIC_KEY_SPKI_B64,
    'MCowBQYDK2VwAyEA/4YFtZOFJLWSO93WtNR+d4JPHgybudzvzezLvJ5wHDQ=',
  );
  assert.strictEqual(PENNANT_ED25519_PUBLIC_KEY_SPKI_B64, MCP_ED25519_KEY);

  // Web HTML parity checks
  for (const rel of ['apps/hoist-web/index.html', 'apps/hoist-web/dist/index.html']) {
    const html = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    for (const marker of [
      'id="network-preview-panel"',
      'id="btn-one-click-split-thread"',
      'id="drafts-empty-state"',
      'id="signal-pennant-strip"',
      'id="btn-retry-failed-only"',
      'id="btn-copy-signal-summary"',
      'id="btn-download-signal-card"',
      'id="toggle-dry-run-preview"',
      'id="secret-leak-warning"',
      'id="btn-toggle-theme"',
      'id="credential-storage-indicator"',
      'prefers-reduced-motion: reduce',
    ]) {
      assert.ok(html.includes(marker), `${rel} missing ${marker}`);
    }
  }
}

async function main(): Promise<void> {
  console.log('[*] Running Pennant Social v0.6.0 Daily-Driver tests...');
  testComposerPreviewDraftsAndResize();
  await testPartialFailureRecoveryAndSignalSummary();
  testErrorMappingsSecretLeaksBackupAndParity();
  console.log('[+] PASS: All v0.6.0 daily-driver, preview, recovery, signal card, and security tests passed.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
