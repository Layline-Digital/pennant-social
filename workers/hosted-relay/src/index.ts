/**
 * Hosted edge relay.
 *
 * Session records keep a SHA-256 token hash from hashHostedSessionToken.
 * Relay secrets are hashed to a fixed digest before constant-time comparison.
 * Public responses use the hosted session view and omit the raw token.
 * JSON bodies are capped. Malformed JSON returns 400 with a fixed message.
 * Responses set nosniff and no-store, and they do not grant cross-origin reads.
 * Scheduled jobs store authenticated AES-256-GCM envelopes and pre-signed Nostr events.
 * A repeated Bluesky envelope is rejected as a replay.
 * RELAY_ENCRYPTION_KEY is a Wrangler secret and is not stored in source.
 * Live: an authenticated session or relay secret can queue Bluesky and Nostr jobs.
 * A presented tier must be Studio, Agency, Full Mast, or Fleet.
 * The five-minute cron fires those jobs while the desktop is offline.
 * Not built: a multi-user hosted web deck that replaces 127.0.0.1:7420.
 * Mastodon cloud fire is not on this relay.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import crypto from 'node:crypto';
import {
  HOSTED_SESSION_TTL_MS,
  hashHostedSessionToken,
  parseHostedAuthorization,
  type PublicHostedSession,
} from '../../../packages/core/src/crypto/hosted-session.ts';

export const MAX_BODY_BYTES = 65536;
const SESSION_PREFIX = 'sessions:';
const JOB_PREFIX = 'jobs:';
const JOB_INDEX_KEY = 'jobs:index';

export interface HostedKv {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface NostrPublishReceipt {
  relay: string;
  ok: boolean;
  message?: string;
}

export type NostrPublishImpl = (
  relay: string,
  signedEventJson: string,
) => Promise<NostrPublishReceipt>;

export interface HostedRelayBindings {
  PENNANT_HOSTED_KV: HostedKv;
  RELAY_AUTH_SECRET?: string;
  RELAY_ENCRYPTION_KEY?: string;
  fetchImpl?: typeof fetch;
  publishNostrImpl?: NostrPublishImpl;
}

const HOSTED_PAID_TIERS = new Set([
  'pennant-studio',
  'pennant-agency',
  'pennant-full-mast',
  'pennant-fleet',
  'studio',
  'agency',
]);

interface StoredSession {
  sessionId: string;
  profileId: string;
  tokenHashHex: string;
  issuedAt: string;
  expiresAt: string;
}

interface BskyEnvelope {
  identifier: string;
  appPasswordEncrypted: string;
  text: string;
}

interface NostrEnvelope {
  signedEventJson: string;
  relays: string[];
}

interface JobReceipt {
  dispatchedAt?: string;
  nostr?: {
    eventId?: string;
    relays: Array<{ url: string; success: boolean; message: string; latencyMs: number }>;
    successCount: number;
    totalRelays: number;
  };
  bsky?: {
    success: boolean;
    uri?: string;
    error?: string;
  };
}

interface StoredJob {
  id: string;
  tenantId?: string;
  tier?: string;
  scheduledAt: string;
  status: 'pending' | 'processing' | 'dispatched' | 'failed';
  targets: string[];
  createdAt: string;
  updatedAt: string;
  dispatchedAt?: string;
  error?: string;
  receipt?: JobReceipt;
  bsky?: BskyEnvelope;
  nostr?: NostrEnvelope;
}

interface ScheduledTick {
  cron: string;
  scheduledTime: number;
}

class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function json(body: unknown, status = 200, extra?: Record<string, string>): Response {
  const headers = new Headers();
  headers.set('Content-Type', 'application/json; charset=utf-8');
  headers.set('Cache-Control', 'no-store');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('Cross-Origin-Resource-Policy', 'same-origin');
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      if (key.toLowerCase() === 'access-control-allow-origin') continue;
      headers.set(key, value);
    }
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readBearer(header: string | null): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match ? match[1] : null;
}

function relayAuthorized(presented: string | null, expected: string | undefined): boolean {
  if (!presented || !expected) return false;
  const left = crypto.createHash('sha256').update(presented, 'utf8').digest();
  const right = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(left, right);
}

function isWellFormedBearer(header: string): boolean {
  if (/[\u0000-\u001f\u007f]/.test(header)) return false;
  return /^Bearer\s+\S+$/i.test(header);
}

function isSessionCredential(header: string): boolean {
  return /^Bearer\s+[0-9a-f]{32}\.[A-Za-z0-9_-]{16,128}$/i.test(header);
}

function tokenMatches(token: string, tokenHashHex: string): boolean {
  if (!/^[0-9a-f]{64}$/i.test(tokenHashHex)) return false;
  const actual = hashHostedSessionToken(token);
  const expected = Buffer.from(tokenHashHex, 'hex');
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

function toPublic(record: StoredSession): PublicHostedSession {
  return {
    sessionId: record.sessionId,
    profileId: record.profileId,
    deployment: 'hosted',
    issuedAt: record.issuedAt,
    expiresAt: record.expiresAt,
  };
}

function sessionKey(sessionId: string): string {
  return `${SESSION_PREFIX}${sessionId}`;
}

function jobKey(jobId: string): string {
  return `${JOB_PREFIX}${jobId}`;
}

async function readSession(env: HostedRelayBindings, sessionId: string): Promise<StoredSession | null> {
  const raw = await env.PENNANT_HOSTED_KV.get(sessionKey(sessionId));
  if (!raw) return null;
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) return null;
  if (typeof parsed.sessionId !== 'string' || typeof parsed.profileId !== 'string') return null;
  if (typeof parsed.tokenHashHex !== 'string') return null;
  if (typeof parsed.issuedAt !== 'string' || typeof parsed.expiresAt !== 'string') return null;
  return {
    sessionId: parsed.sessionId,
    profileId: parsed.profileId,
    tokenHashHex: parsed.tokenHashHex,
    issuedAt: parsed.issuedAt,
    expiresAt: parsed.expiresAt,
  };
}

async function writeSession(env: HostedRelayBindings, record: StoredSession, rawToken: string): Promise<void> {
  const serialized = JSON.stringify({
    sessionId: record.sessionId,
    profileId: record.profileId,
    tokenHashHex: record.tokenHashHex,
    issuedAt: record.issuedAt,
    expiresAt: record.expiresAt,
  });
  if (rawToken && serialized.includes(rawToken)) {
    throw new HttpError(500, 'Refusing to store a raw session token');
  }
  await env.PENNANT_HOSTED_KV.put(sessionKey(record.sessionId), serialized);
}

function stringField(body: unknown, key: string): string | undefined {
  if (!isRecord(body)) return undefined;
  const value = body[key];
  return typeof value === 'string' ? value : undefined;
}

function sanitizeJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    for (const item of value) copy.push(sanitizeJson(item));
    return copy;
  }
  if (!isRecord(value)) return value;
  const clean: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(value)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    clean[key] = sanitizeJson(value[key]);
  }
  return clean;
}

async function readLimitedBody(request: Request): Promise<string> {
  const declared = Number(request.headers.get('content-length') || '0');
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    throw new HttpError(413, 'Request body exceeds the hosted relay limit');
  }
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const step = await reader.read();
      if (step.done) break;
      total += step.value.byteLength;
      if (total > MAX_BODY_BYTES) {
        throw new HttpError(413, 'Request body exceeds the hosted relay limit');
      }
      chunks.push(step.value);
    }
  } catch (err) {
    try {
      await reader.cancel();
    } catch {
      console.error(JSON.stringify({ message: 'body cancel failed' }));
    }
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, 'Invalid JSON body');
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(merged);
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
}

async function readJsonBody(request: Request): Promise<unknown> {
  const raw = await readLimitedBody(request);
  if (!raw.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
  return sanitizeJson(parsed);
}

interface PresentedSession {
  sessionId: string;
  token: string;
  profileId?: string;
  issuedAt?: string;
  expiresAt?: string;
}

function presentedFromSessionHeader(request: Request, body: unknown): PresentedSession {
  const sessionHeader = parseHostedAuthorization(request.headers.get('authorization') ?? undefined);
  if (!sessionHeader) throw new HttpError(401, 'Hosted session required');
  const bodyToken = stringField(body, 'token');
  if (bodyToken !== undefined && bodyToken !== sessionHeader.token) {
    throw new HttpError(401, 'Session token rejected');
  }
  const bodySessionId = stringField(body, 'sessionId');
  if (bodySessionId !== undefined && bodySessionId.trim().toLowerCase() !== sessionHeader.sessionId) {
    throw new HttpError(401, 'Hosted session required');
  }
  return {
    sessionId: sessionHeader.sessionId,
    token: sessionHeader.token,
    profileId: stringField(body, 'profileId'),
    issuedAt: stringField(body, 'issuedAt'),
    expiresAt: stringField(body, 'expiresAt'),
  };
}

async function openSession(
  env: HostedRelayBindings,
  request: Request,
  body: unknown,
  allowCreate: boolean,
): Promise<PublicHostedSession> {
  const header = request.headers.get('authorization');
  if (!header) throw new HttpError(401, 'Hosted session required');
  if (!isWellFormedBearer(header)) throw new HttpError(401, 'Relay authorization rejected');
  const sessionHeader = isSessionCredential(header) ? parseHostedAuthorization(header) : null;
  const bearer = readBearer(header);
  let presented: PresentedSession;

  if (sessionHeader) {
    presented = presentedFromSessionHeader(request, body);
  } else if (relayAuthorized(bearer, env.RELAY_AUTH_SECRET)) {
    presented = {
      sessionId: stringField(body, 'sessionId') || '',
      token: stringField(body, 'token') || '',
      profileId: stringField(body, 'profileId'),
      issuedAt: stringField(body, 'issuedAt'),
      expiresAt: stringField(body, 'expiresAt'),
    };
  } else {
    throw new HttpError(401, 'Relay authorization rejected');
  }

  const sessionId = presented.sessionId.trim().toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(sessionId) || !presented.token) {
    throw new HttpError(400, 'Session id and token are required');
  }

  const existing = await readSession(env, sessionId);
  const now = Date.now();
  if (!existing) {
    if (!allowCreate) throw new HttpError(401, 'Unknown session');
    const profileId = (presented.profileId || '').trim().toLowerCase();
    if (!profileId) throw new HttpError(400, 'Profile must contain a unique profileId');
    const issuedMs = presented.issuedAt ? Date.parse(presented.issuedAt) : now;
    if (!Number.isFinite(issuedMs)) throw new HttpError(400, 'Invalid issuedAt');
    const expiresMs = presented.expiresAt ? Date.parse(presented.expiresAt) : issuedMs + HOSTED_SESSION_TTL_MS;
    if (!Number.isFinite(expiresMs)) throw new HttpError(400, 'Invalid expiresAt');
    if (expiresMs <= now) throw new HttpError(401, 'Session expired');
    const record: StoredSession = {
      sessionId,
      profileId,
      tokenHashHex: hashHostedSessionToken(presented.token).toString('hex'),
      issuedAt: new Date(issuedMs).toISOString(),
      expiresAt: new Date(expiresMs).toISOString(),
    };
    await writeSession(env, record, presented.token);
    return toPublic(record);
  }

  if (now > Date.parse(existing.expiresAt)) {
    await env.PENNANT_HOSTED_KV.delete(sessionKey(sessionId));
    throw new HttpError(401, 'Session expired');
  }
  if (!tokenMatches(presented.token, existing.tokenHashHex)) {
    throw new HttpError(401, 'Session token rejected');
  }
  return toPublic(existing);
}

function requireText(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new HttpError(400, `Missing ${key}`);
  }
  return value.trim();
}

function canonicalAesEnvelope(envelope: string): string | null {
  if (!/^[0-9a-fA-F]{24}:[0-9a-fA-F]{32,}$/.test(envelope)) return null;
  const colon = envelope.indexOf(':');
  const ivHex = envelope.slice(0, colon);
  const cipherHex = envelope.slice(colon + 1);
  if (cipherHex.length % 2 !== 0) return null;
  const iv = Buffer.from(ivHex, 'hex');
  const cipher = Buffer.from(cipherHex, 'hex');
  if (iv.length !== 12 || cipher.length < 16) return null;
  return `${iv.toString('hex')}:${cipher.toString('hex')}`;
}

async function aesGcmEnvelopeAuthentic(envelope: string, hexKey: string): Promise<boolean> {
  if (!/^[0-9a-fA-F]{64}$/.test(hexKey)) return false;
  const canonical = canonicalAesEnvelope(envelope);
  if (!canonical) return false;
  const colon = canonical.indexOf(':');
  const iv = Buffer.from(canonical.slice(0, colon), 'hex');
  const cipher = Buffer.from(canonical.slice(colon + 1), 'hex');
  try {
    const key = await crypto.subtle.importKey(
      'raw',
      new Uint8Array(Buffer.from(hexKey, 'hex')),
      { name: 'AES-GCM' },
      false,
      ['decrypt'],
    );
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: new Uint8Array(iv) },
      key,
      new Uint8Array(cipher),
    );
    new Uint8Array(plain).fill(0);
    return true;
  } catch {
    return false;
  }
}

function envelopeReplayKey(envelope: string): string {
  const digest = crypto.createHash('sha256').update(envelope, 'utf8').digest('hex');
  return `bsky-envelope:${digest}`;
}

async function readBsky(env: HostedRelayBindings, value: unknown): Promise<BskyEnvelope | undefined> {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new HttpError(400, 'Invalid bsky payload');
  const identifier = requireText(value, 'identifier');
  const presented = requireText(value, 'appPasswordEncrypted');
  if (typeof value.text !== 'string') throw new HttpError(400, 'Missing text');
  const appPasswordEncrypted = canonicalAesEnvelope(presented);
  if (!appPasswordEncrypted) {
    throw new HttpError(400, 'Bluesky credential must be an AES-256-GCM envelope');
  }
  const key = env.RELAY_ENCRYPTION_KEY;
  if (!key || !(await aesGcmEnvelopeAuthentic(appPasswordEncrypted, key))) {
    throw new HttpError(400, 'Bluesky credential envelope rejected');
  }
  return {
    identifier,
    appPasswordEncrypted,
    text: value.text,
  };
}

async function assertFreshEnvelope(env: HostedRelayBindings, envelope: string): Promise<void> {
  const seen = await env.PENNANT_HOSTED_KV.get(envelopeReplayKey(envelope));
  if (seen) throw new HttpError(400, 'Bluesky credential envelope replay rejected');
}

async function rememberEnvelope(env: HostedRelayBindings, envelope: string): Promise<void> {
  await env.PENNANT_HOSTED_KV.put(envelopeReplayKey(envelope), '1');
}

function readNostr(value: unknown): NostrEnvelope | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new HttpError(400, 'Invalid nostr payload');
  const signedEventJson = requireText(value, 'signedEventJson');
  if (signedEventJson.includes('nsec1')) {
    throw new HttpError(400, 'Pre-signed Nostr event rejected');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(signedEventJson) as unknown;
  } catch {
    throw new HttpError(400, 'Invalid nostr signed event');
  }
  if (!isRecord(parsed) || parsed.kind !== 1) {
    throw new HttpError(400, 'Nostr event must be kind 1');
  }
  if (typeof parsed.content !== 'string') throw new HttpError(400, 'Invalid nostr signed event');
  if (typeof parsed.id !== 'string' || !/^[0-9a-fA-F]{64}$/.test(parsed.id)) {
    throw new HttpError(400, 'Invalid nostr signed event');
  }
  if (typeof parsed.pubkey !== 'string' || !/^[0-9a-fA-F]{64}$/.test(parsed.pubkey)) {
    throw new HttpError(400, 'Invalid nostr signed event');
  }
  if (typeof parsed.sig !== 'string' || !/^[0-9a-fA-F]{128}$/.test(parsed.sig)) {
    throw new HttpError(400, 'Invalid nostr signed event');
  }
  if (!Array.isArray(value.relays) || value.relays.length === 0) {
    throw new HttpError(400, 'Nostr relays are required');
  }
  const relays: string[] = [];
  for (const relay of value.relays) {
    if (typeof relay !== 'string' || relay.trim() === '') {
      throw new HttpError(400, 'Nostr relays are required');
    }
    relays.push(relay.trim());
  }
  return { signedEventJson, relays };
}

async function readIndex(env: HostedRelayBindings): Promise<string[]> {
  const raw = await env.PENNANT_HOSTED_KV.get(JOB_INDEX_KEY);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      const ids: string[] = [];
      for (const item of parsed) {
        if (typeof item !== 'string') return [];
        ids.push(item);
      }
      return ids;
    }
  } catch {
    console.error(JSON.stringify({ message: 'job index unreadable' }));
  }
  return [];
}

async function writeIndex(env: HostedRelayBindings, ids: string[]): Promise<void> {
  await env.PENNANT_HOSTED_KV.put(JOB_INDEX_KEY, JSON.stringify(ids));
}

async function readJob(env: HostedRelayBindings, jobId: string): Promise<StoredJob | null> {
  const raw = await env.PENNANT_HOSTED_KV.get(jobKey(jobId));
  if (!raw) return null;
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed) || typeof parsed.id !== 'string' || typeof parsed.scheduledAt !== 'string') return null;
  if (parsed.status !== 'pending' && parsed.status !== 'processing' && parsed.status !== 'dispatched' && parsed.status !== 'failed') {
    return null;
  }
  return parsed as StoredJob;
}

function jobStatusBody(job: StoredJob, includePayload: boolean): Record<string, unknown> {
  const body: Record<string, unknown> = {
    id: job.id,
    jobId: job.id,
    scheduledAt: job.scheduledAt,
    status: job.status,
    targets: job.targets,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  };
  if (job.tenantId) body.tenantId = job.tenantId;
  if (job.tier) body.tier = job.tier;
  if (job.dispatchedAt) body.dispatchedAt = job.dispatchedAt;
  if (job.error) body.error = job.error;
  if (job.receipt) body.receipt = job.receipt;
  if (includePayload) {
    if (job.bsky) body.bsky = job.bsky;
    if (job.nostr) body.nostr = job.nostr;
  }
  return body;
}

function canonicalPaidTier(value: string | undefined): string {
  const raw = String(value || '').trim().toLowerCase();
  if (raw === 'studio') return 'pennant-studio';
  if (raw === 'agency') return 'pennant-agency';
  return raw;
}

function assertHostedPaidTier(tierRaw: string | undefined): string | undefined {
  if (!tierRaw) return undefined;
  const presented = tierRaw.trim().toLowerCase();
  const tier = canonicalPaidTier(presented);
  if (!HOSTED_PAID_TIERS.has(presented) && !HOSTED_PAID_TIERS.has(tier)) {
    throw new HttpError(403, 'Paid hosted tier required');
  }
  return tier;
}

async function authorizeJob(
  env: HostedRelayBindings,
  request: Request,
): Promise<{ profileId?: string }> {
  const header = request.headers.get('authorization');
  if (!header) throw new HttpError(401, 'Authorization required');
  if (!isWellFormedBearer(header)) throw new HttpError(401, 'Relay authorization rejected');
  if (isSessionCredential(header)) {
    const view = await openSession(env, request, {}, false);
    return { profileId: view.profileId };
  }
  const bearer = readBearer(header);
  if (!relayAuthorized(bearer, env.RELAY_AUTH_SECRET)) {
    throw new HttpError(401, 'Relay authorization rejected');
  }
  return {};
}

async function enqueueJob(env: HostedRelayBindings, request: Request): Promise<Response> {
  const auth = await authorizeJob(env, request);
  const body = await readJsonBody(request);
  if (!isRecord(body)) throw new HttpError(400, 'Invalid JSON body');

  const scheduledAtRaw = requireText(body, 'scheduledAt');
  const scheduledMs = Date.parse(scheduledAtRaw);
  if (!Number.isFinite(scheduledMs)) throw new HttpError(400, 'Invalid scheduledAt');

  const bsky = await readBsky(env, body.bsky);
  const nostr = readNostr(body.nostr);
  if (!bsky && !nostr) throw new HttpError(400, 'Job requires a nostr or bsky payload');
  if (bsky) await assertFreshEnvelope(env, bsky.appPasswordEncrypted);

  let targets: string[] = [];
  if (Array.isArray(body.targets)) {
    for (const target of body.targets) {
      if (typeof target === 'string' && target.trim()) targets.push(target.trim().toLowerCase());
    }
  }
  if (targets.length === 0) {
    if (nostr) targets.push('nostr');
    if (bsky) targets.push('bsky');
  }

  let tenantId = stringField(body, 'tenantId')?.trim().toLowerCase();
  if (auth.profileId) {
    if (tenantId && tenantId !== auth.profileId) throw new HttpError(403, 'Session profile mismatch');
    tenantId = tenantId || auth.profileId;
  }
  const tier = assertHostedPaidTier(stringField(body, 'tier'));

  const nowIso = new Date().toISOString();
  const job: StoredJob = {
    id: `edge_${crypto.randomUUID()}`,
    scheduledAt: new Date(scheduledMs).toISOString(),
    status: 'pending',
    targets,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  if (tenantId) job.tenantId = tenantId;
  if (tier) job.tier = tier;
  if (bsky) job.bsky = bsky;
  if (nostr) job.nostr = nostr;

  const serialized = JSON.stringify(job);
  if (serialized.includes('nsec1')) throw new HttpError(400, 'Pre-signed Nostr event rejected');
  await env.PENNANT_HOSTED_KV.put(jobKey(job.id), serialized);
  if (bsky) await rememberEnvelope(env, bsky.appPasswordEncrypted);
  const ids = await readIndex(env);
  ids.push(job.id);
  await writeIndex(env, ids);

  console.log(JSON.stringify({ message: 'edge job queued', jobId: job.id, targets: job.targets }));
  return json({ success: true, ...jobStatusBody(job, false) }, 201);
}

async function listDueJobs(env: HostedRelayBindings, request: Request): Promise<Response> {
  await authorizeJob(env, request);
  const now = Date.now();
  const ids = await readIndex(env);
  const jobs = [];
  for (const id of ids) {
    const job = await readJob(env, id);
    if (!job) continue;
    const when = Date.parse(job.scheduledAt);
    if (!Number.isFinite(when) || when > now) continue;
    if (job.status !== 'pending' && job.status !== 'processing') continue;
    jobs.push(jobStatusBody(job, true));
  }
  return json({ jobs });
}

function fetchFor(env: HostedRelayBindings): typeof fetch {
  return env.fetchImpl || fetch;
}

async function decryptEnvelope(envelope: string, hexKey: string): Promise<string> {
  const canonical = canonicalAesEnvelope(envelope);
  if (!canonical || !/^[0-9a-fA-F]{64}$/.test(hexKey)) {
    throw new Error('Bluesky credential envelope rejected');
  }
  const colon = canonical.indexOf(':');
  const iv = Buffer.from(canonical.slice(0, colon), 'hex');
  const cipher = Buffer.from(canonical.slice(colon + 1), 'hex');
  const key = await crypto.subtle.importKey(
    'raw',
    new Uint8Array(Buffer.from(hexKey, 'hex')),
    { name: 'AES-GCM' },
    false,
    ['decrypt'],
  );
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: new Uint8Array(iv) },
    key,
    new Uint8Array(cipher),
  );
  return new TextDecoder().decode(plain);
}

async function defaultPublishNostr(relay: string, signedEventJson: string): Promise<NostrPublishReceipt> {
  if (typeof WebSocket !== 'function') {
    return { relay, ok: false, message: 'WebSocket is not available in this runtime.' };
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (receipt: NostrPublishReceipt) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.close(); } catch { /* closing a failed socket can throw */ }
      resolve(receipt);
    };
    let socket: WebSocket;
    try {
      socket = new WebSocket(relay);
    } catch {
      resolve({ relay, ok: false, message: 'socket open failed' });
      return;
    }
    const timer = setTimeout(() => {
      finish({ relay, ok: false, message: 'timed out waiting for relay OK' });
    }, 15000);
    socket.addEventListener('open', () => {
      try {
        socket.send(`["EVENT",${signedEventJson}]`);
      } catch {
        finish({ relay, ok: false, message: 'failed to send EVENT' });
      }
    });
    socket.addEventListener('message', (ev) => {
      let frame: unknown;
      try {
        frame = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
      } catch {
        return;
      }
      if (!Array.isArray(frame) || frame[0] !== 'OK') return;
      finish({
        relay,
        ok: frame[2] === true,
        message: typeof frame[3] === 'string' ? frame[3] : undefined,
      });
    });
    socket.addEventListener('error', () => {
      finish({ relay, ok: false, message: 'relay socket error' });
    });
  });
}

