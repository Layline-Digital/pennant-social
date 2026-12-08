import assert from 'node:assert';
import crypto from 'node:crypto';
import { LicenseVerifier } from '../packages/core/src/licensing/license-verifier.ts';
import { routeUpgradeCheckout, signEntitlement } from '../packages/core/src/licensing/entitlements.ts';

console.log('[*] Testing Stripe Annual License Verifier...');
const verifier = new LicenseVerifier();

// 1. Valid active license
const futureDate = new Date();
futureDate.setFullYear(futureDate.getFullYear() + 1);

const validLicense = {
  key: 'PH-SOLO-2026-X892-F891',
  email: 'creator@sovereign.net',
  tier: 'solo' as const,
  expiresAt: futureDate.toISOString(),
  signature: 'sig_test_verified_stripe_token_88921'
};

const res = verifier.verifyLicense(validLicense);
assert.strictEqual(res.valid, true, 'Valid license must pass verification');

// 2. Expired license beyond grace period
const pastDate = new Date('2024-01-01T00:00:00Z');
const expiredLicense = {
  key: 'PH-PRO-2024-EXPIRED',
  email: 'old@account.net',
  tier: 'pro' as const,
  expiresAt: pastDate.toISOString(),
  signature: 'sig_test_valid_but_old'
};

const expiredRes = verifier.verifyLicense(expiredLicense);
assert.strictEqual(expiredRes.valid, false, 'Expired license must fail verification');
assert.ok(expiredRes.reason?.includes('expired'), 'Reason must specify expiration');

console.log('[*] Testing offline Ed25519 studio and agency entitlements...');
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const signedVerifier = new LicenseVerifier(publicPem);
const studio = {
  key: 'pennant-studio-2026',
  email: 'owner@example.com',
  tier: 'pennant-studio' as const,
  seats: 1,
  expiresAt: futureDate.toISOString(),
  deployment: 'any' as const,
};
const studioCheck = signedVerifier.verifyEntitlement({
  ...studio,
  signature: signEntitlement(studio, privatePem),
});
assert.strictEqual(studioCheck.valid, true);
assert.strictEqual(studioCheck.priceUsdPerYear, 49);
assert.strictEqual(studioCheck.maxSeats, 1);
assert.strictEqual(studioCheck.offline, true);
assert.strictEqual(studioCheck.localPosting, true);

const agency = {
  key: 'pennant-agency-2026',
  email: 'desk@example.com',
  tier: 'pennant-agency' as const,
  seats: 5,
  expiresAt: futureDate.toISOString(),
  deployment: 'hosted' as const,
};
const agencyCheck = signedVerifier.verifyLicense({
  ...agency,
  signature: signEntitlement(agency, privatePem),
});
assert.strictEqual(agencyCheck.valid, true);

const overSeats = signedVerifier.verifyEntitlement({
  ...agency,
  seats: 6,
  signature: signEntitlement({ ...agency, seats: 6 }, privatePem),
});
assert.strictEqual(overSeats.valid, false);
assert.ok(overSeats.reason?.includes('Seat count'));
assert.strictEqual(signedVerifier.offlineCommand(), 'verify_entitlement_offline');

const baseline = signedVerifier.verifyEntitlement({
  key: '',
  email: '',
  tier: 'baseline',
  seats: 1,
  expiresAt: null,
  deployment: 'local',
});
assert.strictEqual(baseline.valid, true);
assert.strictEqual(baseline.localPosting, true);
assert.strictEqual(baseline.priceUsdPerYear, 0);
assert.strictEqual(baseline.maxSeats, 1);

const iosAgency = routeUpgradeCheckout({
  platform: 'ios',
  storefront: 'USA',
  tier: 'pennant-agency',
});
assert.strictEqual(iosAgency.channel, 'safari');
assert.strictEqual(iosAgency.webLinked, true);
assert.strictEqual(iosAgency.commissionRate, 0);
assert.ok(iosAgency.url?.includes('tier=pennant-agency'));

console.log('[+] PASS: Stripe annual licensing engine validated.');
