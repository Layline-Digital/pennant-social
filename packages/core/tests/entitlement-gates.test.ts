/**
 * Offline Ed25519 entitlements, paid seat caps, and checkout routing.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  PRODUCT_TIERS,
  evaluateAccess,
  routeUpgradeCheckout,
  signEntitlement,
  verifyEntitlementOffline,
  type EntitlementClaims,
} from '../src/licensing/entitlements.ts';

function keyPair(): { publicPem: string; privatePem: string } {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return {
    publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

function signed(claims: EntitlementClaims, privatePem: string): EntitlementClaims {
  return { ...claims, signature: signEntitlement(claims, privatePem) };
}

async function main() {
  console.log('[*] Testing offline Ed25519 entitlement gates...');
  const source = fs.readFileSync(new URL('../src/licensing/entitlements.ts', import.meta.url), 'utf8');
  assert.strictEqual(source.includes('fetch('), false);
  assert.strictEqual(source.includes('http.request'), false);
  assert.strictEqual(source.includes('https.request'), false);

  const keys = keyPair();
  const other = keyPair();
  const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  let networkCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (() => {
    networkCalls += 1;
    throw new Error('network disabled');
  }) as typeof fetch;

  try {
    const baseline = verifyEntitlementOffline({
      claims: {
        key: '',
        email: '',
        tier: 'baseline',
        seats: 1,
        expiresAt: null,
        deployment: 'local',
      },
    });
    assert.strictEqual(baseline.valid, true);
    assert.strictEqual(baseline.priceUsdPerYear, 0);
    assert.strictEqual(baseline.localPosting, true);
    assert.strictEqual(baseline.selfHosted, true);
    assert.strictEqual(baseline.offline, true);
    assert.strictEqual(baseline instanceof Promise, false);

    const localPost = evaluateAccess({ deployment: 'local', seatCount: 8 });
    assert.strictEqual(localPost.allowed, true);
    assert.strictEqual(localPost.localPosting, true);
    assert.strictEqual(localPost.maxSeats, null);
    assert.strictEqual(localPost.tier, 'baseline');

    const selfHosted = evaluateAccess({
      deployment: 'self-hosted',
      columnProtocol: 'bluesky',
    });
    assert.strictEqual(selfHosted.allowed, true);
    assert.strictEqual(selfHosted.selfHosted, true);
    assert.strictEqual(selfHosted.protocol, 'atproto');

    const studioClaims = signed({
      key: 'studio-1',
      email: 'Owner@Example.com',
      tier: 'pennant-studio',
      seats: 1,
      expiresAt: future,
      deployment: 'any',
    }, keys.privatePem);
    const studio = verifyEntitlementOffline({ claims: studioClaims, publicKey: keys.publicPem });
    assert.strictEqual(studio.valid, true);
    assert.strictEqual(studio.priceUsdPerYear, PRODUCT_TIERS['pennant-studio'].priceUsdPerYear);
    assert.strictEqual(studio.priceUsdPerYear, 49);
    assert.strictEqual(studio.maxSeats, 1);
    assert.strictEqual(studio.inGrace, false);

    const tampered = verifyEntitlementOffline({
      claims: { ...studioClaims, email: 'other@example.com' },
      publicKey: keys.publicPem,
    });
    assert.strictEqual(tampered.valid, false);
    assert.strictEqual(tampered.reason, 'Cryptographic signature mismatch');

    const wrongKey = verifyEntitlementOffline({ claims: studioClaims, publicKey: other.publicPem });
    assert.strictEqual(wrongKey.valid, false);

    const studioSeats = verifyEntitlementOffline({
      claims: signed({ ...studioClaims, seats: 2, signature: undefined }, keys.privatePem),
      publicKey: keys.publicPem,
    });
    assert.strictEqual(studioSeats.valid, false);
    assert.ok(studioSeats.reason?.includes('Seat count'));

    const agencyClaims = signed({
      key: 'agency-5',
      email: 'desk@example.com',
      tier: 'pennant-agency',
      seats: 5,
      expiresAt: future,
      deployment: 'hosted',
    }, keys.privatePem);
    const agency = verifyEntitlementOffline({ claims: agencyClaims, publicKey: keys.publicPem });
    assert.strictEqual(agency.valid, true);
    assert.strictEqual(agency.priceUsdPerYear, 149);
    assert.strictEqual(agency.maxSeats, 5);

    const hostedAgency = evaluateAccess({
      deployment: 'hosted',
      seatCount: 5,
      columnProtocol: 'activitypub',
      entitlement: agencyClaims,
      publicKey: keys.publicPem,
    });
    assert.strictEqual(hostedAgency.allowed, true);
    assert.strictEqual(hostedAgency.hostedLogin, true);
    assert.strictEqual(hostedAgency.protocol, 'mastodon');
    assert.deepStrictEqual([...hostedAgency.protocols], ['mastodon', 'atproto', 'nostr', 'matrix', 'x']);

    const sixthSeat = evaluateAccess({
      deployment: 'hosted',
      seatCount: 6,
      entitlement: agencyClaims,
      publicKey: keys.publicPem,
    });
    assert.strictEqual(sixthSeat.allowed, false);
    assert.ok(sixthSeat.reason?.includes('Seat count'));

    const hostedBaseline = evaluateAccess({ deployment: 'hosted', seatCount: 2 });
    assert.strictEqual(hostedBaseline.allowed, false);
    assert.strictEqual(hostedBaseline.reason, 'Baseline hosted login allows 1 seat');
    assert.strictEqual(hostedBaseline.localPosting, true);

    const badKeyLocal = evaluateAccess({
      deployment: 'local',
      entitlement: { ...studioClaims, signature: '00'.repeat(64) },
      publicKey: keys.publicPem,
    });
    assert.strictEqual(badKeyLocal.allowed, true);
    assert.strictEqual(badKeyLocal.localPosting, true);
    assert.strictEqual(badKeyLocal.tier, 'baseline');

    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const grace = verifyEntitlementOffline({
      claims: signed({
        key: 'studio-grace',
        email: 'owner@example.com',
        tier: 'pennant-studio',
        seats: 1,
        expiresAt: yesterday,
        deployment: 'any',
      }, keys.privatePem),
      publicKey: keys.publicPem,
    });
    assert.strictEqual(grace.valid, true);
    assert.strictEqual(grace.inGrace, true);

    const expiredAt = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    const expired = verifyEntitlementOffline({
      claims: signed({
        key: 'studio-old',
        email: 'owner@example.com',
        tier: 'pennant-studio',
        seats: 1,
        expiresAt: expiredAt,
        deployment: 'any',
      }, keys.privatePem),
      publicKey: keys.publicPem,
    });
    assert.strictEqual(expired.valid, false);
    assert.ok(expired.reason?.includes('expired'));
    assert.strictEqual(networkCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }

  const usa = routeUpgradeCheckout({
    platform: 'ios',
    storefront: 'USA',
    tier: 'pennant-studio',
  });
  assert.strictEqual(usa.channel, 'safari');
  assert.strictEqual(usa.webLinked, true);
  assert.strictEqual(usa.commissionRate, 0);
  assert.ok(usa.url?.includes('tier=pennant-studio'));

  const lowerUsa = routeUpgradeCheckout({
    platform: 'ios',
    storefront: 'us',
    tier: 'pennant-agency',
  });
  assert.strictEqual(lowerUsa.channel, 'safari');
  assert.strictEqual(lowerUsa.commissionRate, 0);

  const germany = routeUpgradeCheckout({
    platform: 'ios',
    storefront: 'DEU',
    tier: 'pennant-agency',
  });
  assert.strictEqual(germany.channel, 'store');
  assert.strictEqual(germany.webLinked, false);
  assert.strictEqual(germany.commissionRate, null);
  assert.strictEqual(germany.url, null);

  const web = routeUpgradeCheckout({ platform: 'web', tier: 'pennant-studio' });
  assert.strictEqual(web.channel, 'web');
  assert.strictEqual(web.commissionRate, 0);

  console.log('[+] PASS: Offline entitlement gates and US storefront routing verified.');
}

main().catch((err) => {
  console.error('[-] Entitlement gate test failed:', err);
  process.exit(1);
});
