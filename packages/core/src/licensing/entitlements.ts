/**
 * Offline product entitlements for Pennant Social.
 *
 * Baseline local posting and self-hosted installs stay available without a
 * network call. Paid tiers are Ed25519 signatures checked on this machine.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import crypto from 'node:crypto';

export const OFFLINE_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

export const PRODUCT_TIERS = {
  baseline: {
    id: 'baseline',
    priceUsdPerMonth: 0,
    priceUsdPerYear: 0,
    maxSeats: 1,
    paid: false,
  },
  'pennant-studio': {
    id: 'pennant-studio',
    priceUsdPerMonth: 5,
    priceUsdPerYear: 49,
    maxSeats: 1,
    paid: true,
  },
  'pennant-agency': {
    id: 'pennant-agency',
    priceUsdPerMonth: 15,
    priceUsdPerYear: 149,
    maxSeats: 5,
    paid: true,
  },
} as const;

export type ProductTierId = keyof typeof PRODUCT_TIERS;
export type DeploymentMode = 'local' | 'self-hosted' | 'hosted';
export type EntitlementScope = DeploymentMode | 'any';

export const PARITY_PROTOCOLS = ['mastodon', 'atproto', 'nostr', 'matrix', 'x'] as const;
export type ParityProtocol = (typeof PARITY_PROTOCOLS)[number];

const PROTOCOL_ALIASES: Record<string, ParityProtocol> = {
  mastodon: 'mastodon',
  activitypub: 'mastodon',
  atproto: 'atproto',
  bluesky: 'atproto',
  bsky: 'atproto',
  nostr: 'nostr',
  matrix: 'matrix',
  x: 'x',
};

export const WEB_LINKED_UPGRADE_URL = 'https://pennant.laylinedigital.com/buy';

/**
 * Command names the desktop shell can run for local hashing, queue checks,
 * and offline Ed25519 verification. Checkout routing stays in this file.
 */
export const RUST_LOCAL_COMMANDS = {
  hashMediaSha256: 'hash_media_sha256',
  hashMediaFile: 'hash_media_file',
  checkQueueBatch: 'check_queue_batch',
  verifyEntitlementOffline: 'verify_entitlement_offline',
} as const;

export type RustLocalCommand = (typeof RUST_LOCAL_COMMANDS)[keyof typeof RUST_LOCAL_COMMANDS];

export interface EntitlementClaims {
  key: string;
  email: string;
  tier: ProductTierId;
  seats: number;
  expiresAt: string | null;
  deployment: EntitlementScope;
  signature?: string;
}

export interface EntitlementCheck {
  valid: boolean;
  reason?: string;
  tier: ProductTierId;
  priceUsdPerYear: number;
  maxSeats: number;
  inGrace: boolean;
  offline: true;
  localPosting: boolean;
  selfHosted: boolean;
}

export interface AccessDecision {
  allowed: boolean;
  reason?: string;
  tier: ProductTierId;
  priceUsdPerYear: number;
  maxSeats: number | null;
  seatsInUse: number;
  localPosting: boolean;
  selfHosted: boolean;
  hostedLogin: boolean;
  protocol: ParityProtocol | null;
  protocols: readonly ParityProtocol[];
  offline: true;
}

export interface CheckoutRoute {
  platform: 'ios' | 'android' | 'web' | 'desktop';
  storefront: string;
  channel: 'safari' | 'web' | 'store';
  webLinked: boolean;
  commissionRate: number | null;
  url: string | null;
  tier: 'pennant-studio' | 'pennant-agency';
}

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export function canonicalColumnProtocol(protocol: string): ParityProtocol | null {
  return PROTOCOL_ALIASES[protocol.trim().toLowerCase()] ?? null;
}

export function canonicalEntitlement(claims: EntitlementClaims): string {
  return [
    'pennant-entitlement-v1',
    claims.tier,
    claims.email.trim().toLowerCase(),
    String(claims.seats),
    claims.expiresAt ?? '',
    claims.deployment,
    claims.key.trim(),
  ].join('\n');
}

export function isUnitedStatesStorefront(storefront: string | null | undefined): boolean {
  const code = String(storefront ?? '').trim().toUpperCase();
  return code === 'USA' || code === 'US';
}

export function routeUpgradeCheckout(input: {
  platform: 'ios' | 'android' | 'web' | 'desktop';
  storefront?: string | null;
  tier: 'pennant-studio' | 'pennant-agency';
}): CheckoutRoute {
  const storefront = String(input.storefront ?? '').trim().toUpperCase();
  const url = `${WEB_LINKED_UPGRADE_URL}?tier=${encodeURIComponent(input.tier)}`;
  if (input.platform === 'ios' && isUnitedStatesStorefront(storefront)) {
    return {
      platform: 'ios',
      storefront,
      channel: 'safari',
      webLinked: true,
      commissionRate: 0,
      url,
      tier: input.tier,
    };
  }
  if (input.platform === 'web' || input.platform === 'desktop') {
    return {
      platform: input.platform,
      storefront: storefront || 'WEB',
      channel: 'web',
      webLinked: true,
      commissionRate: 0,
      url,
      tier: input.tier,
    };
  }
  return {
    platform: input.platform,
    storefront,
    channel: 'store',
    webLinked: false,
    commissionRate: null,
    url: null,
    tier: input.tier,
  };
}