async function dispatchNostr(env: HostedRelayBindings, job: StoredJob): Promise<NonNullable<JobReceipt['nostr']>> {
  const relays = job.nostr?.relays || [];
  const signedEventJson = job.nostr?.signedEventJson || '';
  const publish = env.publishNostrImpl || defaultPublishNostr;
  const receipts = [];
  for (const relay of relays) {
    const started = Date.now();
    const result = await publish(relay, signedEventJson);
    receipts.push({
      url: relay,
      success: result.ok,
      message: result.message || (result.ok ? 'accepted' : 'rejected'),
      latencyMs: Date.now() - started,
    });
  }
  let eventId: string | undefined;
  try {
    const parsed = JSON.parse(signedEventJson) as { id?: string };
    if (typeof parsed.id === 'string') eventId = parsed.id;
  } catch {
    eventId = undefined;
  }
  return {
    eventId,
    relays: receipts,
    successCount: receipts.filter((row) => row.success).length,
    totalRelays: receipts.length,
  };
}

async function dispatchBsky(env: HostedRelayBindings, job: StoredJob): Promise<NonNullable<JobReceipt['bsky']>> {
  const key = env.RELAY_ENCRYPTION_KEY;
  if (!key || !job.bsky) {
    return { success: false, error: 'Bluesky credential envelope rejected' };
  }
  let password = '';
  try {
    password = await decryptEnvelope(job.bsky.appPasswordEncrypted, key);
    const fetchImpl = fetchFor(env);
    const sessionResp = await fetchImpl('https://bsky.social/xrpc/com.atproto.server.createSession', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        identifier: job.bsky.identifier,
        password,
      }),
    });
    if (!sessionResp.ok) {
      return { success: false, error: `ATProto createSession failed with HTTP ${sessionResp.status}` };
    }
    const session = await sessionResp.json() as { accessJwt?: string; did?: string };
    const token = session.accessJwt || '';
    const did = session.did || '';
    if (!token || !did) {
      return { success: false, error: 'ATProto createSession did not return an access token' };
    }
    const recordResp = await fetchImpl('https://bsky.social/xrpc/com.atproto.repo.createRecord', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        repo: did,
        collection: 'app.bsky.feed.post',
        record: {
          $type: 'app.bsky.feed.post',
          text: job.bsky.text,
          createdAt: new Date().toISOString(),
        },
      }),
    });
    if (!recordResp.ok) {
      return { success: false, error: `ATProto dispatch failed with HTTP ${recordResp.status}` };
    }
    const data = await recordResp.json() as { uri?: string };
    return { success: true, uri: data.uri };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Bluesky dispatch failed';
    return { success: false, error: message };
  } finally {
    password = '';
  }
}

