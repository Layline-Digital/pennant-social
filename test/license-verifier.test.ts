import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertReadBackLength as assertMediaReadBack, hashStagedBuffer } from '../packages/core/src/adapters/media-airlock.ts';
import { countGraphemes, measureLocalPost } from '../packages/core/src/text/grapheme.ts';
import { canonicalEntitlement, routeUpgradeCheckout, signEntitlement } from '../packages/core/src/licensing/entitlements.ts';
import { LicenseVerifier, assertReadBackLength as assertLicenseReadBack, hashLicenseMaterial } from '../packages/core/src/licensing/license-verifier.ts';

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

console.log('[*] Testing shared canonical vectors...');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const vectors = JSON.parse(fs.readFileSync(path.join(root, 'packages/core/fixtures/canonical-vectors.json'), 'utf8'));
assert.strictEqual(vectors.attribution, 'Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>');
assert.strictEqual(vectors.attribution.includes('Alan Woodyard'), true);
assert.strictEqual(vectors.attribution.includes('Meridian'), false);
assert.strictEqual(vectors.sha256ChunkBytes, 65536);

for (const vector of vectors.sha256) {
  const material = vector.utf8 !== undefined
    ? Buffer.from(vector.utf8, 'utf8')
    : Buffer.alloc(vector.times, vector.repeatByte);
  assert.strictEqual(material.length, vector.bytes, vector.label);
  const staged = hashStagedBuffer(material);
  const licensed = hashLicenseMaterial(material);
  assert.strictEqual(staged.sha256, vector.digest, vector.label);
  assert.strictEqual(staged.bytes, vector.bytes, vector.label);
  assert.strictEqual(licensed.sha256, vector.digest, vector.label);
  assert.strictEqual(licensed.bytes, vector.bytes, vector.label);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pennant-canonical-'));
  const file = path.join(dir, `${vector.label}.bin`);
  fs.writeFileSync(file, material);
  const readBack = fs.readFileSync(file);
  assert.strictEqual(readBack.length, fs.statSync(file).size, vector.label);
  assert.strictEqual(hashStagedBuffer(readBack).sha256, vector.digest, vector.label);
  fs.rmSync(dir, { recursive: true, force: true });
}

const ed = vectors.ed25519;
assert.strictEqual(canonicalEntitlement(ed.claims), ed.payload);
const fixedVerifier = new LicenseVerifier(ed.publicKeyHex);
const fixedCheck = fixedVerifier.verifyEntitlement({
  ...ed.claims,
  signature: ed.signatureHex,
}, new Date(ed.now));
assert.strictEqual(fixedCheck.valid, true);
assert.strictEqual(fixedCheck.maxSeats, 5);
assert.strictEqual(fixedCheck.priceUsdPerYear, 149);
assert.strictEqual(fixedCheck.inGrace, false);
assert.strictEqual(fixedCheck.offline, true);
assert.strictEqual(fixedCheck.localPosting, true);
const pemVerifier = new LicenseVerifier(ed.publicKeyPem);
const pemCheck = pemVerifier.verifyEntitlement({
  ...ed.claims,
  signature: ed.signatureHex,
}, new Date(ed.nowMs));
assert.strictEqual(pemCheck.valid, true);

for (const vector of vectors.graphemes) {
  assert.strictEqual(countGraphemes(vector.text), vector.count, vector.label);
}

for (const vector of vectors.payloads) {
  const text = vector.repeat ? vector.repeat.repeat(vector.times) : vector.text;
  const measured = measureLocalPost(vector.protocol, text);
  assert.strictEqual(measured.length, vector.length, vector.label);
  assert.strictEqual(measured.limit, vector.limit, vector.label);
  assert.strictEqual(measured.unit, vector.unit, vector.label);
  assert.strictEqual(measured.overLimit, vector.overLimit, vector.label);
  assert.strictEqual(measured.empty, vector.empty, vector.label);
}

assert.throws(() => assertLicenseReadBack(3, 4), /Read-back length does not match hashed length/);
assert.throws(() => assertMediaReadBack(3, 4), /Read-back length does not match hashed length/);

console.log('[+] PASS: Stripe annual licensing engine validated.');
