/**
 * Pennant Hoist - Protocol Onboarding Shortcuts, Batch Import, Revoke, and Update Check
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import crypto from 'node:crypto';
import { schnorr } from '@noble/curves/secp256k1.js';
import { nsecToHex } from '../crypto/session-vault.ts';
import {
  escapeHtmlText,
  redactSecrets,
  safeDiscoveryFetch,
  stripHtmlToPlainText,
  validateNostrRelayUrl,
} from '../security/ssrf-guard.ts';

export const BLUESKY_APP_PASSWORDS_URL = 'https://bsky.app/settings/app-passwords';
export const UPDATE_MANIFEST_URL = 'https://pennant.laylinedigital.com/latest.json';
export const RELEASES_URL = 'https://pennant.laylinedigital.com/releases/';
export const CURRENT_PENNANT_VERSION = '0.5.0';
export const MAX_BATCH_IMPORT_BYTES = 256 * 1024;
export const DEFAULT_NOSTR_RELAYS = [
  'wss://relay.damus.io',
  'wss://nos.lol',
  'wss://relay.primal.net',
];

const BECH32_ALPHABET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';

function bech32Polymod(values: number[]): number {
  const gen = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const b = chk >> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) {
      if ((b >> i) & 1) chk ^= gen[i];
    }
  }
  return chk;
}

function bech32HrpExpand(hrp: string): number[] {
  const ret: number[] = [];
  for (let i = 0; i < hrp.length; i++) ret.push(hrp.charCodeAt(i) >> 5);
  ret.push(0);
  for (let i = 0; i < hrp.length; i++) ret.push(hrp.charCodeAt(i) & 31);
  return ret;
}

function convertBits(data: number[], fromBits: number, toBits: number, pad: boolean): number[] {
  let acc = 0;
  let bits = 0;
  const ret: number[] = [];
  const maxv = (1 << toBits) - 1;
  for (const value of data) {
    acc = (acc << fromBits) | value;
    bits += fromBits;
    while (bits >= toBits) {
      bits -= toBits;
      ret.push((acc >> bits) & maxv);
    }
  }
  if (pad && bits > 0) ret.push((acc << (toBits - bits)) & maxv);
  return ret;
}

export function encodeBech32(hrp: string, bytes: Uint8Array): string {
  const words = convertBits(Array.from(bytes), 8, 5, true);
  const combined = bech32HrpExpand(hrp).concat(words).concat([0, 0, 0, 0, 0, 0]);
  const mod = bech32Polymod(combined) ^ 1;
  const checksum: number[] = [];
  for (let i = 0; i < 6; i++) checksum.push((mod >> (5 * (5 - i))) & 31);
  return `${hrp}1${words.concat(checksum).map((w) => BECH32_ALPHABET[w]).join('')}`;
}

/**
 * Extracts a normalized HTTPS instance URL from a Mastodon/GoToSocial handle or URL.
 * Supports @user@host, user@host, https://host/@user, and https://host.
 */
export function extractMastodonInstance(input: string): { ok: boolean; instanceUrl?: string; handle?: string; error?: string } {
  const raw = String(input || '').trim();
  if (!raw) return { ok: false, error: 'Handle or instance URL is required.' };

  if (raw.startsWith('http://') || raw.startsWith('https://')) {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== 'https:') {
        return { ok: false, error: 'Mastodon instance URL must use https://.' };
      }
      return { ok: true, instanceUrl: parsed.origin };
    } catch {
      return { ok: false, error: 'Malformed Mastodon instance URL.' };
    }
  }

  const stripped = raw.startsWith('@') ? raw.slice(1) : raw;
  const parts = stripped.split('@');
  if (parts.length !== 2 || !parts[0] || !parts[1] || !parts[1].includes('.')) {
    return { ok: false, error: 'Use @user@instance.tld or an https:// instance URL.' };
  }
  const host = parts[1].toLowerCase().trim();
  if (!/^[a-z0-9.-]+$/i.test(host)) {
    return { ok: false, error: 'Instance hostname contains invalid characters.' };
  }
  return {
    ok: true,
    instanceUrl: `https://${host}`,
    handle: `@${parts[0]}@${host}`,
  };
}

export function buildMastodonAppPayload(redirectUri: string): Record<string, string> {
  return {
    client_name: 'Pennant Social',
    redirect_uris: redirectUri,
    scopes: 'read write',
    website: 'https://pennant.laylinedigital.com',
  };
}

/**
 * Verifies Bluesky handle and app password via createSession.
 * Never returns or logs the app password.
 */
