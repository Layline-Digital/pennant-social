/**
 * Composer attribution: default on, Settings opt-out, and per-post removal.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import assert from 'node:assert';
import {
  ComposerStateMachine,
  detectFacets,
  renderMatrixHtml,
} from '../apps/hoist-web/src/components/composer/composer-state.ts';
import {
  PENNANT_IDENTITY,
  attributionLine,
  evaluateProtocolText,
} from '../packages/core/src/attribution/protocol-badge.ts';
import {
  PreferencesStore,
  createMemoryStorage,
} from '../packages/core/src/settings/preferences.ts';

async function main() {
  console.log('[*] Testing default-on attribution for a free single-account draft...');
  const storage = createMemoryStorage();
  const settings = new PreferencesStore(storage, { tier: 'free', accountCount: 1 });
  assert.strictEqual(settings.load().appendAttributionBadge, true);

  const composer = new ComposerStateMachine({
    appendAttributionBadge: settings.load().appendAttributionBadge,
    baseText: 'Hello fleet',
    targets: [
      { profileId: 'solo', protocol: 'bluesky' },
      { profileId: 'solo', protocol: 'mastodon' },
      { profileId: 'solo', protocol: 'nostr' },
      { profileId: 'solo', protocol: 'matrix' },
      { profileId: 'solo', protocol: 'x' },
    ],
  });

  let snap = composer.getSnapshot();
  assert.strictEqual(snap.appendAttributionBadge, true);
  assert.strictEqual(snap.attributionIncluded, true);
  assert.strictEqual(snap.attributionDismissed, false);
  assert.strictEqual(snap.attributionLabel, 'Posted using @Pennant');
  assert.strictEqual(snap.attributionAuthor, 'Alan Woodyard');
  assert.strictEqual(snap.attributionAuthor.includes('Meridian'), false);

  const byProtocol = Object.fromEntries(snap.validations.map((item) => [item.protocol, item]));
  assert.ok(byProtocol.bluesky.effectiveText.endsWith(attributionLine('bluesky')));
  assert.ok(byProtocol.mastodon.effectiveText.includes('@pennant@social.pennant.laylinedigital.com'));
  assert.ok(byProtocol.nostr.effectiveText.includes(`nostr:${PENNANT_IDENTITY.nostr.npub}`));
  assert.strictEqual(byProtocol.nostr.effectiveText.includes('@npub'), false);
  assert.ok(byProtocol.matrix.effectiveText.includes('@pennant:laylinedigital.com'));
  assert.ok(byProtocol.matrix.renderedHtml?.includes('https://matrix.to/#/@pennant:laylinedigital.com'));
  assert.ok(byProtocol.x.effectiveText.endsWith(attributionLine('x')));
  assert.ok(byProtocol.x.effectiveText.includes('@pennant'));
  assert.strictEqual(byProtocol.x.limit, 280);

  const mention = detectFacets(byProtocol.bluesky.effectiveText)
    .find((facet) => facet.features[0].$type === 'app.bsky.richtext.facet#mention');
  assert.ok(mention);
  assert.ok(mention.features[0].did?.includes('pennant.laylinedigital.com'));
  const html = renderMatrixHtml(byProtocol.matrix.effectiveText);
  assert.ok(html.includes('href="https://matrix.to/#/@pennant:laylinedigital.com"'));
  assert.ok(html.includes('Alan Woodyard'));
  console.log('[+] PASS: New posts include the badge and each network gets its own Pennant handle');

  console.log('[*] Testing per-post removal without changing Settings...');
  const nearBluesky = 'B'.repeat(280);
  composer.setBaseText(nearBluesky);
  snap = composer.getSnapshot();
  const beforeDismiss = snap.validations.find((item) => item.protocol === 'bluesky');
  assert.ok(beforeDismiss);
  assert.strictEqual(beforeDismiss.isOverLimit, true, 'Footer must push a 280 grapheme Bluesky draft over 300');
  assert.ok(beforeDismiss.effectiveText.startsWith(nearBluesky));
  assert.ok(beforeDismiss.effectiveText.endsWith(attributionLine('bluesky')));

  composer.dismissAttribution();
  snap = composer.getSnapshot();
  assert.strictEqual(snap.attributionDismissed, true);
  assert.strictEqual(snap.attributionIncluded, false);
  assert.strictEqual(snap.appendAttributionBadge, true);
  const afterDismiss = snap.validations.find((item) => item.protocol === 'bluesky');
  assert.strictEqual(afterDismiss?.effectiveText, nearBluesky);
  assert.strictEqual(afterDismiss?.isOverLimit, false);
  assert.strictEqual(settings.load().appendAttributionBadge, true);

  const payloads = composer.getBroadcastPayloads();
  assert.ok(payloads.every((payload) => payload.posts.every((post) => post.text === nearBluesky)));
  console.log('[+] PASS: Removing the badge on one draft leaves the saved setting on');

  console.log('[*] Testing a global opt-out on the next post...');
  settings.setAppendAttributionBadge(false);
  assert.strictEqual(settings.load().appendAttributionBadge, false);
  const optedOut = new ComposerStateMachine({
    appendAttributionBadge: settings.load().appendAttributionBadge,
    baseText: 'Plain copy',
    targets: [{ profileId: 'solo', protocol: 'mastodon' }],
  });
  const optedSnap = optedOut.getSnapshot();
  assert.strictEqual(optedSnap.appendAttributionBadge, false);
  assert.strictEqual(optedSnap.attributionIncluded, false);
  assert.strictEqual(optedSnap.validations[0].effectiveText, 'Plain copy');
  optedOut.dismissAttribution();
  assert.strictEqual(settings.load().appendAttributionBadge, false);
  assert.strictEqual(optedOut.getSnapshot().validations[0].effectiveText, 'Plain copy');
  console.log('[+] PASS: Settings opt-out keeps the footer off new posts');

  console.log('[*] Testing limit guardrails for Mastodon, Nostr, Matrix, and X...');
  for (const protocol of ['mastodon', 'nostr', 'matrix', 'x'] as const) {
    const probe = evaluateProtocolText('C'.repeat(NETWORK_ROOM(protocol)), protocol, true);
    assert.strictEqual(probe.isOverLimit, false);
    const over = evaluateProtocolText(`${'C'.repeat(NETWORK_ROOM(protocol))}C`, protocol, true);
    assert.strictEqual(over.isOverLimit, true);
    assert.ok(over.length > over.limit);
    assert.strictEqual(over.text.includes('Alan Woodyard'), true);
  }
  console.log('[+] PASS: Each network reports overflow without trimming the draft');
}

function NETWORK_ROOM(protocol: 'mastodon' | 'nostr' | 'matrix' | 'x'): number {
  const sample = evaluateProtocolText('A', protocol, true);
  const bare = evaluateProtocolText('A', protocol, false);
  return sample.limit - (sample.length - bare.length);
}

main().then(() => {
  console.log('[+] PASS: Composer attribution badge behavior verified.');
}).catch((err) => {
  console.error('[-] Composer attribution badge test failed:', err);
  process.exit(1);
});
