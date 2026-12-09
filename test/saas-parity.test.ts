/**
 * SaaS and local parity: baseline posting, deck protocols, attribution, checkout.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import assert from 'node:assert';
import { ComposerStateMachine } from '../apps/hoist-web/src/components/composer/composer-state.ts';
import { DeckVirtualizer } from '../apps/hoist-web/src/components/deck/deck-virtualizer.ts';
import { ATTRIBUTION_AUTHOR, POSTED_USING_PENNANT } from '../packages/core/src/attribution/protocol-badge.ts';
import {
  PRODUCT_TIERS,
  evaluateAccess,
  routeUpgradeCheckout,
  verifyEntitlementOffline,
} from '../packages/core/src/licensing/entitlements.ts';
import { hashHostedSessionToken } from '../packages/core/src/crypto/hosted-session.ts';
import { SessionVault } from '../packages/core/src/crypto/session-vault.ts';

async function main() {
  console.log('[*] Testing SaaS and local parity contracts...');
  const local = evaluateAccess({ deployment: 'local', columnProtocol: 'x' });
  assert.strictEqual(local.allowed, true);
  assert.strictEqual(local.tier, 'baseline');
  assert.strictEqual(local.localPosting, true);
  assert.strictEqual(local.protocol, 'x');
  assert.strictEqual(local.offline, true);

  const selfHosted = evaluateAccess({ deployment: 'self-hosted', columnProtocol: 'matrix' });
  assert.strictEqual(selfHosted.allowed, true);
  assert.strictEqual(selfHosted.selfHosted, true);
  assert.strictEqual(selfHosted.protocol, 'matrix');

  const unknown = evaluateAccess({ deployment: 'local', columnProtocol: 'unknown-net' });
  assert.strictEqual(unknown.allowed, false);

  const composer = new ComposerStateMachine({
    baseText: 'Hello fleet',
    targets: [{ profileId: 'solo', protocol: 'mastodon' }],
  });
  const snap = composer.getSnapshot();
  assert.strictEqual(snap.attributionLabel, POSTED_USING_PENNANT);
  assert.strictEqual(snap.attributionLabel, 'Posted using @Pennant');
  assert.strictEqual(snap.attributionAuthor, ATTRIBUTION_AUTHOR);
  assert.strictEqual(snap.attributionAuthor, 'Alan Woodyard');
  assert.strictEqual(/\bAlan\s+[A-Z]\.\s+Woodyard\b/.test(snap.attributionAuthor), false);
  assert.strictEqual(snap.attributionIncluded, true);
  assert.strictEqual(snap.appendAttributionBadge, true);
  assert.ok(snap.validations[0].effectiveText.includes('Hello fleet'));
  assert.ok(snap.validations[0].effectiveText.includes('Alan Woodyard'));
  composer.dismissAttribution();
  const dismissed = composer.getSnapshot();
  assert.strictEqual(dismissed.attributionIncluded, false);
  assert.strictEqual(dismissed.attributionDismissed, true);
  assert.strictEqual(dismissed.appendAttributionBadge, true);
  assert.strictEqual(dismissed.validations[0].effectiveText, 'Hello fleet');
  assert.strictEqual(dismissed.attributionAuthor, 'Alan Woodyard');
  const nextPost = new ComposerStateMachine({
    baseText: 'Next post',
    targets: [{ profileId: 'solo', protocol: 'mastodon' }],
  });
  const nextSnap = nextPost.getSnapshot();
  assert.strictEqual(nextSnap.attributionIncluded, true);
  assert.strictEqual(nextSnap.attributionLabel, 'Posted using @Pennant');
  assert.ok(nextSnap.validations[0].effectiveText.includes('Alan Woodyard'));

  const deck = new DeckVirtualizer();
  const column = {
    id: 'masto',
    profileId: 'solo',
    title: 'Masto',
    protocol: 'mastodon',
    posts: [],
    scrollTop: 0,
  };
  const protocolMap = [
    ['masto', 'mastodon', 'mastodon'],
    ['ap', 'activitypub', 'mastodon'],
    ['at', 'atproto', 'atproto'],
    ['sky', 'bluesky', 'atproto'],
    ['nostr-col', 'nostr', 'nostr'],
    ['matrix-col', 'matrix', 'matrix'],
    ['x-col', 'x', 'x'],
  ] as const;
  for (const [id, input, canonical] of protocolMap) {
    deck.addColumn({ ...column, id, title: id, protocol: input });
    assert.strictEqual(deck.getColumn(id)?.protocol, canonical);
  }
  assert.strictEqual(deck.getTotalColumns(), protocolMap.length);
  const canonicalProtocols = new Set(['mastodon', 'atproto', 'nostr', 'matrix', 'x']);
  for (const entry of deck.getHorizontalWindow().mountedColumns) {
    assert.ok(canonicalProtocols.has(entry.protocol));
  }
  assert.throws(() => deck.addColumn({ ...column, id: 'bad', protocol: 'unknown-net' }), /Unsupported column protocol/);

  assert.strictEqual(PRODUCT_TIERS['pennant-agency'].maxSeats, 5);
  const agencyOverCap = verifyEntitlementOffline({
    claims: {
      key: 'pennant-agency-2026',
      email: 'desk@example.com',
      tier: 'pennant-agency',
      seats: 6,
      expiresAt: '2099-01-01T00:00:00.000Z',
      deployment: 'any',
    },
  });
  assert.strictEqual(agencyOverCap.valid, false);
  assert.strictEqual(agencyOverCap.maxSeats, 5);
  assert.strictEqual(agencyOverCap.reason, 'Seat count exceeds the tier');
  assert.strictEqual(agencyOverCap.localPosting, true);
  const agencyAtCap = verifyEntitlementOffline({
    claims: {
      key: 'pennant-agency-2026',
      email: 'desk@example.com',
      tier: 'pennant-agency',
      seats: 5,
      expiresAt: '2099-01-01T00:00:00.000Z',
      deployment: 'any',
    },
  });
  assert.strictEqual(agencyAtCap.maxSeats, 5);
  assert.notStrictEqual(agencyAtCap.reason, 'Seat count exceeds the tier');

  const checkout = routeUpgradeCheckout({
    platform: 'ios',
    storefront: 'USA',
    tier: 'pennant-agency',
  });
  assert.strictEqual(checkout.channel, 'safari');
  assert.strictEqual(checkout.commissionRate, 0);
  assert.strictEqual(checkout.webLinked, true);
  const checkoutUs = routeUpgradeCheckout({
    platform: 'ios',
    storefront: 'US',
    tier: 'pennant-agency',
  });
  assert.strictEqual(checkoutUs.channel, 'safari');
  assert.strictEqual(checkoutUs.commissionRate, 0);
  assert.strictEqual(checkoutUs.webLinked, true);

  const vault = new SessionVault();
  vault.registerProfile({
    profileId: 'solo',
    mastodon: { token: 'secret-local-token', instance: 'https://mastodon.example' },
  });
  vault.setDeploymentMode('hosted');
  const session = vault.issueHostedSession('solo');
  const view = JSON.stringify(vault.hostedSessionPublic(session.sessionId));
  const digest = hashHostedSessionToken(session.token).toString('hex');
  assert.strictEqual(digest.length, 64);
  assert.strictEqual(view.includes(session.token), false);
  assert.strictEqual(view.includes(digest), false);
  assert.strictEqual(view.includes('secret-local-token'), false);
  assert.strictEqual(JSON.stringify(vault.listPublicProfiles()).includes('secret-local-token'), false);

  console.log('[+] PASS: Baseline posting, deck parity, attribution, and checkout routing verified.');
}

main().catch((err) => {
  console.error('[-] SaaS parity test failed:', err);
  process.exit(1);
});
