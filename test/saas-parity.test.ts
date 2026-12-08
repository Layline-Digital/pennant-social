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
  evaluateAccess,
  routeUpgradeCheckout,
} from '../packages/core/src/licensing/entitlements.ts';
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
  composer.dismissAttribution();
  const dismissed = composer.getSnapshot();
  assert.strictEqual(dismissed.attributionIncluded, false);
  assert.strictEqual(dismissed.attributionDismissed, true);
  assert.strictEqual(dismissed.validations[0].effectiveText, 'Hello fleet');
  assert.strictEqual(dismissed.attributionAuthor, 'Alan Woodyard');

  const deck = new DeckVirtualizer();
  const column = {
    id: 'sky',
    profileId: 'solo',
    title: 'Sky',
    protocol: 'bluesky',
    posts: [],
    scrollTop: 0,
  };
  deck.addColumn(column);
  deck.addColumn({ ...column, id: 'x-col', title: 'X', protocol: 'x' });
  assert.strictEqual(deck.getColumn('sky')?.protocol, 'atproto');
  assert.strictEqual(deck.getColumn('x-col')?.protocol, 'x');
  assert.throws(() => deck.addColumn({ ...column, id: 'bad', protocol: 'unknown-net' }), /Unsupported column protocol/);

  const checkout = routeUpgradeCheckout({
    platform: 'ios',
    storefront: 'USA',
    tier: 'pennant-agency',
  });
  assert.strictEqual(checkout.channel, 'safari');
  assert.strictEqual(checkout.commissionRate, 0);
  assert.strictEqual(checkout.webLinked, true);

  const vault = new SessionVault();
  vault.registerProfile({
    profileId: 'solo',
    mastodon: { token: 'secret-local-token', instance: 'https://mastodon.example' },
  });
  vault.setDeploymentMode('hosted');
  const session = vault.issueHostedSession('solo');
  const view = JSON.stringify(vault.hostedSessionPublic(session.sessionId));
  assert.strictEqual(view.includes(session.token), false);
  assert.strictEqual(view.includes('secret-local-token'), false);
  assert.strictEqual(JSON.stringify(vault.listPublicProfiles()).includes('secret-local-token'), false);

  console.log('[+] PASS: Baseline posting, deck parity, attribution, and checkout routing verified.');
}

main().catch((err) => {
  console.error('[-] SaaS parity test failed:', err);
  process.exit(1);
});