export async function verifyBlueskySession(
  handle: string,
  appPassword: string,
  pdsUrl = 'https://bsky.social',
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<{ ok: boolean; handle?: string; did?: string; avatar?: string; error?: string }> {
  const cleanHandle = String(handle || '').trim();
  const cleanPds = String(pdsUrl || 'https://bsky.social').trim().replace(/\/$/, '');
  if (!cleanHandle || !appPassword) {
    return { ok: false, error: 'Bluesky handle and app password are required.' };
  }
  try {
    const resp = await fetchImpl(`${cleanPds}/xrpc/com.atproto.server.createSession`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: cleanHandle, password: appPassword }),
    });
    if (!resp.ok) {
      return { ok: false, error: `Bluesky createSession failed with HTTP ${resp.status}.` };
    }
    const data = (await resp.json()) as { handle?: string; did?: string; avatar?: string };
    return {
      ok: true,
      handle: data.handle || cleanHandle,
      did: data.did || '',
      avatar: data.avatar || undefined,
    };
  } catch (err: unknown) {
    return { ok: false, error: redactSecrets(err instanceof Error ? err.message : 'Bluesky check failed.') };
  }
}

/**
 * Derives public hex key and npub from an nsec1 key without logging the secret.
 */
export function deriveNpubFromNsec(nsec: string): { ok: boolean; npub?: string; pubkeyHex?: string; error?: string } {
  const clean = String(nsec || '').trim();
  const hex = nsecToHex(clean);
  if (!hex || hex.length !== 64) {
    return { ok: false, error: 'Invalid nsec1 private key.' };
  }
  const privBytes = Buffer.from(hex, 'hex');
  try {
    const pubBytes = schnorr.getPublicKey(privBytes);
    const pubkeyHex = Buffer.from(pubBytes).toString('hex');
    const npub = encodeBech32('npub', pubBytes);
    return { ok: true, npub, pubkeyHex };
  } finally {
    privBytes.fill(0);
  }
}

/**
 * Generates a fresh Nostr keypair for 1-click Create New Identity onboarding.
 */
export function generateNostrIdentity(): { nsec: string; npub: string; pubkeyHex: string } {
  const privBytes = crypto.randomBytes(32);
  try {
    const pubBytes = schnorr.getPublicKey(privBytes);
    const nsec = encodeBech32('nsec', privBytes);
    const npub = encodeBech32('npub', pubBytes);
    return { nsec, npub, pubkeyHex: Buffer.from(pubBytes).toString('hex') };
  } finally {
    privBytes.fill(0);
  }
}

export function parseNip65Relays(
  event: { kind?: number; tags?: string[][] },
  options: { allowInsecureLocalWs?: boolean } = {},
): string[] {
  if (!event || event.kind !== 10002 || !Array.isArray(event.tags)) return [];
  const relays: string[] = [];
  for (const tag of event.tags) {
    if (!Array.isArray(tag) || tag[0] !== 'r' || !tag[1]) continue;
    const check = validateNostrRelayUrl(tag[1], options);
    if (check.valid && check.url && !relays.includes(check.url)) {
      relays.push(check.url);
    }
  }
  return relays;
}

export function parseKind0Profile(event: { kind?: number; content?: string }): {
  name?: string;
  displayName?: string;
  picture?: string;
  nip05?: string;
} {
  if (!event || event.kind !== 0 || typeof event.content !== 'string') return {};
  try {
    const parsed = JSON.parse(event.content) as Record<string, unknown>;
    return {
      name: typeof parsed.name === 'string' ? escapeHtmlText(parsed.name) : undefined,
      displayName: typeof parsed.display_name === 'string' ? escapeHtmlText(parsed.display_name) : undefined,
      picture: typeof parsed.picture === 'string' && parsed.picture.startsWith('https://') ? parsed.picture : undefined,
      nip05: typeof parsed.nip05 === 'string' ? escapeHtmlText(parsed.nip05) : undefined,
    };
  } catch {
    return {};
  }
}

export function parseMatrixUserId(userId: string): { ok: boolean; localpart?: string; domain?: string; error?: string } {
  const clean = String(userId || '').trim();
  const match = clean.match(/^@([^:\s]+):([^\s]+)$/);
  if (!match) {
    return { ok: false, error: 'Matrix user ID must follow @user:domain format.' };
  }
  return { ok: true, localpart: match[1], domain: match[2].toLowerCase() };
}

