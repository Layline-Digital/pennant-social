/**
 * Attribution badge defaults, protocol-native footers, and limit checks.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import assert from 'node:assert';
import {
  ATTRIBUTION_AUTHOR,
  NETWORK_LIMITS,
  POSTED_USING_PENNANT,
  PENNANT_IDENTITY,
  appendAttributionFooter,
  attributionLine,
  blueskyAttributionFacets,
  evaluateProtocolText,
  matrixAttributionHtml,
  nativePennantLabel,
} from '../src/attribution/protocol-badge.ts';
import { validateQuadPayload } from '../src/fleet/fleet-command.ts';
import {
  PreferencesStore,
  createMemoryStorage,
  defaultAppendAttributionBadge,
} from '../src/settings/preferences.ts';

function assertAuthor(text: string): void {
  assert.strictEqual(text.includes(ATTRIBUTION_AUTHOR), true);
  assert.strictEqual(/\bAlan\s+[A-Z]\.\s+Woodyard\b/.test(text), false);
  assert.strictEqual(text.includes('Meridian'), false);
}

function assertPostedUsingLabel(): void {
  assert.strictEqual(POSTED_USING_PENNANT, 'Posted using @Pennant');
  assert.strictEqual(ATTRIBUTION_AUTHOR, 'Alan Woodyard');
  assert.strictEqual(POSTED_USING_PENNANT.includes('Meridian'), false);
  assert.strictEqual(/\bAlan\s+[A-Z]\.\s+Woodyard\b/.test(ATTRIBUTION_AUTHOR), false);
}

async function main() {
  assertPostedUsingLabel();
  console.log('[*] Testing appendAttributionBadge defaults...');
  assert.strictEqual(defaultAppendAttributionBadge({ tier: 'free', accountCount: 1 }), true);
  assert.strictEqual(defaultAppendAttributionBadge({ tier: 'community_open_core', accountCount: 4 }), true);
  assert.strictEqual(defaultAppendAttributionBadge({ tier: 'pro', accountCount: 1 }), true);
  assert.strictEqual(defaultAppendAttributionBadge({ tier: 'fleet', accountCount: 3 }), false);

  const freeStore = new PreferencesStore(createMemoryStorage(), { tier: 'free', accountCount: 1 });
  assert.strictEqual(freeStore.load().appendAttributionBadge, true);

  const singleStore = new PreferencesStore(createMemoryStorage(), { tier: 'deck', accountCount: 1 });
  assert.strictEqual(singleStore.load().appendAttributionBadge, true);

  const storage = createMemoryStorage();
  const settings = new PreferencesStore(storage, { tier: 'free', accountCount: 1 });
  assert.strictEqual(settings.load().appendAttributionBadge, true);
  settings.setAppendAttributionBadge(false);
  const reloaded = new PreferencesStore(storage, { tier: 'free', accountCount: 1 });
  assert.strictEqual(reloaded.load().appendAttributionBadge, false);
  reloaded.setAppendAttributionBadge(true);
  assert.strictEqual(new PreferencesStore(storage, { tier: 'free', accountCount: 1 }).load().appendAttributionBadge, true);
  console.log('[+] PASS: Free and single-account defaults are on, and Settings can turn the badge off or on');

  console.log('[*] Testing protocol-native Pennant labels...');
  assert.strictEqual(nativePennantLabel('bluesky'), PENNANT_IDENTITY.bluesky.mention);
  assert.strictEqual(nativePennantLabel('mastodon'), '@pennant@pennant-social.laylinedigital.com');
  assert.strictEqual(nativePennantLabel('nostr'), `nostr:${PENNANT_IDENTITY.nostr.npub}`);
  assert.strictEqual(nativePennantLabel('nostr').startsWith('nostr:npub'), true);
  assert.strictEqual(nativePennantLabel('nostr').includes('@npub'), false);
  assert.strictEqual(nativePennantLabel('matrix'), '@pennant:laylinedigital.com');
  assert.strictEqual(nativePennantLabel('x'), '@pennant');
  for (const protocol of ['bluesky', 'mastodon', 'nostr', 'matrix', 'x'] as const) {
    assertAuthor(attributionLine(protocol));
  }
  console.log('[+] PASS: Pennant resolves to Bluesky, Mastodon, Nostr, Matrix, and X handles');

  console.log('[*] Testing character and grapheme limits with the footer...');
  const protocols = ['bluesky', 'mastodon', 'nostr', 'matrix', 'x'] as const;
  for (const protocol of protocols) {
    const spec = NETWORK_LIMITS[protocol];
    const footerOverhead = evaluateProtocolText('A', protocol, true).length - evaluateProtocolText('A', protocol, false).length;
    assert.ok(footerOverhead > 0 && footerOverhead < spec.limit, `${protocol} footer must fit inside the network limit`);
    const room = spec.limit - footerOverhead;
    const fittingBody = 'A'.repeat(room);
    const fitting = evaluateProtocolText(fittingBody, protocol, true);
    assert.strictEqual(fitting.isOverLimit, false, `${protocol} should accept a body that fills the remaining room`);
    assert.strictEqual(fitting.length, spec.limit);
    assert.strictEqual(fitting.text.endsWith(attributionLine(protocol)), true);

    const overflowBody = fittingBody + 'A';
    const overflow = evaluateProtocolText(overflowBody, protocol, true);
    assert.strictEqual(overflow.isOverLimit, true, `${protocol} should report overflow once the footer is included`);
    assert.ok(overflow.length > overflow.limit);
    assert.strictEqual(overflow.text.startsWith(overflowBody), true, `${protocol} overflow must keep the full draft`);
    assert.strictEqual(overflow.text.endsWith(attributionLine(protocol)), true);

    const without = evaluateProtocolText(overflowBody, protocol, false);
    assert.strictEqual(without.text, overflowBody);
    assert.strictEqual(without.included, false);
  }

  const bluesky = appendAttributionFooter('Hello fleet', 'bluesky');
  const facets = blueskyAttributionFacets(bluesky);
  assert.strictEqual(facets.length, 1);
  assert.strictEqual(facets[0].features[0].$type, 'app.bsky.richtext.facet#mention');
  const bytes = new TextEncoder().encode(bluesky);
  const mention = new TextDecoder().decode(bytes.slice(facets[0].index.byteStart, facets[0].index.byteEnd));
  assert.strictEqual(mention, '@pennant.laylinedigital.com');

  const matrixHtml = matrixAttributionHtml(appendAttributionFooter('Room update', 'matrix'));
  assert.ok(matrixHtml.includes('href="https://matrix.to/#/@pennant:laylinedigital.com"'));
  assert.ok(matrixHtml.includes('@pennant:laylinedigital.com'));
  assert.ok(matrixHtml.includes('Alan Woodyard'));
  console.log('[+] PASS: Footer length is counted, overflow is reported, and rich text stays attached');

  console.log('[*] Testing fleet payload limits when the badge is requested...');
  const plain = validateQuadPayload('blast', {
    profileId: 'solo',
    message: 'A'.repeat(280),
    targets: ['bluesky'],
    dryRun: true,
  });
  assert.strictEqual(plain.ok, true);

  const withBadge = validateQuadPayload('blast', {
    profileId: 'pennant',
    message: 'A'.repeat(280),
    targets: ['bluesky'],
    appendAttributionBadge: true,
    dryRun: true,
  });
  assert.strictEqual(withBadge.ok, false);
  assert.ok(withBadge.errors.some((error) => error.code === 'over_limit' && error.protocol === 'bluesky'));

  const stamped = validateQuadPayload('blast', {
    profileId: 'pennant',
    message: 'Hello fleet',
    targets: ['bluesky', 'mastodon', 'nostr', 'matrix'],
    appendAttributionBadge: true,
    dryRun: true,
  });
  assert.strictEqual(stamped.ok, true);
  const targets = (stamped.job?.broadcastPayload.targets || []) as Array<{ protocol: string; text: string; facets?: unknown[]; formattedBody?: string }>;
  const byProtocol = Object.fromEntries(targets.map((target) => [target.protocol, target]));
  assert.ok(byProtocol.bluesky.text.includes('@pennant.laylinedigital.com'));
  assert.ok(Array.isArray(byProtocol.bluesky.facets) && byProtocol.bluesky.facets.length === 1);
  assert.ok(byProtocol.mastodon.text.includes('@pennant@pennant-social.laylinedigital.com'));
  assert.ok(byProtocol.nostr.text.includes(`nostr:${PENNANT_IDENTITY.nostr.npub}`));
  assert.strictEqual(byProtocol.nostr.text.includes('@npub'), false);
  assert.ok(byProtocol.matrix.text.includes('@pennant:laylinedigital.com'));
  assert.ok(byProtocol.matrix.formattedBody?.includes('https://matrix.to/#/@pennant:laylinedigital.com'));
  assert.strictEqual(stamped.job?.message, 'Hello fleet');
  console.log('[+] PASS: Fleet checks count the footer and keep the original message');
}

main().then(() => {
  console.log('[+] PASS: Attribution badge preference and protocol formatting verified.');
}).catch((err) => {
  console.error('[-] Attribution badge core test failed:', err);
  process.exit(1);
});
