/**
 * Pennant Hoist - Local QR device pairing
 *
 * Moves SessionVault credentials and column layout between devices.
 * AES-256-GCM with PBKDF2-SHA256, a 6 digit PIN, a random 96-bit IV,
 * and a 60 second expiresAt. The sealed payload can be drawn as a local
 * SVG QR code. No image host is contacted.
 * Saved Mastodon instance URLs and Matrix room IDs travel inside the
 * sealed snapshot. Tokens, passwords, and nsec values stay out of logs
 * and out of plain URLs.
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
export const QR_TRANSFER_NONCE_BYTES = 16;
export const QR_TRANSFER_MAX_CLOCK_SKEW_MS = 30_000;
export const QR_TRANSFER_ALG = 'AES-256-GCM';
export const QR_TRANSFER_KDF = 'PBKDF2-SHA256';
export const QR_TRANSFER_AAD_PREFIX = 'pennant-qr-v1:';

const MAX_PROFILES = 64;
const MAX_COLUMNS = 64;
const MAX_RELAYS = 16;
const MAX_HEADERS = 16;
const MAX_CIPHERTEXT_BYTES = 65_536;
const MAX_REPLAY_ENTRIES = 1024;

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
  nonce: string;
  ciphertext: string;
  expiresAt: number;
}

export interface OpenQrTransferOptions {
  replayCache?: QrReplayCache | null;
}

export class QrReplayCache {
  private readonly seen = new Map<string, number>();

  prune(nowMs = Date.now()): void {
    for (const [nonce, expiresAt] of this.seen) {
      if (nowMs >= expiresAt) {
        this.seen.delete(nonce);
      }
    }
  }

  has(nonce: string, nowMs = Date.now()): boolean {
    this.prune(nowMs);
    return this.seen.has(nonce);
  }

  consume(nonce: string, expiresAt: number, nowMs = Date.now()): boolean {
    this.prune(nowMs);
    if (this.seen.has(nonce)) return false;
    if (this.seen.size >= MAX_REPLAY_ENTRIES) {
      const oldest = this.seen.keys().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    this.seen.set(nonce, expiresAt);
    return true;
  }

  clear(): void {
    this.seen.clear();
  }
}

const defaultReplayCache = new QrReplayCache();

export function clearQrReplayCache(): void {
  defaultReplayCache.clear();
}

const ENVELOPE_KEYS = ['v', 'alg', 'kdf', 'iterations', 'salt', 'iv', 'nonce', 'ciphertext', 'expiresAt'];
const RECORD_KEYS = ['v', 'nonce', 'expiresAt', 'deploymentMode', 'profiles', 'columns'];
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

function hasControlChars(value: string): boolean {
  return /[\x00-\x1f\x7f]/.test(value);
}

function requiredString(value: unknown, max: number): string {
  if (typeof value !== 'string' || hasControlChars(value)) throw malformed();
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) throw malformed();
  return trimmed;
}

function optionalString(value: unknown, max: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || hasControlChars(value) || value.length > max) throw malformed();
  return value;
}

function readUrl(value: unknown, max: number, protocols: readonly string[]): string {
  const raw = requiredString(value, max);
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw malformed();
  }
  if (!protocols.includes(parsed.protocol)) throw malformed();
  return raw;
}

function readRelayList(value: unknown, maxItems: number, maxLen: number): string[] {
  if (!Array.isArray(value) || value.length > maxItems) throw malformed();
  return value.map((entry) => readUrl(entry, maxLen, ['wss:', 'ws:']));
}

function readHeaders(value: unknown): Record<string, string> {
  if (!isPlainObject(value)) throw malformed();
  const keys = Object.keys(value);
  if (keys.length === 0 || keys.length > MAX_HEADERS) throw malformed();
  const headers: Record<string, string> = {};
  for (const key of keys) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') throw malformed();
    if (!/^[A-Za-z0-9-]+$/.test(key) || key.length > 80) throw malformed();
    const headerValue = value[key];
    if (
      typeof headerValue !== 'string'
      || hasControlChars(headerValue)
      || headerValue.length < 1
      || headerValue.length > 500
    ) {
      throw malformed();
    }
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
      instance: readUrl(value.mastodon.instance, 500, ['https:', 'http:']),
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
    const pdsUrl = value.atproto.pdsUrl === undefined
      ? undefined
      : readUrl(value.atproto.pdsUrl, 500, ['https:', 'http:']);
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
    if (value.nostr.relays !== undefined) nostr.relays = readRelayList(value.nostr.relays, MAX_RELAYS, 300);
    if (Object.keys(nostr).length === 0) throw malformed();
    profile.nostr = nostr;
  }
  if (value.matrix !== undefined) {
    if (!isPlainObject(value.matrix)) throw malformed();
    assertKeys(value.matrix, ['token', 'homeserver', 'roomId', 'userId']);
    const matrix: DeviceMatrixCredentials = {
      token: requiredString(value.matrix.token, 4096),
      homeserver: readUrl(value.matrix.homeserver, 500, ['https:', 'http:']),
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
  if (!Number.isSafeInteger(value.expiresAt) || (value.expiresAt as number) <= 0) throw malformed();
  decodeBase64(value.salt, QR_TRANSFER_SALT_BYTES);
  decodeBase64(value.iv, QR_TRANSFER_IV_BYTES);
  decodeBase64(value.nonce, QR_TRANSFER_NONCE_BYTES);
  decodeBase64(value.ciphertext, null);
  return value as unknown as QrTransferEnvelope;
}

function readRecord(value: unknown, expiresAt: number, nonce: string): DeviceSnapshot {
  if (!isPlainObject(value)) throw malformed();
  assertKeys(value, RECORD_KEYS);
  if (value.v !== QR_TRANSFER_VERSION) throw malformed();
  if (value.nonce !== nonce) throw malformed();
  if (value.expiresAt !== expiresAt) throw malformed();
  return assertDeviceSnapshot({
    deploymentMode: value.deploymentMode,
    profiles: value.profiles,
    columns: value.columns,
  });
}

function buildQrAad(params: {
  v: number;
  alg: string;
  kdf: string;
  iterations: number;
  salt: string;
  iv: string;
  nonce: string;
  expiresAt: number;
}): Uint8Array {
  return new TextEncoder().encode(
    `${QR_TRANSFER_AAD_PREFIX}${params.v}:${params.alg}:${params.kdf}:${params.iterations}:${params.salt}:${params.iv}:${params.nonce}:${params.expiresAt}`,
  );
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

export async function encryptQrPlaintext(
  record: unknown,
  pin: string,
  expiresAt: number,
  nonce?: string,
): Promise<QrTransferEnvelope> {
  assertPin(pin);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0) throw malformed();
  const cryptoApi = platformCrypto();
  const saltBytes = randomBytes(cryptoApi, QR_TRANSFER_SALT_BYTES);
  const ivBytes = randomBytes(cryptoApi, QR_TRANSFER_IV_BYTES);
  const nonceStr = nonce === undefined
    ? encodeBase64(randomBytes(cryptoApi, QR_TRANSFER_NONCE_BYTES))
    : (decodeBase64(nonce, QR_TRANSFER_NONCE_BYTES), nonce);
  const salt = encodeBase64(saltBytes);
  const iv = encodeBase64(ivBytes);
  const key = await deriveKey(cryptoApi, pin, saltBytes);
  const plaintext = new TextEncoder().encode(JSON.stringify(record));
  const aad = buildQrAad({
    v: QR_TRANSFER_VERSION,
    alg: QR_TRANSFER_ALG,
    kdf: QR_TRANSFER_KDF,
    iterations: QR_TRANSFER_PBKDF2_ITERATIONS,
    salt,
    iv,
    nonce: nonceStr,
    expiresAt,
  });
  let cipher: ArrayBuffer;
  try {
    cipher = await cryptoApi.subtle.encrypt(
      {
        name: 'AES-GCM',
        iv: exactBuffer(ivBytes),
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
    salt,
    iv,
    nonce: nonceStr,
    ciphertext: encodeBase64(new Uint8Array(cipher)),
    expiresAt,
  };
}

export async function sealQrTransfer(snapshot: DeviceSnapshot, pin: string, nowMs = Date.now()): Promise<QrTransferEnvelope> {
  assertPin(pin);
  if (!Number.isFinite(nowMs)) throw malformed();
  const clean = assertDeviceSnapshot(snapshot);
  const expiresAt = Math.trunc(nowMs) + QR_TRANSFER_TTL_MS;
  const nonce = encodeBase64(randomBytes(platformCrypto(), QR_TRANSFER_NONCE_BYTES));
  return encryptQrPlaintext({
    v: QR_TRANSFER_VERSION,
    nonce,
    expiresAt,
    deploymentMode: clean.deploymentMode,
    profiles: clean.profiles,
    columns: clean.columns,
  }, pin, expiresAt, nonce);
}

export async function openQrTransfer(
  envelope: unknown,
  pin: string,
  nowMs = Date.now(),
  options?: OpenQrTransferOptions,
): Promise<DeviceSnapshot> {
  assertPin(pin);
  if (!Number.isFinite(nowMs)) throw malformed();
  const packed = readEnvelope(envelope);
  if (nowMs >= packed.expiresAt) {
    throw new QrTransferError('expired', 'Pairing payload expired');
  }
  const cache = options?.replayCache === undefined ? defaultReplayCache : options.replayCache;
  if (cache && cache.has(packed.nonce, nowMs)) {
    throw new QrTransferError('rejected', 'Pairing payload has already been used');
  }
  const cryptoApi = platformCrypto();
  const salt = decodeBase64(packed.salt, QR_TRANSFER_SALT_BYTES);
  const iv = decodeBase64(packed.iv, QR_TRANSFER_IV_BYTES);
  const ciphertext = decodeBase64(packed.ciphertext, null);
  const key = await deriveKey(cryptoApi, pin, salt);
  const aad = buildQrAad({
    v: packed.v,
    alg: packed.alg,
    kdf: packed.kdf,
    iterations: packed.iterations,
    salt: packed.salt,
    iv: packed.iv,
    nonce: packed.nonce,
    expiresAt: packed.expiresAt,
  });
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
  const snapshot = readRecord(parsed, packed.expiresAt, packed.nonce);
  if (packed.expiresAt - nowMs > QR_TRANSFER_TTL_MS + QR_TRANSFER_MAX_CLOCK_SKEW_MS) {
    throw malformed();
  }
  if (cache && !cache.consume(packed.nonce, packed.expiresAt, nowMs)) {
    throw new QrTransferError('rejected', 'Pairing payload has already been used');
  }
  return snapshot;
}

export async function exportSessionQr(vault: QrSessionVault, pin: string, nowMs = Date.now()): Promise<QrTransferEnvelope> {
  return sealQrTransfer(vault.captureDeviceSnapshot(), pin, nowMs);
}

export async function importSessionQr(
  vault: QrSessionVault,
  envelope: unknown,
  pin: string,
  nowMs = Date.now(),
  options?: OpenQrTransferOptions,
): Promise<DeviceSnapshot> {
  const snapshot = await openQrTransfer(envelope, pin, nowMs, options);
  vault.applyDeviceSnapshot(snapshot);
  return vault.captureDeviceSnapshot();
}

export function qrTransferSecondsLeft(expiresAt: number, nowMs: number): number {
  if (!Number.isFinite(expiresAt) || !Number.isFinite(nowMs)) return 0;
  const delta = expiresAt - nowMs;
  if (delta <= 0) return 0;
  return Math.ceil(delta / 1000);
}

const QR_ECC_L = [-1, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30];
const QR_ECC_M = [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28];
const QR_BLK_L = [-1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25];
const QR_BLK_M = [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49];
const QR_EXP = new Uint8Array(512);
const QR_LOG = new Uint8Array(256);

(function initQrField(): void {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    QR_EXP[i] = x;
    QR_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) QR_EXP[i] = QR_EXP[i - 255];
})();

function qrMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return QR_EXP[QR_LOG[a] + QR_LOG[b]];
}

function qrRawModules(version: number): number {
  let result = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const numAlign = Math.floor(version / 7) + 2;
    result -= (25 * numAlign - 10) * numAlign - 55;
    if (version >= 7) result -= 36;
  }
  return result;
}

function qrDataCodewords(version: number, ecl: 'L' | 'M'): number {
  const ecc = ecl === 'L' ? QR_ECC_L : QR_ECC_M;
  const blocks = ecl === 'L' ? QR_BLK_L : QR_BLK_M;
  return Math.floor(qrRawModules(version) / 8) - ecc[version] * blocks[version];
}

function qrByteCapacity(version: number, ecl: 'L' | 'M'): number {
  const countBits = version <= 9 ? 8 : 16;
  return Math.floor((qrDataCodewords(version, ecl) * 8 - 4 - countBits) / 8);
}

function qrRemainder(data: number[], degree: number): number[] {
  const divisor = new Array<number>(degree).fill(0);
  divisor[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i += 1) {
    for (let j = 0; j < divisor.length; j += 1) {
      divisor[j] = qrMul(divisor[j], root);
      if (j + 1 < divisor.length) divisor[j] ^= divisor[j + 1];
    }
    root = qrMul(root, 0x02);
  }
  const result = new Array<number>(divisor.length).fill(0);
  for (let k = 0; k < data.length; k += 1) {
    const factor = (data[k] ^ result[0]) & 0xff;
    result.copyWithin(0, 1);
    result[result.length - 1] = 0;
    for (let i = 0; i < result.length; i += 1) result[i] ^= qrMul(divisor[i] & 0xff, factor);
  }
  return result;
}

function qrChoose(byteLen: number): { version: number; ecl: 'L' | 'M' } {
  const levels: Array<'M' | 'L'> = ['M', 'L'];
  for (const ecl of levels) {
    for (let version = 1; version <= 40; version += 1) {
      if (byteLen <= qrByteCapacity(version, ecl)) return { version, ecl };
    }
  }
  throw new QrTransferError('malformed', 'Pairing payload is too large for a QR code');
}

function qrPushBits(bits: number[], value: number, length: number): void {
  for (let i = length - 1; i >= 0; i -= 1) bits.push((value >>> i) & 1);
}

function qrAlignPos(version: number): number[] {
  if (version === 1) return [];
  const numAlign = Math.floor(version / 7) + 2;
  const step = version === 32 ? 26 : Math.ceil((version * 4 + 4) / (numAlign * 2 - 2)) * 2;
  const result = [6];
  for (let pos = version * 4 + 10; result.length < numAlign; pos -= step) result.splice(1, 0, pos);
  return result;
}

function qrSetFn(modules: boolean[][], fn: boolean[][], x: number, y: number, dark: boolean): void {
  modules[y][x] = dark;
  fn[y][x] = true;
}

function qrFinder(modules: boolean[][], fn: boolean[][], ox: number, oy: number, size: number): void {
  for (let dy = -1; dy <= 7; dy += 1) {
    for (let dx = -1; dx <= 7; dx += 1) {
      const x = ox + dx;
      const y = oy + dy;
      if (x < 0 || y < 0 || x >= size || y >= size) continue;
      const inside = dx >= 0 && dx <= 6 && dy >= 0 && dy <= 6;
      const dark = inside && (dx === 0 || dx === 6 || dy === 0 || dy === 6 || (dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4));
      qrSetFn(modules, fn, x, y, dark);
    }
  }
}

function qrFormatBits(ecl: 'L' | 'M', mask: number): number {
  const data = ((ecl === 'L' ? 1 : 0) << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i += 1) rem = ((rem << 1) ^ ((rem >>> 9) * 0x537)) >>> 0;
  return (((data << 10) | rem) ^ 0x5412) & 0x7fff;
}

function qrPaintFormat(modules: boolean[][], ecl: 'L' | 'M', mask: number): void {
  const size = modules.length;
  const bits = qrFormatBits(ecl, mask);
  const bit = (i: number) => ((bits >>> i) & 1) !== 0;
  for (let i = 0; i <= 5; i += 1) modules[i][8] = bit(i);
  modules[7][8] = bit(6);
  modules[8][8] = bit(7);
  modules[8][7] = bit(8);
  for (let i = 9; i < 15; i += 1) modules[8][14 - i] = bit(i);
  for (let i = 0; i < 8; i += 1) modules[8][size - 1 - i] = bit(i);
  for (let i = 8; i < 15; i += 1) modules[size - 15 + i][8] = bit(i);
  modules[size - 8][8] = true;
}

function qrMaskBit(mask: number, x: number, y: number): boolean {
  switch (mask) {
    case 0: return (x + y) % 2 === 0;
    case 1: return y % 2 === 0;
    case 2: return x % 3 === 0;
    case 3: return (x + y) % 3 === 0;
    case 4: return (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0;
    case 5: return ((x * y) % 2) + ((x * y) % 3) === 0;
    case 6: return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
    default: return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
  }
}

function qrAddHistory(run: number, history: number[], size: number): void {
  let current = run;
  if (history[0] === 0) current += size;
  history.pop();
  history.unshift(current);
}

function qrCountFinder(history: number[]): number {
  const n = history[1];
  const core = n > 0 && history[2] === n && history[3] === n * 3 && history[4] === n && history[5] === n;
  let score = 0;
  if (core && history[0] >= n * 4 && history[6] >= n) score += 1;
  if (core && history[6] >= n * 4 && history[0] >= n) score += 1;
  return score;
}

function qrEndFinder(color: boolean, run: number, history: number[], size: number): number {
  let current = run;
  if (color) {
    qrAddHistory(current, history, size);
    current = 0;
  }
  current += size;
  qrAddHistory(current, history, size);
  return qrCountFinder(history);
}

function qrPenalty(modules: boolean[][]): number {
  const size = modules.length;
  let score = 0;
  for (let y = 0; y < size; y += 1) {
    let color = false;
    let run = 0;
    const history = [0, 0, 0, 0, 0, 0, 0];
    for (let x = 0; x < size; x += 1) {
      if (modules[y][x] === color) {
        run += 1;
        if (run === 5) score += 3;
        else if (run > 5) score += 1;
      } else {
        qrAddHistory(run, history, size);
        if (!color) score += qrCountFinder(history) * 40;
        color = modules[y][x];
        run = 1;
      }
    }
    score += qrEndFinder(color, run, history, size) * 40;
  }
  for (let x = 0; x < size; x += 1) {
    let color = false;
    let run = 0;
    const history = [0, 0, 0, 0, 0, 0, 0];
    for (let y = 0; y < size; y += 1) {
      if (modules[y][x] === color) {
        run += 1;
        if (run === 5) score += 3;
        else if (run > 5) score += 1;
      } else {
        qrAddHistory(run, history, size);
        if (!color) score += qrCountFinder(history) * 40;
        color = modules[y][x];
        run = 1;
      }
    }
    score += qrEndFinder(color, run, history, size) * 40;
  }
  for (let y = 0; y < size - 1; y += 1) {
    for (let x = 0; x < size - 1; x += 1) {
      const color = modules[y][x];
      if (color === modules[y][x + 1] && color === modules[y + 1][x] && color === modules[y + 1][x + 1]) score += 3;
    }
  }
  let dark = 0;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) if (modules[y][x]) dark += 1;
  }
  const total = size * size;
  const balance = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1;
  return score + balance * 10;
}

function qrModules(payload: string): boolean[][] {
  const bytes = Array.from(new TextEncoder().encode(payload));
  const picked = qrChoose(bytes.length);
  const version = picked.version;
  const ecl = picked.ecl;
  const countBits = version <= 9 ? 8 : 16;
  const capacity = qrDataCodewords(version, ecl) * 8;
  const bits: number[] = [];
  qrPushBits(bits, 0x4, 4);
  qrPushBits(bits, bytes.length, countBits);
  for (const value of bytes) qrPushBits(bits, value, 8);
  qrPushBits(bits, 0, Math.min(4, capacity - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);
  const pads = [0xec, 0x11];
  let pad = 0;
  while (bits.length < capacity) {
    qrPushBits(bits, pads[pad], 8);
    pad ^= 1;
  }
  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let value = 0;
    for (let j = 0; j < 8; j += 1) value = (value << 1) | bits[i + j];
    data.push(value);
  }
  const raw = Math.floor(qrRawModules(version) / 8);
  const numBlocks = ecl === 'L' ? QR_BLK_L[version] : QR_BLK_M[version];
  const eccLen = ecl === 'L' ? QR_ECC_L[version] : QR_ECC_M[version];
  const shortBlocks = numBlocks - (raw % numBlocks);
  const shortLen = Math.floor(raw / numBlocks) - eccLen;
  const blocks: number[][] = [];
  const ecc: number[][] = [];
  let offset = 0;
  for (let i = 0; i < numBlocks; i += 1) {
    const len = shortLen + (i < shortBlocks ? 0 : 1);
    const block = data.slice(offset, offset + len);
    offset += len;
    blocks.push(block);
    ecc.push(qrRemainder(block, eccLen));
  }
  const codewords: number[] = [];
  for (let i = 0; i < shortLen + 1; i += 1) {
    for (let j = 0; j < numBlocks; j += 1) {
      if (i < blocks[j].length) codewords.push(blocks[j][i]);
    }
  }
  for (let i = 0; i < eccLen; i += 1) {
    for (let j = 0; j < numBlocks; j += 1) codewords.push(ecc[j][i]);
  }
  const size = version * 4 + 17;
  const modules = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const fn = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  qrFinder(modules, fn, 0, 0, size);
  qrFinder(modules, fn, size - 7, 0, size);
  qrFinder(modules, fn, 0, size - 7, size);
  const align = qrAlignPos(version);
  for (const y of align) {
    for (const x of align) {
      if (fn[y][x]) continue;
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          qrSetFn(modules, fn, x + dx, y + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }
    }
  }
  for (let i = 0; i < size; i += 1) {
    if (!fn[6][i]) qrSetFn(modules, fn, i, 6, i % 2 === 0);
    if (!fn[i][6]) qrSetFn(modules, fn, 6, i, i % 2 === 0);
  }
  qrSetFn(modules, fn, 8, size - 8, true);
  for (let i = 0; i < 9; i += 1) {
    if (!fn[8][i]) qrSetFn(modules, fn, i, 8, false);
    if (!fn[i][8]) qrSetFn(modules, fn, 8, i, false);
  }
  for (let i = 0; i < 8; i += 1) qrSetFn(modules, fn, size - 1 - i, 8, false);
  for (let i = 0; i < 7; i += 1) qrSetFn(modules, fn, 8, size - 7 + i, false);
  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i += 1) rem = ((rem << 1) ^ ((rem >>> 11) * 0x1f25)) >>> 0;
    const verBits = ((version << 12) | rem) >>> 0;
    for (let i = 0; i < 18; i += 1) {
      const dark = ((verBits >>> i) & 1) !== 0;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      qrSetFn(modules, fn, a, b, dark);
      qrSetFn(modules, fn, b, a, dark);
    }
  }
  let bitIndex = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert += 1) {
      for (let j = 0; j < 2; j += 1) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (fn[y][x] || bitIndex >= codewords.length * 8) continue;
        const dark = ((codewords[bitIndex >>> 3] >>> (7 - (bitIndex & 7))) & 1) !== 0;
        modules[y][x] = dark;
        bitIndex += 1;
      }
    }
  }
  let bestMask = 0;
  let bestScore = Number.POSITIVE_INFINITY;
  let best: boolean[][] | null = null;
  for (let mask = 0; mask < 8; mask += 1) {
    const grid = modules.map((row) => row.slice());
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        if (!fn[y][x] && qrMaskBit(mask, x, y)) grid[y][x] = !grid[y][x];
      }
    }
    qrPaintFormat(grid, ecl, mask);
    const score = qrPenalty(grid);
    if (score < bestScore) {
      bestScore = score;
      bestMask = mask;
      best = grid;
    }
  }
  if (!best) throw new QrTransferError('malformed', 'Pairing payload schema is malformed');
  void bestMask;
  return best;
}

function xmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function renderPairingQrSvg(
  payload: string,
  options?: { label?: string; size?: number },
): string {
  if (typeof payload !== 'string' || payload.length === 0) {
    throw new QrTransferError('malformed', 'Pairing payload schema is malformed');
  }
  if (options?.label !== undefined && (options.label.length === 0 || options.label.length > 80)) {
    throw new QrTransferError('malformed', 'Pairing payload schema is malformed');
  }
  if (options?.size !== undefined && (!Number.isInteger(options.size) || options.size < 32 || options.size > 1024)) {
    throw new QrTransferError('malformed', 'Pairing payload schema is malformed');
  }
  const modules = qrModules(payload);
  const quiet = 4;
  const size = modules.length + quiet * 2;
  let path = '';
  for (let y = 0; y < modules.length; y += 1) {
    let x = 0;
    while (x < modules[y].length) {
      if (!modules[y][x]) {
        x += 1;
        continue;
      }
      const start = x;
      while (x < modules[y].length && modules[y][x]) x += 1;
      const px = start + quiet;
      const py = y + quiet;
      const width = x - start;
      path += `M${px} ${py}h${width}v1h-${width}z`;
    }
  }
  const label = options?.label ? xmlAttr(options.label) : 'Pairing QR code';
  const sizePx = options?.size ? String(options.size) : '240';
  return `<svg viewBox="0 0 ${size} ${size}" width="${sizePx}" height="${sizePx}" shape-rendering="crispEdges" role="img" aria-label="${label}"><rect width="${size}" height="${size}" fill="#ffffff"/><path fill="#000000" d="${path}"/></svg>`;
}
