/**
 * Supporter key checks for Pennant MCP.
 *
 * Public keys match the license verifier: PEM, or 32 raw bytes as 64 hex
 * characters wrapped with the Ed25519 SPKI prefix from entitlements.ts.
 * Signatures are 64 bytes as 128 hex characters or standard base64.
 * WebCrypto runs first. bosun-core WASM is used when that module is present.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import crypto from 'node:crypto';

export const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
export const PENNANT_ED25519_PUBLIC_KEY_SPKI_B64 = 'MCowBQYDK2VwAyEAejhM7rs3bZ6wooi9xE4Leow5BtgSq7rwk2sY+0nntT0=';

export interface SupporterClaims {
  key: string;
  email: string;
  handle: string;
  expiresAt: string;
  noteId?: string;
}

export function canonicalSupporter(claims: SupporterClaims): string {
  return [
    'pennant-supporter-v1',
    claims.handle.trim().toLowerCase(),
    claims.email.trim().toLowerCase(),
    claims.expiresAt,
    claims.key.trim(),
    (claims.noteId || '*').trim(),
  ].join('\n');
}

export function rawEd25519PublicKey(material: string): Buffer {
  const trimmed = String(material ?? '').trim();
  if (trimmed.includes('BEGIN PUBLIC KEY')) {
    const der = crypto.createPublicKey(trimmed).export({ format: 'der', type: 'spki' });
    const bytes = Buffer.isBuffer(der) ? der : Buffer.from(der);
    if (!bytes.subarray(0, ED25519_SPKI_PREFIX.length).equals(ED25519_SPKI_PREFIX)) {
      throw new Error('Ed25519 public key required');
    }
    const raw = bytes.subarray(ED25519_SPKI_PREFIX.length);
    if (raw.length !== 32) throw new Error('Ed25519 public key required');
    return raw;
  }
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) {
    const der = Buffer.from(trimmed, 'base64');
    if (
      der.length === ED25519_SPKI_PREFIX.length + 32 &&
      der.subarray(0, ED25519_SPKI_PREFIX.length).equals(ED25519_SPKI_PREFIX)
    ) {
      return der.subarray(ED25519_SPKI_PREFIX.length);
    }
  }
  throw new Error('Ed25519 public key required');
}

export function spkiFromRaw(raw: Buffer): crypto.KeyObject {
  if (raw.length !== 32) throw new Error('Ed25519 public key required');
  return crypto.createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, raw]),
    format: 'der',
    type: 'spki',
  });
}

export function loadEd25519Signature(signature: string): Buffer {
  const trimmed = signature.trim();
  if (/^[0-9a-fA-F]{128}$/.test(trimmed)) return Buffer.from(trimmed, 'hex');
  const decoded = Buffer.from(trimmed, 'base64');
  if (decoded.length !== 64) throw new Error('Cryptographic signature mismatch');
  return decoded;
}

export function verifyEd25519(message: string, signature: string, publicKeyMaterial: string): boolean {
  try {
    const key = spkiFromRaw(rawEd25519PublicKey(publicKeyMaterial));
    const sig = loadEd25519Signature(signature);
    return crypto.verify(null, Buffer.from(message, 'utf8'), key, sig);
  } catch {
    return false;
  }
}

export async function verifyEd25519WebCrypto(message: string, signature: string, publicKeyMaterial: string): Promise<boolean> {
  const raw = rawEd25519PublicKey(publicKeyMaterial);
  const key = await crypto.subtle.importKey('raw', raw, { name: 'Ed25519' }, false, ['verify']);
  const sig = loadEd25519Signature(signature);
  return crypto.subtle.verify({ name: 'Ed25519' }, key, sig, Buffer.from(message, 'utf8'));
}

async function verifyWithBosunWasm(message: string, signature: string, publicKeyMaterial: string): Promise<boolean | null> {
  try {
    const fsMod = await import(/* @vite-ignore */ 'node:fs');
    const pathMod = await import(/* @vite-ignore */ 'node:path');
    const fromEnv = process.env.BOSUN_CORE_WASM;
    const candidate = fromEnv || pathMod.resolve('packages/core/wasm/bosun-core.wasm');
    if (!fsMod.existsSync(candidate)) return null;
    const bytes = fsMod.readFileSync(candidate);
    const mod = await WebAssembly.instantiate(bytes, {});
    const verify = mod.instance.exports.verify_ed25519;
    if (typeof verify !== 'function') return null;
    const raw = rawEd25519PublicKey(publicKeyMaterial);
    const sig = loadEd25519Signature(signature);
    const result = (verify as (msg: Uint8Array, sig: Uint8Array, key: Uint8Array) => unknown)(Buffer.from(message, 'utf8'), sig, raw);
    return result === 1 || result === true;
  } catch {
    return null;
  }
}