export async function discoverMatrixHomeserver(
  domainOrUserId: string,
  fetchImpl: typeof fetch = globalThis.fetch,
  lookupImpl?: (hostname: string) => Promise<Array<{ address: string; family: number }>>,
): Promise<{ ok: boolean; homeserver?: string; error?: string }> {
  const clean = String(domainOrUserId || '').trim();
  const parsedUser = clean.startsWith('@') ? parseMatrixUserId(clean) : null;
  const domain = parsedUser ? (parsedUser.ok ? parsedUser.domain! : '') : clean.toLowerCase();
  if (!domain || !domain.includes('.')) {
    return { ok: false, error: 'Valid Matrix domain or @user:domain is required.' };
  }
  try {
    const wellKnownUrl = `https://${domain}/.well-known/matrix/client`;
    const res = await safeDiscoveryFetch(wellKnownUrl, { fetchImpl, lookupImpl });
    if (res.ok && res.json && typeof res.json === 'object') {
      const hs = (res.json as Record<string, { base_url?: string }>)['m.homeserver']?.base_url;
      if (typeof hs === 'string' && hs.startsWith('https://')) {
        return { ok: true, homeserver: hs.replace(/\/$/, '') };
      }
    }
    return { ok: true, homeserver: `https://${domain}` };
  } catch (err: unknown) {
    return { ok: false, error: redactSecrets(err instanceof Error ? err.message : 'Matrix discovery failed.') };
  }
}

/**
 * Exchanges Matrix username + password immediately for a revocable device token
 * labeled "Pennant Social". The password is never returned or persisted.
 */
