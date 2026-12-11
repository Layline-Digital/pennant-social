/**
 * Hosted edge relay.
 *
 * Session records keep a SHA-256 token hash from hashHostedSessionToken.
 * Public responses use the hosted session view and omit the raw token.
 * Scheduled jobs store AES-256-GCM envelopes and pre-signed Nostr events.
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

const MAX_BODY_BYTES = 65536;
const SESSION_PREFIX = 'sessions:';
const JOB_PREFIX = 'jobs:';
const JOB_INDEX_KEY = 'jobs:index';

export interface HostedKv {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface HostedRelayBindings {
  PENNANT_HOSTED_KV: HostedKv;
  RELAY_AUTH_SECRET?: string;
}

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

interface StoredJob {
  id: string;
  tenantId?: string;
  scheduledAt: string;
  status: 'pending' | 'processing' | 'dispatched' | 'failed';
  targets: string[];
  createdAt: string;
  updatedAt: string;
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

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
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
  const left = Buffer.from(presented, 'utf8');
  const right = Buffer.from(expected, 'utf8');
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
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

async function readJsonBody(request: Request): Promise<unknown> {
  const declared = Number(request.headers.get('content-length') || '0');
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    throw new HttpError(413, 'Request body exceeds the hosted relay limit');
  }
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) {
    throw new HttpError(413, 'Request body exceeds the hosted relay limit');
  }
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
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
  const sessionHeader = parseHostedAuthorization(header ?? undefined);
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
  } else if (!header) {
    throw new HttpError(401, 'Hosted session required');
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

function readBsky(value: unknown): BskyEnvelope | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new HttpError(400, 'Invalid bsky payload');
  const identifier = requireText(value, 'identifier');
  const appPasswordEncrypted = requireText(value, 'appPasswordEncrypted');
  if (typeof value.text !== 'string') throw new HttpError(400, 'Missing text');
  if (!/^[0-9a-fA-F]{24}:[0-9a-fA-F]{32,}$/.test(appPasswordEncrypted)) {
    throw new HttpError(400, 'Bluesky credential must be an AES-256-GCM envelope');
  }
  return {
    identifier,
    appPasswordEncrypted,
    text: value.text,
  };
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
  if (includePayload) {
    if (job.bsky) body.bsky = job.bsky;
    if (job.nostr) body.nostr = job.nostr;
  }
  return body;
}

async function authorizeJob(
  env: HostedRelayBindings,
  request: Request,
): Promise<{ profileId?: string }> {
  const header = request.headers.get('authorization');
  const sessionHeader = parseHostedAuthorization(header ?? undefined);
  if (sessionHeader) {
    const view = await openSession(env, request, {}, false);
    return { profileId: view.profileId };
  }
  const bearer = readBearer(header);
  if (!bearer) throw new HttpError(401, 'Authorization required');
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

  const bsky = readBsky(body.bsky);
  const nostr = readNostr(body.nostr);
  if (!bsky && !nostr) throw new HttpError(400, 'Job requires a nostr or bsky payload');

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
  if (bsky) job.bsky = bsky;
  if (nostr) job.nostr = nostr;

  const serialized = JSON.stringify(job);
  if (serialized.includes('nsec1')) throw new HttpError(400, 'Pre-signed Nostr event rejected');
  await env.PENNANT_HOSTED_KV.put(jobKey(job.id), serialized);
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

export async function sweepDueJobs(env: HostedRelayBindings, nowMs: number): Promise<number> {
  const ids = await readIndex(env);
  let processing = 0;
  for (const id of ids) {
    const job = await readJob(env, id);
    if (!job || job.status !== 'pending') continue;
    const when = Date.parse(job.scheduledAt);
    if (!Number.isFinite(when) || when > nowMs) continue;
    job.status = 'processing';
    job.updatedAt = new Date(nowMs).toISOString();
    await env.PENNANT_HOSTED_KV.put(jobKey(job.id), JSON.stringify(job));
    processing += 1;
  }
  return processing;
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

  if (path === '/api/edge/jobs' && request.method === 'POST') {
    return enqueueJob(env, request);
  }

  if (path === '/api/edge/jobs/due' && request.method === 'GET') {
    return listDueJobs(env, request);
  }

  if (
    path === '/api/session/verify' ||
    path === '/api/session/me' ||
    path === '/api/edge/jobs' ||
    path === '/api/edge/jobs/due'
  ) {
    return json({ error: 'Method not allowed' }, 405);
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
    const processing = await sweepDueJobs(env, event.scheduledTime || Date.now());
    console.log(JSON.stringify({
      message: 'hosted relay sweep',
      cron: event.cron,
      processing,
    }));
  },
};

export default hostedRelay;