export async function verifySupporterProof(message: string, signature: string, publicKeyMaterial: string): Promise<boolean> {
  const wasm = await verifyWithBosunWasm(message, signature, publicKeyMaterial);
  if (wasm !== null) return wasm;
  try {
    return await verifyEd25519WebCrypto(message, signature, publicKeyMaterial);
  } catch {
    return verifyEd25519(message, signature, publicKeyMaterial);
  }
}

export function signSupporter(claims: SupporterClaims, privateKeyPem: string): string {
  const key = crypto.createPrivateKey(privateKeyPem);
  return crypto.sign(null, Buffer.from(canonicalSupporter(claims), 'utf8'), key).toString('hex');
}

export function encodeSupporterToken(claims: SupporterClaims, signature: string): string {
  const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  return `v1.${payload}.${signature}`;
}

export function decodeSupporterToken(token: string): { claims: SupporterClaims; signature: string } | null {
  const match = /^v1\.([A-Za-z0-9_-]+)\.([0-9a-fA-F]{128})$/.exec(token.trim());
  if (!match) return null;
  try {
    const claims = JSON.parse(Buffer.from(match[1], 'base64url').toString('utf8')) as SupporterClaims;
    if (!claims || typeof claims.key !== 'string' || typeof claims.email !== 'string') return null;
    if (typeof claims.handle !== 'string' || typeof claims.expiresAt !== 'string') return null;
    return { claims, signature: match[2] };
  } catch {
    return null;
  }
}

export async function verifySupporterToken(input: {
  token: string;
  publicKey: string;
  handle: string;
  noteId?: string;
  nowMs: number;
}): Promise<boolean> {
  const decoded = decodeSupporterToken(input.token);
  if (!decoded) return false;
  if (decoded.claims.handle.trim().toLowerCase() !== input.handle.trim().toLowerCase()) return false;
  const expiry = Date.parse(decoded.claims.expiresAt);
  if (Number.isNaN(expiry) || input.nowMs > expiry) return false;
  const noteGate = (decoded.claims.noteId || '*').trim();
  if (input.noteId && noteGate !== '*' && noteGate !== input.noteId) return false;
  const message = canonicalSupporter(decoded.claims);
  return verifySupporterProof(message, decoded.signature, input.publicKey);
}

export interface L402Macaroon {
  paymentHash: string;
  handle: string;
  noteId: string;
  amountCents: number;
  purpose: 'read' | 'inbox';
}

export interface L402Challenge {
  macaroon: string;
  invoice: string;
  header: string;
  preimage: string;
}

function macaroonSecret(secret: string): string {
  return sha256Key(secret);
}

function sha256Key(secret: string): string {
  return crypto.createHash('sha256').update(secret, 'utf8').digest('hex');
}

export function issueL402(input: {
  secret: string;
  handle: string;
  noteId: string;
  amountCents: number;
  purpose: 'read' | 'inbox';
}): L402Challenge {
  const preimage = crypto.randomBytes(32).toString('hex');
  const payload: L402Macaroon = {
    paymentHash: crypto.createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex'),
    handle: input.handle,
    noteId: input.noteId,
    amountCents: input.amountCents,
    purpose: input.purpose,
  };
  const macaroon = signMacaroon(payload, input.secret);
  const invoice = `lntb1pennant${payload.paymentHash.slice(0, 20)}`;
  const header = `L402 macaroon="${macaroon}", invoice="${invoice}"`;
  return { macaroon, invoice, header, preimage };
}

export function signMacaroon(payload: L402Macaroon, secret: string): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', macaroonSecret(secret)).update(body).digest('base64url');
  return `${body}.${sig}`;
}

export function verifyL402(authorization: string, secret: string, handle: string, noteId: string, purpose: 'read' | 'inbox'): L402Macaroon | null {
  const match = /^L402\s+([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+):([0-9a-fA-F]{64})$/i.exec(authorization.trim());
  if (!match) return null;
  const body = match[1];
  const sig = match[2];
  const preimage = match[3];
  const expected = crypto.createHmac('sha256', macaroonSecret(secret)).update(body).digest('base64url');
  const left = Buffer.from(expected);
  const right = Buffer.from(sig);
  if (left.length !== right.length || !crypto.timingSafeEqual(left, right)) return null;
  let payload: L402Macaroon;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as L402Macaroon;
  } catch {
    return null;
  }
  if (payload.handle !== handle || payload.noteId !== noteId || payload.purpose !== purpose) return null;
  const hash = crypto.createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex');
  if (hash !== payload.paymentHash) return null;
  if (purpose === 'inbox' && payload.amountCents < 500) return null;
  return payload;
}