async function fireJob(env: HostedRelayBindings, job: StoredJob, nowMs: number): Promise<StoredJob> {
  const receipt: JobReceipt = {};
  const errors: string[] = [];
  if (job.nostr) {
    receipt.nostr = await dispatchNostr(env, job);
    if (receipt.nostr.successCount === 0) errors.push('No configured Nostr relay accepted the note');
  }
  if (job.bsky) {
    receipt.bsky = await dispatchBsky(env, job);
    if (!receipt.bsky.success) errors.push(receipt.bsky.error || 'Bluesky dispatch failed');
  }
  const dispatchedAt = new Date(nowMs).toISOString();
  job.receipt = receipt;
  job.updatedAt = dispatchedAt;
  if (errors.length === 0) {
    job.status = 'dispatched';
    job.dispatchedAt = dispatchedAt;
    receipt.dispatchedAt = dispatchedAt;
    delete job.error;
  } else {
    job.status = 'failed';
    job.error = errors.join('; ');
  }
  return job;
}

export async function sweepDueJobs(env: HostedRelayBindings, nowMs: number): Promise<number> {
  const ids = await readIndex(env);
  let processed = 0;
  for (const id of ids) {
    const job = await readJob(env, id);
    if (!job || (job.status !== 'pending' && job.status !== 'processing')) continue;
    const when = Date.parse(job.scheduledAt);
    if (!Number.isFinite(when) || when > nowMs) continue;
    job.status = 'processing';
    job.updatedAt = new Date(nowMs).toISOString();
    await env.PENNANT_HOSTED_KV.put(jobKey(job.id), JSON.stringify(job));
    const fired = await fireJob(env, job, nowMs);
    await env.PENNANT_HOSTED_KV.put(jobKey(fired.id), JSON.stringify(fired));
    processed += 1;
  }
  return processed;
}