export function signEntitlement(claims: EntitlementClaims, privateKeyPem: string): string {
  const key = crypto.createPrivateKey(privateKeyPem);
  const signature = crypto.sign(null, Buffer.from(canonicalEntitlement(claims), 'utf8'), key);
  return signature.toString('hex');
}

export function verifyEntitlementOffline(input: {
  claims: EntitlementClaims;
  publicKey?: string;
  now?: Date;
}): EntitlementCheck {
  const now = input.now ?? new Date();
  const tier = input.claims?.tier;
  if (!isProductTier(tier)) {
    return failed('baseline', 'Unknown product tier');
  }
  const catalog = PRODUCT_TIERS[tier];
  const base = {
    tier,
    priceUsdPerYear: catalog.priceUsdPerYear,
    maxSeats: catalog.maxSeats,
    inGrace: false,
    offline: true as const,
    localPosting: true,
    selfHosted: true,
  };

  if (!catalog.paid) {
    if (input.claims.signature) {
      const signed = verifySignature(input.claims, input.publicKey);
      if (!signed.ok) return { ...base, valid: false, reason: signed.reason };
    }
    return { ...base, valid: true };
  }

  if (!input.claims.key || !input.claims.key.trim()) {
    return { ...base, valid: false, reason: 'Malformed license payload' };
  }
  if (!input.claims.email || !input.claims.email.trim()) {
    return { ...base, valid: false, reason: 'Malformed license payload' };
  }
  if (!Number.isInteger(input.claims.seats) || input.claims.seats < 1 || input.claims.seats > catalog.maxSeats) {
    return { ...base, valid: false, reason: 'Seat count exceeds the tier' };
  }
  if (!input.claims.expiresAt) {
    return { ...base, valid: false, reason: 'Malformed license payload' };
  }
  const expiry = new Date(input.claims.expiresAt);
  if (Number.isNaN(expiry.getTime())) {
    return { ...base, valid: false, reason: 'Invalid expiration timestamp' };
  }
  const inGrace = now.getTime() > expiry.getTime();
  if (now.getTime() > expiry.getTime() + OFFLINE_GRACE_MS) {
    return { ...base, valid: false, reason: 'License expired. Please renew your annual seat.' };
  }
  const signed = verifySignature(input.claims, input.publicKey);
  if (!signed.ok) return { ...base, valid: false, reason: signed.reason };
  return { ...base, valid: true, inGrace };
}

export function evaluateAccess(input: {
  deployment: DeploymentMode;
  seatCount?: number;
  columnProtocol?: string;
  entitlement?: EntitlementClaims | null;
  publicKey?: string;
  now?: Date;
}): AccessDecision {
  const seatsInUse = input.seatCount ?? 1;
  const protocol = input.columnProtocol === undefined
    ? null
    : canonicalColumnProtocol(input.columnProtocol);
  if (input.columnProtocol !== undefined && !protocol) {
    return {
      allowed: false,
      reason: 'Unknown column protocol',
      tier: 'baseline',
      priceUsdPerYear: 0,
      maxSeats: PRODUCT_TIERS.baseline.maxSeats,
      seatsInUse,
      localPosting: true,
      selfHosted: true,
      hostedLogin: false,
      protocol: null,
      protocols: PARITY_PROTOCOLS,
      offline: true,
    };
  }

  const claims = input.entitlement;
  const paidClaim = Boolean(claims && claims.tier !== 'baseline');
  const checked = claims
    ? verifyEntitlementOffline({ claims, publicKey: input.publicKey, now: input.now })
    : verifyEntitlementOffline({
        claims: {
          key: '',
          email: '',
          tier: 'baseline',
          seats: 1,
          expiresAt: null,
          deployment: 'any',
        },
        now: input.now,
      });

  const localLike = input.deployment === 'local' || input.deployment === 'self-hosted';
  if (paidClaim && !checked.valid) {
    if (localLike) {
      return decision({
        allowed: true,
        reason: checked.reason,
        tier: 'baseline',
        priceUsdPerYear: 0,
        maxSeats: PRODUCT_TIERS.baseline.maxSeats,
        seatsInUse,
        localPosting: true,
        selfHosted: true,
        hostedLogin: false,
        protocol,
      });
    }
    return decision({
      allowed: false,
      reason: checked.reason,
      tier: checked.tier,
      priceUsdPerYear: checked.priceUsdPerYear,
      maxSeats: checked.maxSeats,
      seatsInUse,
      localPosting: true,
      selfHosted: true,
      hostedLogin: false,
      protocol,
    });
  }

  if (paidClaim && checked.valid && claims) {
    const scopeOk = claims.deployment === 'any' || claims.deployment === input.deployment;
    if (!scopeOk && input.deployment === 'hosted') {
      return decision({
        allowed: false,
        reason: 'Entitlement is scoped to a different deployment',
        tier: checked.tier,
        priceUsdPerYear: checked.priceUsdPerYear,
        maxSeats: checked.maxSeats,
        seatsInUse,
        localPosting: true,
        selfHosted: true,
        hostedLogin: false,
        protocol,
      });
    }
    if (!scopeOk && localLike) {
      return decision({
        allowed: true,
        tier: 'baseline',
        priceUsdPerYear: 0,
        maxSeats: PRODUCT_TIERS.baseline.maxSeats,
        seatsInUse,
        localPosting: true,
        selfHosted: true,
        hostedLogin: false,
        protocol,
      });
    }
    const withinSeats = localLike || seatsInUse <= claims.seats;
    return decision({
      allowed: withinSeats,
      reason: withinSeats ? undefined : 'Seat count exceeds the tier',
      tier: checked.tier,
      priceUsdPerYear: checked.priceUsdPerYear,
      maxSeats: claims.seats,
      seatsInUse,
      localPosting: true,
      selfHosted: true,
      hostedLogin: input.deployment === 'hosted' && withinSeats,
      protocol,
    });
  }

  if (input.deployment === 'hosted' && seatsInUse > PRODUCT_TIERS.baseline.maxSeats) {
    return decision({
      allowed: false,
      reason: 'Baseline hosted login allows 1 seat',
      tier: 'baseline',
      priceUsdPerYear: 0,
      maxSeats: PRODUCT_TIERS.baseline.maxSeats,
      seatsInUse,
      localPosting: true,
      selfHosted: true,
      hostedLogin: false,
      protocol,
    });
  }

  return decision({
    allowed: true,
    tier: 'baseline',
    priceUsdPerYear: 0,
        maxSeats: localLike ? null : PRODUCT_TIERS.baseline.maxSeats,
    seatsInUse,
    localPosting: true,
    selfHosted: true,
    hostedLogin: input.deployment === 'hosted',
    protocol,
  });
}