export async function exchangeMatrixPasswordForToken(
  homeserver: string,
  user: string,
  password: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<{ ok: boolean; accessToken?: string; userId?: string; deviceId?: string; deviceName?: string; error?: string }> {
  const cleanHs = String(homeserver || '').trim().replace(/\/$/, '');
  if (!cleanHs.startsWith('https://')) {
    return { ok: false, error: 'Matrix homeserver must use https://.' };
  }
  if (!user || !password) {
    return { ok: false, error: 'Matrix username and password are required.' };
  }
  const deviceName = 'Pennant Social';
  try {
    const resp = await fetchImpl(`${cleanHs}/_matrix/client/v3/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'm.login.password',
        identifier: { type: 'm.id.user', user },
        password,
        initial_device_display_name: deviceName,
      }),
    });
    if (!resp.ok) {
      return { ok: false, error: `Matrix login failed with HTTP ${resp.status}.` };
    }
    const data = (await resp.json()) as { access_token?: string; user_id?: string; device_id?: string };
    if (!data.access_token) {
      return { ok: false, error: 'Matrix login did not return an access token.' };
    }
    return {
      ok: true,
      accessToken: data.access_token,
      userId: data.user_id || user,
      deviceId: data.device_id || '',
      deviceName,
    };
  } catch (err: unknown) {
    return { ok: false, error: redactSecrets(err instanceof Error ? err.message : 'Matrix login failed.') };
  }
}

export interface MatrixRoomCandidate {
  roomId: string;
  name?: string;
  canonicalAlias?: string;
  hasEncryption?: boolean;
  canPost?: boolean;
}

export interface MatrixRoomPickerItem {
  roomId: string;
  displayLabel: string;
  escapedLabel: string;
  isAlias: boolean;
  hasEncryption: boolean;
  encryptionWarning: string | null;
  canPost: boolean;
}

/**
 * Formats Matrix rooms for the searchable picker. Shows #alias or room name
 * instead of raw !roomid, checks power_levels posting flag, and warns on E2EE rooms.
 */
export function formatMatrixRoomPickerItem(room: MatrixRoomCandidate): MatrixRoomPickerItem {
  const alias = room.canonicalAlias && room.canonicalAlias.startsWith('#') ? room.canonicalAlias.trim() : '';
  const name = room.name ? room.name.trim() : '';
  const displayLabel = alias || name || 'Unnamed room';
  const hasEncryption = Boolean(room.hasEncryption);
  return {
    roomId: room.roomId,
    displayLabel,
    escapedLabel: escapeHtmlText(displayLabel),
    isAlias: Boolean(alias),
    hasEncryption,
    encryptionWarning: hasEncryption ? 'E2EE room: Pennant cannot post encrypted events yet.' : null,
    canPost: room.canPost !== false,
  };
}

/**
 * Revokes remote OAuth/device credentials before local delete.
 */
export async function revokeAccountRemote(
  account: {
    mastodon?: { instance?: string; token?: string; clientId?: string; clientSecret?: string };
    matrix?: { homeserver?: string; token?: string };
  },
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<{ ok: boolean; revoked: string[]; errors: string[] }> {
  const revoked: string[] = [];
  const errors: string[] = [];

  if (account.mastodon?.instance && account.mastodon?.token) {
    const base = account.mastodon.instance.replace(/\/$/, '');
    try {
      const resp = await fetchImpl(`${base}/api/v1/oauth/revoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: account.mastodon.token,
          client_id: account.mastodon.clientId || '',
          client_secret: account.mastodon.clientSecret || '',
        }),
      });
      if (resp.ok || resp.status === 401 || resp.status === 404) {
        revoked.push('mastodon');
      } else {
        errors.push(`Mastodon revoke returned HTTP ${resp.status}`);
      }
    } catch (err: unknown) {
      errors.push(redactSecrets(err instanceof Error ? err.message : 'Mastodon revoke failed'));
    }
  }

  if (account.matrix?.homeserver && account.matrix?.token) {
    const base = account.matrix.homeserver.replace(/\/$/, '');
    try {
      const resp = await fetchImpl(`${base}/_matrix/client/v3/logout`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${account.matrix.token}` },
      });
      if (resp.ok || resp.status === 401) {
        revoked.push('matrix');
      } else {
        errors.push(`Matrix logout returned HTTP ${resp.status}`);
      }
    } catch (err: unknown) {
      errors.push(redactSecrets(err instanceof Error ? err.message : 'Matrix logout failed'));
    }
  }

  return { ok: errors.length === 0, revoked, errors };
}

export interface BatchImportRow {
  row: number;
  profileId: string;
  protocol: string;
  handle: string;
  displayName: string;
  status: 'new' | 'duplicate' | 'invalid';
  reason?: string;
}

export interface BatchImportPreview {
  ok: boolean;
  total: number;
  counts: { new: number; duplicate: number; invalid: number };
  rows: BatchImportRow[];
  error?: string;
}

const VALID_IMPORT_PROTOCOLS = new Set(['bluesky', 'mastodon', 'nostr', 'matrix']);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function stripForbiddenKeys(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return value;
  if (Array.isArray(value)) return value.map(stripForbiddenKeys);
  const clean: Record<string, unknown> = Object.create(null);
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    clean[k] = stripForbiddenKeys(v);
  }
  return clean;
}

function parseCsvRows(raw: string): Array<Record<string, string>> {
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2) return [];
  const headers = lines[0].split(',').map((h) => h.trim().toLowerCase());
  const rows: Array<Record<string, string>> = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(',').map((c) => c.trim());
    const obj: Record<string, string> = Object.create(null);
    for (let j = 0; j < headers.length; j++) {
      if (FORBIDDEN_KEYS.has(headers[j])) continue;
      obj[headers[j]] = cols[j] || '';
    }
    rows.push(obj);
  }
  return rows;
}

/**
 * Validates JSON or CSV batch account import with strict size cap, schema validation,
 * prototype pollution stripping, and HTML escaping of external strings.
 */
export function validateBatchImport(
  rawContent: string,
  format: 'json' | 'csv',
  existingProfileIds: string[] = [],
): BatchImportPreview {
  const raw = String(rawContent || '');
  if (Buffer.byteLength(raw, 'utf8') > MAX_BATCH_IMPORT_BYTES) {
    return {
      ok: false,
      total: 0,
      counts: { new: 0, duplicate: 0, invalid: 0 },
      rows: [],
      error: `Import file exceeds the ${MAX_BATCH_IMPORT_BYTES} byte limit.`,
    };
  }

  let items: Array<Record<string, unknown>> = [];
  if (format === 'json') {
    try {
      const parsed = stripForbiddenKeys(JSON.parse(raw));
      if (Array.isArray(parsed)) {
        items = parsed as Array<Record<string, unknown>>;
      } else if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { accounts?: unknown[] }).accounts)) {
        items = (parsed as { accounts: Array<Record<string, unknown>> }).accounts;
      } else {
        return {
          ok: false,
          total: 0,
          counts: { new: 0, duplicate: 0, invalid: 0 },
          rows: [],
          error: 'JSON import must be an array or an object with an accounts array.',
        };
      }
    } catch {
      return {
        ok: false,
        total: 0,
        counts: { new: 0, duplicate: 0, invalid: 0 },
        rows: [],
        error: 'Malformed JSON import file.',
      };
    }
  } else {
    items = parseCsvRows(raw);
  }

  const existing = new Set(existingProfileIds.map((id) => String(id).trim().toLowerCase()));
  const seen = new Set<string>();
  const rows: BatchImportRow[] = [];
  const counts = { new: 0, duplicate: 0, invalid: 0 };

  items.forEach((item, idx) => {
    const rowNum = idx + 1;
    const protocol = String(item?.protocol || item?.bus || '').trim().toLowerCase();
    const rawHandle = String(item?.handle || item?.name || '').trim();
    const rawDisplay = String(item?.displayName || item?.display_name || rawHandle).trim();
    const rawId = String(item?.profileId || item?.profile_id || rawHandle).trim().toLowerCase();

    const escapedHandle = escapeHtmlText(rawHandle);
    const escapedDisplay = escapeHtmlText(rawDisplay);

    if (!VALID_IMPORT_PROTOCOLS.has(protocol)) {
      counts.invalid += 1;
      rows.push({
        row: rowNum,
        profileId: escapeHtmlText(rawId),
        protocol: escapeHtmlText(protocol),
        handle: escapedHandle,
        displayName: escapedDisplay,
        status: 'invalid',
        reason: 'Unsupported protocol.',
      });
      return;
    }

    if (!rawId || !rawHandle) {
      counts.invalid += 1;
      rows.push({
        row: rowNum,
        profileId: escapeHtmlText(rawId),
        protocol,
        handle: escapedHandle,
        displayName: escapedDisplay,
        status: 'invalid',
        reason: 'Missing profileId or handle.',
      });
      return;
    }

    if (protocol === 'nostr' && item?.relay) {
      const relayCheck = validateNostrRelayUrl(String(item.relay));
      if (!relayCheck.valid) {
        counts.invalid += 1;
        rows.push({
          row: rowNum,
          profileId: escapeHtmlText(rawId),
          protocol,
          handle: escapedHandle,
          displayName: escapedDisplay,
          status: 'invalid',
          reason: relayCheck.error,
        });
        return;
      }
    }

    if (existing.has(rawId) || seen.has(rawId)) {
      counts.duplicate += 1;
      rows.push({
        row: rowNum,
        profileId: escapeHtmlText(rawId),
        protocol,
        handle: escapedHandle,
        displayName: escapedDisplay,
        status: 'duplicate',
        reason: existing.has(rawId) ? 'Already connected.' : 'Duplicate row in file.',
      });
      return;
    }

    seen.add(rawId);
    counts.new += 1;
    rows.push({
      row: rowNum,
      profileId: escapeHtmlText(rawId),
      protocol,
      handle: escapedHandle,
      displayName: escapedDisplay,
      status: 'new',
    });
  });

  return { ok: true, total: rows.length, counts, rows };
}

export interface UpdateNotice {
  ok: boolean;
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
  releaseNotes: string;
  releasesUrl: string;
  error?: string;
}

function compareSemver(a: string, b: string): number {
  const pa = a.replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = b.replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) > (pb[i] || 0)) return 1;
    if ((pa[i] || 0) < (pb[i] || 0)) return -1;
  }
  return 0;
}

/**
 * Fetches pinned static latest.json and returns plain-text release notes only.
 */
export async function fetchUpdateNotice(
  currentVersion = CURRENT_PENNANT_VERSION,
  fetchImpl: typeof fetch = globalThis.fetch,
  lookupImpl?: (hostname: string) => Promise<Array<{ address: string; family: number }>>,
): Promise<UpdateNotice> {
  try {
    const res = await safeDiscoveryFetch(UPDATE_MANIFEST_URL, { fetchImpl, lookupImpl });
    if (!res.ok || !res.json || typeof res.json !== 'object') {
      return {
        ok: false,
        currentVersion,
        latestVersion: currentVersion,
        updateAvailable: false,
        releaseNotes: '',
        releasesUrl: RELEASES_URL,
        error: `Update check returned HTTP ${res.status}.`,
      };
    }
    const manifest = res.json as { version?: unknown; notes?: unknown };
    const latestVersion = stripHtmlToPlainText(manifest.version || currentVersion, 32);
    const releaseNotes = stripHtmlToPlainText(manifest.notes || '', 800);
    return {
      ok: true,
      currentVersion,
      latestVersion,
      updateAvailable: compareSemver(latestVersion, currentVersion) > 0,
      releaseNotes,
      releasesUrl: RELEASES_URL,
    };
  } catch (err: unknown) {
    return {
      ok: false,
      currentVersion,
      latestVersion: currentVersion,
      updateAvailable: false,
      releaseNotes: '',
      releasesUrl: RELEASES_URL,
      error: redactSecrets(err instanceof Error ? err.message : 'Update check failed.'),
    };
  }
}