async function getJobStatus(env: HostedRelayBindings, request: Request, jobId: string): Promise<Response> {
  await authorizeJob(env, request);
  const job = await readJob(env, jobId);
  if (!job) throw new HttpError(404, 'Job not found');
  return json(jobStatusBody(job, false));
}

async function route(request: Request, env: HostedRelayBindings): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;

  if (path === '/api/session/verify' && request.method === 'POST') {
    const body = await readJsonBody(request);
    const view = await openSession(env, request, body, true);
    console.log(JSON.stringify({
      message: 'session verified',
      sessionId: view.sessionId,
      profileId: view.profileId,
    }));
    return json(view);
  }

  if (path === '/api/session/me' && request.method === 'GET') {
    const view = await openSession(env, request, {}, false);
    return json(view);
  }

  if ((path === '/api/edge/jobs' || path === '/api/v1/schedule') && request.method === 'POST') {
    return enqueueJob(env, request);
  }

  if (path === '/api/edge/jobs/due' && request.method === 'GET') {
    return listDueJobs(env, request);
  }

  const jobMatch = /^\/api\/(?:edge\/jobs|v1\/job)\/([^/]+)$/.exec(path);
  if (jobMatch && jobMatch[1] !== 'due' && request.method === 'GET') {
    return getJobStatus(env, request, decodeURIComponent(jobMatch[1]));
  }

  if (
    path === '/api/session/verify' ||
    path === '/api/session/me' ||
    path === '/api/edge/jobs' ||
    path === '/api/edge/jobs/due' ||
    path === '/api/v1/schedule' ||
    Boolean(jobMatch && jobMatch[1] !== 'due')
  ) {
    const allow = path === '/api/session/me' || path === '/api/edge/jobs/due' || Boolean(jobMatch && jobMatch[1] !== 'due') ? 'GET' : 'POST';
    return json({ error: 'Method not allowed' }, 405, { Allow: allow });
  }

  return json({ error: 'Not Found' }, 404);
}

const hostedRelay = {
  async fetch(request: Request, env: HostedRelayBindings): Promise<Response> {
    try {
      return await route(request, env);
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.message }, err.status);
      console.error(JSON.stringify({ message: 'hosted relay failed' }));
      return json({ error: 'Hosted relay failed' }, 500);
    }
  },

  async scheduled(event: ScheduledTick, env: HostedRelayBindings): Promise<void> {
    const processed = await sweepDueJobs(env, event.scheduledTime || Date.now());
    console.log(JSON.stringify({
      message: 'hosted relay sweep',
      cron: event.cron,
      processed,
    }));
  },
};

export default hostedRelay;
