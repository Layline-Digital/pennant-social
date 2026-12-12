/**
 * Pennant Hoist - Local QR device pairing
 *
 * Moves SessionVault credentials and column layout between devices.
 * AES-256-GCM with PBKDF2-SHA256, a 6 digit PIN, a random 96-bit IV,
 * and a 60 second expiresAt. No network call is required.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import { webcrypto as nodeWebCrypto } from 'node:crypto';

export const QR_TRANSFER_VERSION = 1;
export const QR_TRANSFER_TTL_MS = 60_000;
export const QR_TRANSFER_PBKDF2_ITERATIONS = 100_000;
export const QR_TRANSFER_IV_BYTES = 12;
export const QR_TRANSFER_SALT_BYTES = 16;
export const QR_TRANSFER_ALG = 'AES-256-GCM';
export const QR_TRANSFER_KDF = 'PBKDF2-SHA256';
export const QR_TRANSFER_AAD_PREFIX = 'pennant-qr-v1:';

const MAX_PROFILES = 64;
const MAX_COLUMNS = 64;
const MAX_RELAYS = 16;
const MAX_HEADERS = 16;
const MAX_CIPHERTEXT_BYTES = 65_536;

export type QrDeploymentMode = 'local' | 'self-hosted' | 'hosted';
export type QrTransferFailure = 'expired' | 'malformed' | 'rejected';

export class QrTransferError extends Error {
  readonly code: QrTransferFailure;

  constructor(code: QrTransferFailure, message: string) {
    super(message);
    this.name = 'QrTransferError';
    this.code = code;
  }
}

export interface DeviceColumn {
  id: string;
  label: string;
  protocol: string;
  badge?: string;
  sub?: string;
  query?: string;
  account?: string;
}

export interface DeviceMastodonCredentials {
  token: string;
  instance: string;
}

export interface DeviceAtprotoCredentials {
  handle: string;
  password?: string;
  accessJwt?: string;
  refreshJwt?: string;
  did?: string;
  pdsUrl?: string;
}

export interface DeviceNostrCredentials {
  nsec?: string;
  hexPrivateKey?: string;
  npub?: string;
  pubkey?: string;
  relays?: string[];
}

export interface DeviceMatrixCredentials {
  token: string;
  homeserver: string;
  roomId?: string;
  userId?: string;
}

export interface DeviceProfile {
  profileId: string;
  name?: string;
  mastodon?: DeviceMastodonCredentials;
  atproto?: DeviceAtprotoCredentials;
  nostr?: DeviceNostrCredentials;
  matrix?: DeviceMatrixCredentials;
  customHeaders?: Record<string, string>;
}

export interface DeviceSnapshot {
  deploymentMode: QrDeploymentMode;
  profiles: DeviceProfile[];
  columns: DeviceColumn[];
}

export interface QrSessionVault {
  captureDeviceSnapshot(): DeviceSnapshot;
  applyDeviceSnapshot(snapshot: DeviceSnapshot): void;
}

export interface QrTransferEnvelope {
  v: number;
  alg: string;
  kdf: string;
  iterations: number;
  salt: string;
  iv: string;
  ciphertext: string;
  expiresAt: number;
}

const ENVELOPE_KEYS = ['v', 'alg', 'kdf', 'iterations', 'salt', 'iv', 'ciphertext', 'expiresAt'];
const RECORD_KEYS = ['v', 'expiresAt', 'deploymentMode', 'profiles', 'columns'];
const PROFILE_KEYS = ['profileId', 'name', 'mastodon', 'atproto', 'nostr', 'matrix', 'customHeaders'];
const COLUMN_KEYS = ['id', 'label', 'protocol', 'badge', 'sub', 'query', 'account'];

function platformCrypto(): Crypto {
  const browserCrypto = globalThis.crypto;
  if (
    browserCrypto
    && typeof browserCrypto.getRandomValues === 'function'
    && browserCrypto.subtle
    && typeof browserCrypto.subtle.encrypt === 'function'
    && typeof browserCrypto.subtle.decrypt === 'function'
    && typeof browserCrypto.subtle.deriveKey === 'function'
  ) {
    return browserCrypto;
  }
  return nodeWebCrypto as Crypto;
}

function malformed(): QrTransferError {
  return new QrTransferError('malformed', 'Pairing payload schema is malformed');
}

function exactBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function encodeBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

function decodeBase64(value: unknown, expectedLength: number | null): Uint8Array {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 !== 0) {
    throw malformed();
  }
  const decoded = Buffer.from(value, 'base64');
  if (encodeBase64(decoded) !== value) throw malformed();
  if (expectedLength !== null && decoded.length !== expectedLength) throw malformed();
  if (expectedLength === null && (decoded.length < 16 || decoded.length > MAX_CIPHERTEXT_BYTES)) throw malformed();
  return new Uint8Array(decoded);
}

function assertPin(pin: unknown): asserts pin is string {
  if (typeof pin !== 'string' || !/^\d{6}$/.test(pin)) {
    throw new QrTransferError('malformed', 'Pairing PIN must be 6 digits');
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertKeys(record: Record<string, unknown>, allowed: string[]): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) throw malformed();
  }
}

function requiredString(value: unknown, max: number): string {
  if (typeof value !== 'string') throw malformed();
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) throw malformed();
  return trimmed;
}

function optionalString(value: unknown, max: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > max) throw malformed();
  return value;
}

function readStringList(value: unknown, maxItems: number, maxLen: number): string[] {
  if (!Array.isArray(value) || value.length > maxItems) throw malformed();
  return value.map((entry) => requiredString(entry, maxLen));
}

function readHeaders(value: unknown): Record<string, string> {
  if (!isPlainObject(value)) throw malformed();
  const keys = Object.keys(value);
  if (keys.length === 0 || keys.length > MAX_HEADERS) throw malformed();
  const headers: Record<string, string> = {};
  for (const key of keys) {
    if (!key.trim() || key.length > 80) throw malformed();
    const headerValue = value[key];
    if (typeof headerValue !== 'string' || headerValue.length < 1 || headerValue.length > 500) throw malformed();
    headers[key] = headerValue;
  }
  return headers;
}

function readProfile(value: unknown): DeviceProfile {
  if (!isPlainObject(value)) throw malformed();
  assertKeys(value, PROFILE_KEYS);
  const profile: DeviceProfile = { profileId: requiredString(value.profileId, 128) };
  const name = optionalString(value.name, 200);
  if (name !== undefined) {
    if (!name.trim()) throw malformed();
    profile.name = name;
  }
  if (value.mastodon !== undefined) {
    if (!isPlainObject(value.mastodon)) throw malformed();
    assertKeys(value.mastodon, ['token', 'instance']);
    profile.mastodon = {
      token: requiredString(value.mastodon.token, 4096),
      instance: requiredString(value.mastodon.instance, 500),
    };
  }
  if (value.atproto !== undefined) {
    if (!isPlainObject(value.atproto)) throw malformed();
    assertKeys(value.atproto, ['handle', 'password', 'accessJwt', 'refreshJwt', 'did', 'pdsUrl']);
    const atproto: DeviceAtprotoCredentials = { handle: requiredString(value.atproto.handle, 300) };
    const password = optionalString(value.atproto.password, 4096);
    const accessJwt = optionalString(value.atproto.accessJwt, 4096);
    const refreshJwt = optionalString(value.atproto.refreshJwt, 4096);
    const did = optionalString(value.atproto.did, 300);
    const pdsUrl = optionalString(value.atproto.pdsUrl, 500);
    if (password !== undefined) atproto.password = password;
    if (accessJwt !== undefined) atproto.accessJwt = accessJwt;
    if (refreshJwt !== undefined) atproto.refreshJwt = refreshJwt;
    if (did !== undefined) atproto.did = did;
    if (pdsUrl !== undefined) atproto.pdsUrl = pdsUrl;
    profile.atproto = atproto;
  }
  if (value.nostr !== undefined) {
    if (!isPlainObject(value.nostr)) throw malformed();
    assertKeys(value.nostr, ['nsec', 'hexPrivateKey', 'npub', 'pubkey', 'relays']);
    const nostr: DeviceNostrCredentials = {};
    const nsec = optionalString(value.nostr.nsec, 200);
    const hexPrivateKey = optionalString(value.nostr.hexPrivateKey, 128);
    const npub = optionalString(value.nostr.npub, 200);
    const pubkey = optionalString(value.nostr.pubkey, 128);
    if (nsec !== undefined) nostr.nsec = nsec;
    if (hexPrivateKey !== undefined) nostr.hexPrivateKey = hexPrivateKey;
    if (npub !== undefined) nostr.npub = npub;
    if (pubkey !== undefined) nostr.pubkey = pubkey;
    if (value.nostr.relays !== undefined) nostr.relays = readStringList(value.nostr.relays, MAX_RELAYS, 300);
    if (Object.keys(nostr).length === 0) throw malformed();
    profile.nostr = nostr;
  }
  if (value.matrix !== undefined) {
    if (!isPlainObject(value.matrix)) throw malformed();
    assertKeys(value.matrix, ['token', 'homeserver', 'roomId', 'userId']);
    const matrix: DeviceMatrixCredentials = {
      token: requiredString(value.matrix.token, 4096),
      homeserver: requiredString(value.matrix.homeserver, 500),
    };
    const roomId = optionalString(value.matrix.roomId, 300);
    const userId = optionalString(value.matrix.userId, 300);
    if (roomId !== undefined) matrix.roomId = roomId;
    if (userId !== undefined) matrix.userId = userId;
    profile.matrix = matrix;
  }
  if (value.customHeaders !== undefined) profile.customHeaders = readHeaders(value.customHeaders);
  return profile;
}

function readColumn(value: unknown): DeviceColumn {
  if (!isPlainObject(value)) throw malformed();
  assertKeys(value, COLUMN_KEYS);
  const column: DeviceColumn = {
    id: requiredString(value.id, 128),
    label: requiredString(value.label, 200),
    protocol: requiredString(value.protocol, 80),
  };
  const badge = optionalString(value.badge, 80);
  const sub = optionalString(value.sub, 300);
  const query = optionalString(value.query, 500);
  const account = optionalString(value.account, 200);
  if (badge !== undefined) column.badge = badge;
  if (sub !== undefined) column.sub = sub;
  if (query !== undefined) column.query = query;
  if (account !== undefined) column.account = account;
  return column;
}

export function assertDeviceSnapshot(value: unknown): DeviceSnapshot {
  if (!isPlainObject(value)) throw malformed();
  assertKeys(value, ['deploymentMode', 'profiles', 'columns']);
  if (value.deploymentMode !== 'local' && value.deploymentMode !== 'self-hosted' && value.deploymentMode !== 'hosted') {
    throw malformed();
  }
  if (!Array.isArray(value.profiles) || value.profiles.length > MAX_PROFILES) throw malformed();
  if (!Array.isArray(value.columns) || value.columns.length > MAX_COLUMNS) throw malformed();
  const profiles: DeviceProfile[] = [];
  const profileIds = new Set<string>();
  for (const entry of value.profiles) {
    const profile = readProfile(entry);
    const id = profile.profileId.toLowerCase();
    if (profileIds.has(id)) throw malformed();
    profileIds.add(id);
    profiles.push(profile);
  }
  const columns: DeviceColumn[] = [];
  const columnIds = new Set<string>();
  for (const entry of value.columns) {
    const column = readColumn(entry);
    if (columnIds.has(column.id)) throw malformed();
    columnIds.add(column.id);
    columns.push(column);
  }
  return {
    deploymentMode: value.deploymentMode,
    profiles,
    columns,
  };
}

function readEnvelope(value: unknown): QrTransferEnvelope {
  if (!isPlainObject(value)) throw malformed();
  assertKeys(value, ENVELOPE_KEYS);
  if (value.v !== QR_TRANSFER_VERSION) throw malformed();
  if (value.alg !== QR_TRANSFER_ALG || value.kdf !== QR_TRANSFER_KDF) throw malformed();
  if (value.iterations !== QR_TRANSFER_PBKDF2_ITERATIONS) throw malformed();
  if (!Number.isInteger(value.expiresAt) || (value.expiresAt as number) <= 0) throw malformed();
  decodeBase64(value.salt, QR_TRANSFER_SALT_BYTES);
  decodeBase64(value.iv, QR_TRANSFER_IV_BYTES);
  decodeBase64(value.ciphertext, null);
  return value as unknown as QrTransferEnvelope;
}

function readRecord(value: unknown, expiresAt: number): DeviceSnapshot {
  if (!isPlainObject(value)) throw malformed();
  assertKeys(value, RECORD_KEYS);
  if (value.v !== QR_TRANSFER_VERSION) throw malformed();
  if (value.expiresAt !== expiresAt) throw malformed();
  return assertDeviceSnapshot({
    deploymentMode: value.deploymentMode,
    profiles: value.profiles,
    columns: value.columns,
  });
}

async function deriveKey(cryptoApi: Crypto, pin: string, salt: Uint8Array): Promise<CryptoKey> {
  const material = await cryptoApi.subtle.importKey(
    'raw',
    exactBuffer(new TextEncoder().encode(pin)),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  return cryptoApi.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: exactBuffer(salt),
      iterations: QR_TRANSFER_PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

function randomBytes(cryptoApi: Crypto, size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  cryptoApi.getRandomValues(bytes);
  return bytes;
}

export async function encryptQrPlaintext(record: unknown, pin: string, expiresAt: number): Promise<QrTransferEnvelope> {
  assertPin(pin);
  if (!Number.isInteger(expiresAt) || expiresAt <= 0) throw malformed();
  const cryptoApi = platformCrypto();
  const salt = randomBytes(cryptoApi, QR_TRANSFER_SALT_BYTES);
  const iv = randomBytes(cryptoApi, QR_TRANSFER_IV_BYTES);
  const key = await deriveKey(cryptoApi, pin, salt);
  const plaintext = new TextEncoder().encode(JSON.stringify(record));
  const aad = new TextEncoder().encode(QR_TRANSFER_AAD_PREFIX + String(expiresAt));
  let cipher: ArrayBuffer;
  try {
    cipher = await cryptoApi.subtle.encrypt(
      {
        name: 'AES-GCM',
        iv: exactBuffer(iv),
        additionalData: exactBuffer(aad),
      },
      key,
      exactBuffer(plaintext),
    );
  } catch {
    throw new QrTransferError('rejected', 'Pairing PIN rejected or ciphertext was modified');
  }
  return {
    v: QR_TRANSFER_VERSION,
    alg: QR_TRANSFER_ALG,
    kdf: QR_TRANSFER_KDF,
    iterations: QR_TRANSFER_PBKDF2_ITERATIONS,
    salt: encodeBase64(salt),
    iv: encodeBase64(iv),
    ciphertext: encodeBase64(new Uint8Array(cipher)),
    expiresAt,
  };
}

export async function sealQrTransfer(snapshot: DeviceSnapshot, pin: string, nowMs = Date.now()): Promise<QrTransferEnvelope> {
  assertPin(pin);
  if (!Number.isFinite(nowMs)) throw malformed();
  const clean = assertDeviceSnapshot(snapshot);
  const expiresAt = Math.trunc(nowMs) + QR_TRANSFER_TTL_MS;
  return encryptQrPlaintext({
    v: QR_TRANSFER_VERSION,
    expiresAt,
    deploymentMode: clean.deploymentMode,
    profiles: clean.profiles,
    columns: clean.columns,
  }, pin, expiresAt);
}

export async function openQrTransfer(envelope: unknown, pin: string, nowMs = Date.now()): Promise<DeviceSnapshot> {
  assertPin(pin);
  if (!Number.isFinite(nowMs)) throw malformed();
  const packed = readEnvelope(envelope);
  if (nowMs >= packed.expiresAt) {
    throw new QrTransferError('expired', 'Pairing payload expired');
  }
  const cryptoApi = platformCrypto();
  const salt = decodeBase64(packed.salt, QR_TRANSFER_SALT_BYTES);
  const iv = decodeBase64(packed.iv, QR_TRANSFER_IV_BYTES);
  const ciphertext = decodeBase64(packed.ciphertext, null);
  const key = await deriveKey(cryptoApi, pin, salt);
  const aad = new TextEncoder().encode(QR_TRANSFER_AAD_PREFIX + String(packed.expiresAt));
  let plain: ArrayBuffer;
  try {
    plain = await cryptoApi.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: exactBuffer(iv),
        additionalData: exactBuffer(aad),
      },
      key,
      exactBuffer(ciphertext),
    );
  } catch {
    throw new QrTransferError('rejected', 'Pairing PIN rejected or ciphertext was modified');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(plain));
  } catch {
    throw malformed();
  }
  return readRecord(parsed, packed.expiresAt);
}

export async function exportSessionQr(vault: QrSessionVault, pin: string, nowMs = Date.now()): Promise<QrTransferEnvelope> {
  return sealQrTransfer(vault.captureDeviceSnapshot(), pin, nowMs);
}

export async function importSessionQr(
  vault: QrSessionVault,
  envelope: unknown,
  pin: string,
  nowMs = Date.now(),
): Promise<DeviceSnapshot> {
  const snapshot = await openQrTransfer(envelope, pin, nowMs);
  vault.applyDeviceSnapshot(snapshot);
  return vault.captureDeviceSnapshot();
}