function decision(input: Omit<AccessDecision, 'protocols' | 'offline'>): AccessDecision {
  return {
    ...input,
    protocols: PARITY_PROTOCOLS,
    offline: true,
  };
}

function failed(tier: ProductTierId, reason: string): EntitlementCheck {
  const catalog = PRODUCT_TIERS[tier];
  return {
    valid: false,
    reason,
    tier,
    priceUsdPerYear: catalog.priceUsdPerYear,
    maxSeats: catalog.maxSeats,
    inGrace: false,
    offline: true,
    localPosting: true,
    selfHosted: true,
  };
}

function isProductTier(tier: string): tier is ProductTierId {
  return Object.prototype.hasOwnProperty.call(PRODUCT_TIERS, tier);
}

function verifySignature(claims: EntitlementClaims, publicKeyMaterial: string | undefined): { ok: boolean; reason?: string } {
  if (!claims.signature) {
    return { ok: false, reason: 'Cryptographic signature mismatch' };
  }
  let publicKey: crypto.KeyObject;
  try {
    publicKey = loadEd25519PublicKey(publicKeyMaterial);
  } catch {
    return { ok: false, reason: 'Ed25519 public key required' };
  }
  let signature: Buffer;
  try {
    signature = loadEd25519Signature(claims.signature);
  } catch {
    return { ok: false, reason: 'Cryptographic signature mismatch' };
  }
  const message = Buffer.from(canonicalEntitlement(claims), 'utf8');
  const valid = crypto.verify(null, message, publicKey, signature);
  return valid ? { ok: true } : { ok: false, reason: 'Cryptographic signature mismatch' };
}

function loadEd25519PublicKey(material: string | undefined): crypto.KeyObject {
  const trimmed = String(material ?? '').trim();
  if (trimmed.includes('BEGIN PUBLIC KEY')) {
    const key = crypto.createPublicKey(trimmed);
    if (key.asymmetricKeyType !== 'ed25519') {
      throw new Error('Ed25519 public key required');
    }
    return key;
  }
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return crypto.createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(trimmed, 'hex')]),
      format: 'der',
      type: 'spki',
    });
  }
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) {
    const der = Buffer.from(trimmed, 'base64');
    if (
      der.length === ED25519_SPKI_PREFIX.length + 32 &&
      der.subarray(0, ED25519_SPKI_PREFIX.length).equals(ED25519_SPKI_PREFIX)
    ) {
      return crypto.createPublicKey({
        key: der,
        format: 'der',
        type: 'spki',
      });
    }
  }
  throw new Error('Ed25519 public key required');
}

function loadEd25519Signature(signature: string): Buffer {
  const trimmed = signature.trim();
  if (/^[0-9a-fA-F]{128}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  const decoded = Buffer.from(trimmed, 'base64');
  if (decoded.length !== 64) {
    throw new Error('Cryptographic signature mismatch');
  }
  return decoded;
}
