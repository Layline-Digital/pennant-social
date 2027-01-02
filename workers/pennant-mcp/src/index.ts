/**
 * Pennant MCP edge router.
 *
 * Rate limits and cached discovery run before a tenant Durable Object wakes.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import crypto from 'node:crypto';
import {
  CACHE_SECONDS,
  IMPORT_MAX_BYTES,
  POSTS_PER_MINUTE,
  cacheControl,
  minuteBucket,
  unauthMonthlyCap,
  utcMonth,
  type McpPlan,
} from './guardrails.ts';
import { verifySupporterToken } from './ed25519.ts';
import {
  LIST_IDS,
  buildUnsubscribeUrl,
  listDripIndexKey,
  listDripKey,
  listDripPrefix,
  signListUnsubscribe,
  verifyListUnsubscribe,
} from './lists.ts';
import { formatMonthlyUsageCard, renderLlmsTxt, renderMcpJson, renderShowpiece, renderSkillMd } from './html-showpiece.ts';
import { mcpAppCardResponse } from './mcp-app-card.ts';
import { sanitizeCachedStartHereBody, toolsForHandle } from './tenant-zero-tools.ts';
import { billingFromStripe, executeReap, verifyStripeSignature, type BillingRecord } from './reaper.ts';

export {
  CAPABILITY_GRANT_SCHEMA,
  CAPABILITY_GRANT_SCOPES,
  CAPABILITY_GRANT_TARGETS,
  CapabilityGrantError,
  HostedWriteIsolationError,
  TenantNodeDO,
  assertHostedWriteIsolation,
  canonicalCapabilityGrant,
  isHostedWriteTarget,
  isPrivateVaultWriteArgs,
  isPrivateVaultWriteCall,
  parseCapabilityGrant,
  signCapabilityGrant,
  verifyCapabilityGrant,
  verifyCapabilityGrantSignature,
  type CapabilityGrant,
  type CapabilityGrantErrorCode,
  type CapabilityGrantScope,
  type CapabilityGrantTarget,
  type VerifyCapabilityGrantOptions,
} from './durable-object.ts';
import { HostedWriteIsolationError } from './durable-object.ts';

export interface EdgeKv {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  delete?(key: string): Promise<void>;
  list?(options?: { prefix?: string; limit?: number; cursor?: string }): Promise<{ keys: { name: string }[] }>;
}

export interface EdgeCache {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
  delete?(request: Request): Promise<boolean>;
}

export interface R2BucketLike {
  put(key: string, value: Uint8Array | ArrayBuffer | string): Promise<unknown>;
}

export interface DurableId {
  toString(): string;
  name?: string;
}

export interface DurableNamespace {
  idFromName(name: string): DurableId;
  get(id: DurableId): { fetch(request: Request): Promise<Response> };
}

export interface AssetBinding {
  fetch(request: Request): Promise<Response>;
}

export interface McpEnv {
  TENANT_NODE: DurableNamespace;
  MCP_BACKUPS: R2BucketLike;
  MCP_EDGE_QUOTA: EdgeKv;
  EDGE_CACHE?: EdgeCache;
  ASSETS?: AssetBinding;
  INGEST_BEARER?: string;
  SUPPORTER_PUBKEY?: string;
  MACAROON_SECRET?: string;
  TURNSTILE_SECRET?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  UNSUBSCRIBE_SECRET?: string;
  CLOUDFLARE_API_TOKEN?: string;
  CLOUDFLARE_ZONE_ID?: string;
  RESEND_API_KEY?: string;
  WELCOME_EMAIL_FROM?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

const RESERVED = new Set(['www', 'app', 'social', 'mail', 'api']);

export const DEDICATED_MCP_HOSTS: Readonly<Record<string, string>> = {
  'mcp.alanwoodyard.com': 'alanwoodyard',
  'mcp.laylinedigital.com': 'layline',
  'mcp.bosunpkm.com': 'bosun',
  'mcp.fixdiyai.com': 'fixdiyai',
  'mcp.accessparalegalservices.com': 'ap-multitool',
};

export function resolveHandle(host: string, custom: string | null): string | null {
  const name = host.split(':')[0].trim().toLowerCase();
  const dedicated = DEDICATED_MCP_HOSTS[name];
  if (dedicated) return dedicated;
  const branded = /^([a-z0-9-]{1,63})\.pennant\.laylinedigital\.com$/.exec(name);
  if (branded && !RESERVED.has(branded[1])) return branded[1];
  if (custom && /^[a-z0-9-]{1,63}$/.test(custom)) return custom;
  return null;
}

function cleanHost(value: string | null): string {
  const host = (value || '').split(',')[0].trim().toLowerCase();
  if (!/^[a-z0-9.-]+(?::\d+)?$/.test(host)) return '';
  return host;
}

function requestHost(request: Request): string {
  return cleanHost(request.headers.get('host')) || cleanHost(new URL(request.url).host);
}

function canonicalPath(pathname: string): string {
  if (!pathname) return '/';
  const trimmed = pathname.replace(/\/+$/, '');
  return trimmed || '/';
}

function isWellKnownMcp(pathname: string): boolean {
  return pathname === '/.well-known/mcp.json' || pathname === '/mcp/.well-known/mcp.json';
}

function clientIp(request: Request): string {
  return request.headers.get('cf-connecting-ip') || '0.0.0.0';
}

function nowMs(env: McpEnv): number {
  return env.now ? env.now() : Date.now();
}

function bearer(header: string | null): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match ? match[1] : null;
}

function timingToken(presented: string | null, expected: string | undefined): boolean {
  if (!presented || !expected) return false;
  const left = crypto.createHash('sha256').update(presented, 'utf8').digest();
  const right = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(left, right);
}

function pickCache(env: McpEnv): EdgeCache {
  if (env.EDGE_CACHE) return env.EDGE_CACHE;
  const globalCaches = (globalThis as { caches?: { default?: EdgeCache } }).caches;
  if (globalCaches?.default) return globalCaches.default;
  return { async match() { return undefined; }, async put() { return undefined; } };
}

function json(body: unknown, status = 200, extra?: Headers): Response {
  const headers = extra || new Headers();
  headers.set('content-type', 'application/json; charset=utf-8');
  headers.set('x-content-type-options', 'nosniff');
  return new Response(JSON.stringify(body), { status, headers });
}

async function cached429(cache: EdgeCache, key: Request, message: string): Promise<Response> {
  const headers = new Headers();
  headers.set('content-type', 'application/json; charset=utf-8');
  headers.set('cache-control', 'public, max-age=60');
  headers.set('x-content-type-options', 'nosniff');
  const response = new Response(JSON.stringify({ error: message }), { status: 429, headers });
  await cache.put(key, response.clone());
  return response;
}

function tenantRequest(request: Request, handle: string, body?: string): Request {
  const parsed = new URL(request.url);
  const headers = new Headers(request.headers);
  headers.set('x-pennant-handle', handle);
  headers.delete('content-length');
  headers.delete('transfer-encoding');
  const init: RequestInit = {
    method: request.method,
    headers,
  };
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    init.body = body ?? '';
  }
  return new Request(`https://tenant.internal${canonicalPath(parsed.pathname)}${parsed.search}`, init);
}

function internalRequest(handle: string, pathname: string, method = 'POST'): Request {
  return new Request(`https://tenant.internal${pathname}`, {
    method,
    headers: { 'x-pennant-handle': handle },
  });
}

async function planFor(env: McpEnv, handle: string): Promise<McpPlan> {
  const stored = await env.MCP_EDGE_QUOTA.get(`plan:${handle}`);
  return stored === 'mcp-network' ? 'mcp-network' : 'mcp-solo';
}

async function bump(env: McpEnv, key: string): Promise<number> {
  const current = Number(await env.MCP_EDGE_QUOTA.get(key) || '0');
  const next = (Number.isFinite(current) ? current : 0) + 1;
  await env.MCP_EDGE_QUOTA.put(key, String(next));
  return next;
}

function isStartHere(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return false;
  const message = payload as { method?: string; params?: { name?: string; arguments?: Record<string, unknown> } };
  if (message.method !== 'tools/call') return false;
  if (message.params?.name !== 'start_here') return false;
  const args = message.params.arguments || {};
  return Object.keys(args).length === 0;
}

function startHereCacheKey(origin: string): Request {
  return new Request(`${origin}/__cache/start_here`);
}

async function sanitizedStartHereResponse(response: Response): Promise<Response> {
  const cleaned = sanitizeCachedStartHereBody(await response.text());
  return new Response(cleaned, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

async function cachedStartHere(cache: EdgeCache, origin: string): Promise<Response | undefined> {
  const hit = await cache.match(startHereCacheKey(origin));
  if (!hit) return undefined;
  return sanitizedStartHereResponse(hit);
}

async function storeStartHere(cache: EdgeCache, origin: string, response: Response): Promise<void> {
  await cache.put(startHereCacheKey(origin), await sanitizedStartHereResponse(response.clone()));
}

async function authed(request: Request, env: McpEnv, handle: string): Promise<boolean> {
  const header = request.headers.get('authorization');
  if (timingToken(bearer(header), env.INGEST_BEARER)) return true;
  const token = bearer(header);
  if (!token || !env.SUPPORTER_PUBKEY || !token.startsWith('v1.')) return false;
  return verifySupporterToken({ token, publicKey: env.SUPPORTER_PUBKEY, handle, nowMs: nowMs(env) });
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const WELCOME_EMAIL_SUBJECT = 'Your Pennant MCP node is ready';
const DAY3_EMAIL_SUBJECT = 'Connect your first source and test a live query';
const DAY8_EMAIL_SUBJECT = 'Flat pricing with zero per-query token bills';
const DAY3_MS = 72 * 60 * 60 * 1000;
const DAY8_MS = 192 * 60 * 60 * 1000;
const DRIP_BATCH_LIMIT = 20;
const DRIP_INDEX_KEY = listDripIndexKey(LIST_IDS.MCP);
const ACTIVE_TENANTS_KEY = 'tenants:active';

export interface DripRecord {
  email: string;
  list?: string;
  subscribedAt: string;
  day3SentAt: string | null;
  day8SentAt: string | null;
  unsubscribed: boolean;
}

export function dripKeyFor(email: string): string {
  return listDripKey(LIST_IDS.MCP, email);
}

function unsubscribeSecret(env: McpEnv): string {
  return env.UNSUBSCRIBE_SECRET || env.MACAROON_SECRET || env.INGEST_BEARER || '';
}

export function signUnsubscribe(email: string, secret: string): string {
  return signListUnsubscribe(LIST_IDS.MCP, email, secret);
}

export function verifyUnsubscribe(email: string, sig: string, secret: string): boolean {
  return verifyListUnsubscribe(LIST_IDS.MCP, email, sig, secret);
}

export function unsubscribeUrl(origin: string, email: string, secret: string): string {
  return buildUnsubscribeUrl(origin, LIST_IDS.MCP, email, secret);
}

function welcomeEmailText(unsubLink: string): string {
  return [
    'Your Pennant MCP node is ready.',
    '',
    'Each node is an isolated SQLite FTS5 store. The read-only MCP endpoint returns excerpts with a source path, a line or timestamp offset, and a SHA-256 hash.',
    '',
    'Step 1: Open https://pennant.laylinedigital.com/mcp/ and connect your first public source: RSS, Substack, Bluesky, Mastodon, Nostr, GitHub, or Markdown. You can also push notes directly from Pennant Hoist.',
    '',
    'Step 2: Open your node URL in a browser and run a test query in the built-in tool tester to verify returned excerpts and offsets.',
    '',
    'Step 3: Copy your read-only endpoint URL into Claude, Cursor, or any MCP-compatible client.',
    '',
    `Unsubscribe: ${unsubLink}`,
    'Layline Digital',
  ].join('\n');
}

function day3EmailText(unsubLink: string): string {
  return [
    'Connect a public source or Pennant Hoist and test a live query on your Pennant MCP node.',
    '',
    'Open https://pennant.laylinedigital.com/mcp/#onboard and add a public source such as RSS, Substack, Bluesky, Mastodon, Nostr, GitHub, or Markdown. If you already use Pennant Hoist on your workstation, push notes straight to your node with your ingest token.',
    '',
    'After syncing, run start_here and search in the tool tester to check returned excerpts and offsets in real time.',
    '',
    `Unsubscribe: ${unsubLink}`,
    'Layline Digital',
  ].join('\n');
}

function day8EmailText(unsubLink: string): string {
  return [
    'Pennant MCP uses flat pricing with zero per-query token bills.',
    '',
    'Search, teasers, and ingestion run on SQLite FTS5 with zero server-side LLM calls. Plans are predictable every month:',
    '- Solo $9/mo',
    '- Network $24/mo',
    '- Full Mast $12/mo',
    '- Fleet $29/mo',
    '',
    'Pick a plan at https://pennant.laylinedigital.com/mcp/#pricing',
    '',
    `Unsubscribe: ${unsubLink}`,
    'Layline Digital',
  ].join('\n');
}

async function sendResendEmail(
  env: McpEnv,
  email: string,
  subject: string,
  text: string,
  label: string,
  unsubLink = '',
): Promise<boolean> {
  const apiKey = env.RESEND_API_KEY;
  if (!apiKey) {
    console.log(`[${label}] RESEND_API_KEY unset; email skipped`);
    return false;
  }

  const payload: Record<string, unknown> = {
    from: env.WELCOME_EMAIL_FROM || 'Pennant MCP <hello@laylinedigital.com>',
    to: [email],
    subject,
    text,
  };
  if (unsubLink && unsubLink.includes('sig=')) {
    payload.headers = {
      'List-Unsubscribe': `<${unsubLink}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    };
  }

  const fetchFn = env.fetchImpl || fetch;
  try {
    const response = await fetchFn('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    if (!response.ok) {
      console.log(`[${label}] Resend email failed with status ${response.status}`);
      return false;
    }
    return true;
  } catch {
    console.log(`[${label}] Resend email failed`);
    return false;
  }
}

async function sendWelcomeEmail(env: McpEnv, email: string, origin = 'https://mcp.laylinedigital.com'): Promise<boolean> {
  const unsubLink = unsubscribeUrl(origin, email, unsubscribeSecret(env));
  return sendResendEmail(env, email, WELCOME_EMAIL_SUBJECT, welcomeEmailText(unsubLink), 'waitlist', unsubLink);
}

async function rememberDripKey(env: McpEnv, key: string): Promise<void> {
  const raw = await env.MCP_EDGE_QUOTA.get(DRIP_INDEX_KEY);
  const list = raw ? JSON.parse(raw) as string[] : [];
  if (!list.includes(key)) {
    list.push(key);
    await env.MCP_EDGE_QUOTA.put(DRIP_INDEX_KEY, JSON.stringify(list.slice(-5000)));
  }
}

async function listDripKeys(env: McpEnv): Promise<string[]> {
  if (typeof env.MCP_EDGE_QUOTA.list === 'function') {
    const listed = await env.MCP_EDGE_QUOTA.list({ prefix: listDripPrefix(LIST_IDS.MCP), limit: DRIP_BATCH_LIMIT });
    return (listed.keys || []).map((item) => item.name).slice(0, DRIP_BATCH_LIMIT);
  }
  const raw = await env.MCP_EDGE_QUOTA.get(DRIP_INDEX_KEY);
  const list = raw ? JSON.parse(raw) as string[] : [];
  return list.slice(0, DRIP_BATCH_LIMIT);
}

function unsubscribeConfirmationHtml(email: string): string {
  const safeEmail = email
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Unsubscribed from Pennant MCP</title>
</head>
<body>
  <main>
    <h1>You are unsubscribed</h1>
    <p>${safeEmail} will not receive further drip emails from Pennant MCP.</p>
    <p>Layline Digital</p>
  </main>
</body>
</html>`;
}

function corsFor(request: Request): Headers {
  const headers = new Headers();
  const origin = request.headers.get('origin') || '';
  const allowed = origin === 'https://pennant.laylinedigital.com'
    || origin === 'https://mcp.alanwoodyard.com'
    || /^https:\/\/[a-z0-9-]{1,63}\.pennant\.laylinedigital\.com$/.test(origin)
    || /^http:\/\/127\.0\.0\.1:\d+$/.test(origin)
    || /^http:\/\/localhost:\d+$/.test(origin);
  if (allowed) {
    headers.set('access-control-allow-origin', origin);
    headers.set('vary', 'origin');
  }
  headers.set('access-control-allow-methods', 'GET, POST, DELETE, OPTIONS');
  headers.set('access-control-allow-headers', 'authorization, content-type, accept, mcp-protocol-version, mcp-session-id, last-event-id');
  headers.set('access-control-expose-headers', 'mcp-protocol-version, mcp-session-id');
  headers.set('access-control-max-age', '600');
  return headers;
}

function finish(request: Request, response: Response): Response {
  const extra = corsFor(request);
  if (!extra.get('access-control-allow-origin')) return response;
  const headers = new Headers(response.headers);
  extra.forEach((value, key) => headers.set(key, value));
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

async function issuedIngestToken(env: McpEnv, handle: string, presented: string | null): Promise<boolean> {
  const stored = await env.MCP_EDGE_QUOTA.get(`ingest-token:${handle}`);
  return timingToken(presented, stored || undefined);
}

async function waitlist(request: Request, env: McpEnv, handle: string, origin = 'https://mcp.laylinedigital.com'): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    const parsed = await request.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return json({ ok: false, error: 'invalid_json' }, 400);
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return json({ ok: false, error: 'invalid_json' }, 400);
  }
  const honeypot = ['company', 'website', 'honeypot', 'hp'].some((name) => {
    const value = body[name];
    if (typeof value === 'string') return value.trim() !== '';
    return value != null && value !== false;
  });
  if (honeypot) return json({ ok: false, error: 'honeypot' }, 400);
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  if (!EMAIL_PATTERN.test(email) || email.length > 254 || email.includes('..')) {
    return json({ ok: false, error: 'invalid_email' }, 400);
  }
  const storageKey = `waitlist:${handle}:${email}`;
  const subscribedAt = new Date(nowMs(env)).toISOString();
  try {
    const existing = await env.MCP_EDGE_QUOTA.get(storageKey);
    if (existing) return json({ ok: true, email, alreadySubscribed: true });
    await env.MCP_EDGE_QUOTA.put(storageKey, JSON.stringify({
      email,
      handle,
      subscribedAt,
      source: 'pennant-mcp',
    }));
    const dKey = dripKeyFor(email);
    const dripRecord: DripRecord = {
      email,
      list: LIST_IDS.MCP,
      subscribedAt,
      day3SentAt: null,
      day8SentAt: null,
      unsubscribed: false,
    };
    await env.MCP_EDGE_QUOTA.put(dKey, JSON.stringify(dripRecord));
    await rememberDripKey(env, dKey);
  } catch {
    return json({ ok: false, error: 'kv_write_failed', message: 'Waitlist storage could not save this address.' }, 503);
  }
  const emailSent = await sendWelcomeEmail(env, email, origin);
  return json({ ok: true, email, email_sent: emailSent });
}

async function handleUnsubscribe(request: Request, env: McpEnv): Promise<Response> {
  const url = new URL(request.url);
  let email = (url.searchParams.get('email') || '').trim().toLowerCase();
  let sig = (url.searchParams.get('sig') || '').trim();
  let list = (url.searchParams.get('list') || LIST_IDS.MCP).trim();
  if (request.method === 'POST' && (!email || !sig)) {
    const contentType = (request.headers.get('content-type') || '').toLowerCase();
    try {
      if (contentType.includes('application/json')) {
        const parsed = await request.json() as Record<string, unknown>;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          if (!email && typeof parsed.email === 'string') email = parsed.email.trim().toLowerCase();
          if (!sig && typeof parsed.sig === 'string') sig = parsed.sig.trim();
          if (typeof parsed.list === 'string' && parsed.list.trim()) list = parsed.list.trim();
        }
      } else if (contentType.includes('application/x-www-form-urlencoded')) {
        const form = new URLSearchParams(await request.text());
        if (!email) email = (form.get('email') || '').trim().toLowerCase();
        if (!sig) sig = (form.get('sig') || '').trim();
        const formList = (form.get('list') || '').trim();
        if (formList) list = formList;
      }
    } catch {
      // Fall through to validation with query parameters.
    }
  }
  if (list !== LIST_IDS.MCP) {
    return json({ ok: false, error: 'invalid_list' }, 400);
  }
  if (!EMAIL_PATTERN.test(email) || email.length > 254 || email.includes('..')) {
    return json({ ok: false, error: 'invalid_email' }, 400);
  }
  if (!verifyUnsubscribe(email, sig, unsubscribeSecret(env))) {
    return json({ ok: false, error: 'invalid_signature' }, 400);
  }
  const key = dripKeyFor(email);
  const existingRaw = await env.MCP_EDGE_QUOTA.get(key);
  let record: DripRecord;
  if (existingRaw) {
    try {
      const parsed = JSON.parse(existingRaw) as Partial<DripRecord>;
      record = {
        email,
        list: LIST_IDS.MCP,
        subscribedAt: typeof parsed.subscribedAt === 'string' ? parsed.subscribedAt : new Date(nowMs(env)).toISOString(),
        day3SentAt: typeof parsed.day3SentAt === 'string' ? parsed.day3SentAt : null,
        day8SentAt: typeof parsed.day8SentAt === 'string' ? parsed.day8SentAt : null,
        unsubscribed: true,
      };
    } catch {
      record = {
        email,
        list: LIST_IDS.MCP,
        subscribedAt: new Date(nowMs(env)).toISOString(),
        day3SentAt: null,
        day8SentAt: null,
        unsubscribed: true,
      };
    }
  } else {
    record = {
      email,
      list: LIST_IDS.MCP,
      subscribedAt: new Date(nowMs(env)).toISOString(),
      day3SentAt: null,
      day8SentAt: null,
      unsubscribed: true,
    };
  }
  await env.MCP_EDGE_QUOTA.put(key, JSON.stringify(record));
  const accept = (request.headers.get('accept') || '').toLowerCase();
  if (request.method === 'POST' || accept.includes('application/json')) {
    return json({ ok: true, email, list: LIST_IDS.MCP, unsubscribed: true }, 200);
  }
  const headers = new Headers({
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  return new Response(unsubscribeConfirmationHtml(email), { status: 200, headers });
}

async function handleStatus(env: McpEnv, handle: string): Promise<Response> {
  const month = utcMonth(nowMs(env));
  const queriesThisMonth = Number(await env.MCP_EDGE_QUOTA.get(`unauth:${handle}:${month}`) || '0');
  const safeQueries = Number.isFinite(queriesThisMonth) && queriesThisMonth >= 0 ? Math.floor(queriesThisMonth) : 0;
  let sources: Array<{ id: string; last_sync_at: string; paused: boolean; failures: number; status: 'ok' | 'unchanged' | 'paused' }> = [];
  const doResp = await forward(env, handle, internalRequest(handle, '/internal/status', 'GET'));
  if (doResp.ok) {
    const payload = await doResp.json() as { sources?: typeof sources };
    if (Array.isArray(payload.sources)) sources = payload.sources;
  }
  return json({
    ok: true,
    handle,
    month,
    queries_this_month: safeQueries,
    token_bill_usd: 0,
    usage_card: formatMonthlyUsageCard(safeQueries),
    sources,
  });
}

function forwardedIngestHeaders(request: Request, ingestBearer: string): Headers {
  const headers = new Headers(request.headers);
  headers.set('authorization', `Bearer ${ingestBearer}`);
  headers.delete('content-length');
  headers.delete('transfer-encoding');
  return headers;
}

async function onboard(request: Request, env: McpEnv, cache: EdgeCache, handle: string, origin: string): Promise<Response> {
  let body: { sources?: unknown; key?: unknown };
  try {
    const parsed = await request.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return json({ ok: false, error: 'bad json' }, 400);
    body = parsed as { sources?: unknown; key?: unknown };
  } catch {
    return json({ ok: false, error: 'bad json' }, 400);
  }
  if (!Array.isArray(body.sources) || body.sources.length < 2) {
    return json({ ok: false, error: 'two sources required' }, 400);
  }
  const headerToken = bearer(request.headers.get('authorization'));
  const bodyToken = typeof body.key === 'string' ? body.key.trim() : '';
  const token = headerToken || bodyToken;
  if (!token || !token.startsWith('v1.') || !env.SUPPORTER_PUBKEY) {
    return json({ ok: false, error: 'no free hosted node' }, 402);
  }
  const allowed = await verifySupporterToken({ token, publicKey: env.SUPPORTER_PUBKEY, handle, nowMs: nowMs(env) });
  if (!allowed) return json({ ok: false, error: 'no free hosted node' }, 402);
  const response = await forward(env, handle, new Request('https://tenant.internal/internal/onboard', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-pennant-handle': handle },
    body: JSON.stringify({ sources: body.sources.slice(0, 4) }),
  }));
  if (!response.ok) return response;
  const payload = await response.json() as { written?: unknown; ran?: unknown; sources?: unknown; states?: unknown };
  const ingestToken = crypto.randomBytes(24).toString('hex');
  await env.MCP_EDGE_QUOTA.put(`ingest-token:${handle}`, ingestToken);
  if (Array.isArray(payload.states) && payload.states.length) {
    await env.MCP_EDGE_QUOTA.put(`sources:${handle}`, JSON.stringify(payload.states));
  }
  await rememberTenant(env, handle);
  if (cache.delete) await cache.delete(startHereCacheKey(origin));
  const host = origin.replace(/^https:\/\//, '');
  return json({
    ok: true,
    handle,
    endpoint: `https://${host}/mcp`,
    ingestToken,
    node: `https://${host}`,
    written: payload.written || [],
    ran: payload.ran || [],
    sources: payload.sources || [],
  });
}

export async function handleFetch(request: Request, env: McpEnv): Promise<Response> {
  const url = new URL(request.url);
  const pathname = canonicalPath(url.pathname);
  if (pathname === '/webhooks/stripe' && request.method === 'POST') {
    return stripeWebhook(request, env);
  }
  const host = requestHost(request);
  const custom = host ? await env.MCP_EDGE_QUOTA.get(`custom-host:${host.split(':')[0]}`) : null;
  const handle = resolveHandle(host, custom);
  if (!handle) return json({ error: 'unknown host' }, 404);
  if (request.method === 'GET' && pathname === '/internal/usage') {
    const presented = bearer(request.headers.get('authorization'));
    const operator = timingToken(presented, env.INGEST_BEARER);
    const issued = operator ? false : await issuedIngestToken(env, handle, presented);
    if (!operator && !issued) return json({ error: 'bearer required' }, 401);
    return finish(request, await forward(env, handle, internalRequest(handle, '/internal/usage', 'GET')));
  }
  if (pathname.startsWith('/internal/')) return json({ error: 'not found' }, 404);
  if (request.method === 'OPTIONS') {
    const headers = corsFor(request);
    headers.set('x-content-type-options', 'nosniff');
    return new Response(null, { status: 204, headers });
  }

  const cache = pickCache(env);
  const origin = `https://${host.split(':')[0]}`;
  if ((request.method === 'GET' || request.method === 'HEAD') && pathname === '/og-alan-mcp-1200x630.png') {
    return ogCard(request, env, 'og-alan-mcp-1200x630.png');
  }
  if ((request.method === 'GET' || request.method === 'HEAD') && pathname === '/og-image.png') {
    if (handle === 'alanwoodyard') return json({ error: 'not found' }, 404);
    return ogCard(request, env, 'og-image.png');
  }
  if ((request.method === 'GET' || request.method === 'POST') && pathname === '/api/unsubscribe') {
    return handleUnsubscribe(request, env);
  }
  if (request.method === 'GET' && pathname === '/api/status') {
    return finish(request, await handleStatus(env, handle));
  }
  if (request.method === 'GET' && pathname === '/manifest.webmanifest') {
    const manifest = JSON.stringify({
      name: 'Send to My MCP',
      short_name: 'My MCP',
      start_url: '/intake',
      display: 'standalone',
      share_target: {
        action: '/intake',
        method: 'GET',
        params: { title: 'title', text: 'text', url: 'url' },
      },
    }, null, 2);
    return new Response(manifest, {
      status: 200,
      headers: { 'content-type': 'application/manifest+json; charset=utf-8', 'cache-control': 'public, max-age=300' },
    });
  }
  if (request.method === 'GET' && pathname === '/intake') {
    const monthlyQueries = Number(await env.MCP_EDGE_QUOTA.get(`unauth:${handle}:${utcMonth(nowMs(env))}`) || '0');
    return new Response(renderShowpiece(origin, handle, Number.isFinite(monthlyQueries) ? monthlyQueries : 0), {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
    });
  }

  if (request.method === 'DELETE' && (pathname === '/' || pathname === '/mcp')) {
    return finish(request, new Response(null, {
      status: 204,
      headers: {
        'mcp-protocol-version': '2026-07-28',
        'x-content-type-options': 'nosniff',
      },
    }));
  }

  if ((request.method === 'GET' || request.method === 'HEAD') && (pathname === '/SKILL.md' || pathname === '/.well-known/skills/SKILL.md')) {
    const headers = new Headers({
      'content-type': 'text/markdown; charset=utf-8',
      'cache-control': cacheControl(),
      'x-content-type-options': 'nosniff',
    });
    if (request.method === 'HEAD') {
      return finish(request, new Response(null, { status: 200, headers }));
    }
    return finish(request, new Response(renderSkillMd(origin, handle), { status: 200, headers }));
  }

  if ((request.method === 'GET' || request.method === 'HEAD') && (pathname === '/ui/citation-card' || pathname === '/mcp/ui/citation-card')) {
    return finish(request, mcpAppCardResponse(origin, handle, request.method === 'HEAD'));
  }

  if (request.method === 'GET' && (pathname === '/' || pathname === '/mcp')) {
    const accept = (request.headers.get('accept') || '').toLowerCase();
    if (accept.includes('text/event-stream') && !accept.includes('application/json') && !accept.includes('text/html')) {
      return finish(request, new Response(JSON.stringify({ error: 'Method Not Allowed' }), {
        status: 405,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          allow: 'POST, DELETE, OPTIONS',
          'mcp-protocol-version': '2026-07-28',
          'x-content-type-options': 'nosniff',
        },
      }));
    }
  }

  const discoveryGet = request.method === 'GET' && (pathname === '/' || pathname === '/mcp' || isWellKnownMcp(pathname) || pathname === '/llms.txt');
  const documentHead = request.method === 'HEAD' && (pathname === '/' || pathname === '/mcp' || isWellKnownMcp(pathname));
  if (discoveryGet || documentHead) {
    const kind = (pathname === '/' || pathname === '/mcp') && wantsHtmlLanding(request) ? 'html' : 'json';
    const cacheKey = new Request(`${origin}${pathname}?view=${kind}`);
    if (request.method === 'GET') {
      const hit = await cache.match(cacheKey);
      if (hit) return hit;
    }
    const monthlyQueries = kind === 'html'
      ? Number(await env.MCP_EDGE_QUOTA.get(`unauth:${handle}:${utcMonth(nowMs(env))}`) || '0')
      : 0;
    const response = discovery(pathname, kind, origin, handle, Number.isFinite(monthlyQueries) ? monthlyQueries : 0);
    if (request.method === 'HEAD') {
      return new Response(null, { status: response.status, headers: response.headers });
    }
    await cache.put(cacheKey, response.clone());
    return response;
  }

  if (request.method === 'POST' && pathname === '/api/waitlist') {
    const blocked = await postShield(request, env, cache, handle);
    if (blocked) return finish(request, blocked);
    return finish(request, await waitlist(request, env, handle, origin));
  }

  if (request.method === 'POST' && pathname === '/api/onboard') {
    const blocked = await postShield(request, env, cache, handle);
    if (blocked) return finish(request, blocked);
    return finish(request, await onboard(request, env, cache, handle, origin));
  }

  if (request.method === 'POST' && (pathname === '/api/vault/write' || pathname === '/api/private-vault/write' || pathname === '/vault/write')) {
    const isolation = new HostedWriteIsolationError({ path: pathname });
    return finish(request, json(isolation.toHttpBody(), isolation.status));
  }

  if (request.method === 'POST' && (pathname === '/' || pathname === '/mcp' || pathname === '/api/ingest' || pathname === '/ingest')) {
    const blocked = await postShield(request, env, cache, handle);
    if (blocked) return finish(request, blocked);
    if (pathname === '/api/ingest' || pathname === '/ingest') {
      const presented = bearer(request.headers.get('authorization'));
      if (!presented) return json({ error: 'bearer required' }, 401);
      const operator = timingToken(presented, env.INGEST_BEARER);
      const issued = operator ? false : await issuedIngestToken(env, handle, presented);
      if (!operator && !issued) return json({ error: 'forbidden' }, 403);
      if (!operator && !env.INGEST_BEARER) return json({ error: 'bearer required' }, 401);
      const raw = await request.text();
      if (new TextEncoder().encode(raw).byteLength > IMPORT_MAX_BYTES) {
        return json({ error: 'payload exceeds 5 MB' }, 413);
      }
      let push: { plan?: string } = {};
      try { push = JSON.parse(raw) as { plan?: string }; } catch { return json({ error: 'bad json' }, 400); }
      if (push.plan === 'mcp-solo' || push.plan === 'mcp-network') {
        await env.MCP_EDGE_QUOTA.put(`plan:${handle}`, push.plan);
      }
      await rememberTenant(env, handle);
      const targetUrl = pathname === '/ingest' ? request.url.replace(/\/ingest$/, '/api/ingest') : request.url;
      const inbound = issued
        ? new Request(targetUrl, { method: 'POST', headers: forwardedIngestHeaders(request, env.INGEST_BEARER || ''), body: raw })
        : new Request(targetUrl, { method: 'POST', headers: request.headers, body: raw });
      const response = await forward(env, handle, tenantRequest(inbound, handle, raw));
      if (response.ok && cache.delete) {
        await cache.delete(startHereCacheKey(origin));
      }
      return finish(request, response);
    }
    const raw = await request.text();
    let payload: unknown = null;
    try { payload = JSON.parse(raw); } catch { payload = null; }
    if (isStartHere(payload)) {
      const hit = await cachedStartHere(cache, origin);
      if (hit) return finish(request, hit);
    }
    if (!(await authed(request, env, handle))) {
      const limited = await monthlyShield(env, cache, handle, clientIp(request));
      if (limited) return finish(request, limited);
    }
    const response = await forward(env, handle, tenantRequest(request, handle, raw));
    if (isStartHere(payload) && response.ok) {
      await storeStartHere(cache, origin, response);
    }
    return finish(request, response);
  }

  if (request.method === 'GET' && pathname === '/v1/inbox') {
    if (!timingToken(bearer(request.headers.get('authorization')), env.INGEST_BEARER)) {
      return json({ error: 'bearer required' }, 401);
    }
    return finish(request, await forward(env, handle, tenantRequest(request, handle)));
  }

  if (request.method === 'GET' && pathname === '/start_here') {
    const hit = await cachedStartHere(cache, origin);
    if (hit) return hit;
    const rpc = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'start_here', arguments: {} } });
    const response = await forward(env, handle, new Request(request.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pennant-handle': handle, accept: 'application/json' },
      body: rpc,
    }));
    if (response.ok) await storeStartHere(cache, origin, response);
    return response;
  }

  return json({ error: 'not found' }, 404);
}

function wantsHtmlLanding(request: Request): boolean {
  const accept = (request.headers.get('accept') || '').toLowerCase();
  if (accept.includes('text/event-stream')) return false;
  if (accept.includes('text/html')) return true;
  if (accept.includes('application/json')) return false;
  return isBrowserOrBot(request);
}

function isBrowserOrBot(request: Request): boolean {
  const dest = (request.headers.get('sec-fetch-dest') || '').toLowerCase();
  const mode = (request.headers.get('sec-fetch-mode') || '').toLowerCase();
  if (dest === 'document' || mode === 'navigate') return true;
  const ua = (request.headers.get('user-agent') || '').toLowerCase();
  if (!ua) return false;
  return /mozilla|chrome|safari|firefox|edg\/|opera|bot|crawler|spider|preview|facebookexternalhit|twitterbot|linkedinbot|slackbot|discordbot|whatsapp|telegrambot|embedly|iframely|googlebot|bingbot|duckduckbot|applebot|pinterest|redditbot/.test(ua);
}

async function ogCard(request: Request, env: McpEnv, filename: string): Promise<Response> {
  const bytes = await ogBytes(request, env, filename);
  if (!bytes) return json({ error: 'not found' }, 404);
  const headers = new Headers();
  headers.set('content-type', 'image/png');
  headers.set('cache-control', 'public, max-age=86400');
  headers.set('x-content-type-options', 'nosniff');
  headers.set('content-length', String(bytes.byteLength));
  if (request.method === 'HEAD') return new Response(null, { status: 200, headers });
  return new Response(bytes, { status: 200, headers });
}

async function ogBytes(request: Request, env: McpEnv, filename: string): Promise<Uint8Array | null> {
  if (env.ASSETS) {
    const assetUrl = new URL(request.url);
    assetUrl.pathname = `/${filename}`;
    assetUrl.search = '';
    const asset = await env.ASSETS.fetch(new Request(assetUrl.toString(), { method: 'GET' }));
    if (asset.ok) return new Uint8Array(await asset.arrayBuffer());
  }
  try {
    const { readFile } = await import('node:fs/promises');
    const { dirname, join } = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const file = join(dirname(fileURLToPath(import.meta.url)), '../public', filename);
    return new Uint8Array(await readFile(file));
  } catch {
    // The public file is absent on the Workers runtime. The assets binding is the deployed copy.
    return null;
  }
}

function discovery(pathname: string, kind: string, origin: string, handle: string, monthlyQueries = 0): Response {
  const headers = new Headers();
  headers.set('cache-control', cacheControl());
  headers.set('x-content-type-options', 'nosniff');
  if (isWellKnownMcp(pathname)) {
    headers.set('content-type', 'application/json; charset=utf-8');
    return new Response(renderMcpJson(origin, handle), { headers });
  }
  if (pathname === '/llms.txt') {
    headers.set('content-type', 'text/plain; charset=utf-8');
    return new Response(renderLlmsTxt(origin, toolsForHandle(handle), handle), { headers });
  }
  if (kind === 'html') {
    headers.set('content-type', 'text/html; charset=utf-8');
    return new Response(renderShowpiece(origin, handle, monthlyQueries), { headers });
  }
  headers.set('content-type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify({ service: 'pennant-mcp', mcp: `${origin}/mcp`, llms: `${origin}/llms.txt`, vendor: 'Layline Digital' }), { headers });
}

async function postShield(request: Request, env: McpEnv, cache: EdgeCache, handle: string): Promise<Response | null> {
  const ip = clientIp(request);
  const blockKey = new Request(`https://edge.pennant.internal/429/${ip}/${handle}`);
  const cached = await cache.match(blockKey);
  if (cached) return cached;
  const minute = await bump(env, `rpm:${ip}:${minuteBucket(nowMs(env))}`);
  if (minute > POSTS_PER_MINUTE) return cached429(cache, blockKey, 'rate limit exceeded');
  return null;
}

async function monthlyShield(env: McpEnv, cache: EdgeCache, handle: string, ip: string): Promise<Response | null> {
  const plan = await planFor(env, handle);
  const count = await bump(env, `unauth:${handle}:${utcMonth(nowMs(env))}`);
  if (count > unauthMonthlyCap(plan)) {
    return cached429(cache, new Request(`https://edge.pennant.internal/429/${ip}/${handle}`), 'rate limit exceeded');
  }
  return null;
}

async function forward(env: McpEnv, handle: string, request: Request): Promise<Response> {
  const id = env.TENANT_NODE.idFromName(handle);
  const stub = env.TENANT_NODE.get(id);
  const response = await stub.fetch(request);
  const accept = request.headers.get('accept') || '';
  if (!accept.includes('text/event-stream')) return response;
  const text = await response.text();
  const headers = new Headers(response.headers);
  headers.set('content-type', 'text/event-stream');
  headers.set('cache-control', 'no-store');
  return new Response(`event: message\ndata: ${text}\n\n`, { status: response.status, headers });
}

async function rememberTenant(env: McpEnv, handle: string): Promise<void> {
  for (const key of [ACTIVE_TENANTS_KEY, 'tenants:index']) {
    const raw = await env.MCP_EDGE_QUOTA.get(key);
    const list = raw ? JSON.parse(raw) as string[] : [];
    if (!list.includes(handle)) {
      list.push(handle);
      await env.MCP_EDGE_QUOTA.put(key, JSON.stringify(list.slice(0, 5000)));
    }
  }
}

async function reapHandle(env: McpEnv, billing: BillingRecord): Promise<{ reaped: boolean; reason: string; backupKey?: string }> {
  const id = env.TENANT_NODE.idFromName(billing.handle);
  const stub = env.TENANT_NODE.get(id);
  return executeReap({
    nowMs: nowMs(env),
    billing,
    token: env.CLOUDFLARE_API_TOKEN || '',
    zoneId: env.CLOUDFLARE_ZONE_ID || '',
    fetchImpl: env.fetchImpl || fetch,
    disableSync: async () => {
      await stub.fetch(internalRequest(billing.handle, '/internal/disable-sync'));
      await env.MCP_EDGE_QUOTA.put(`sync-disabled:${billing.handle}`, '1');
    },
    exportRows: async (sinceIso) => {
      const response = await stub.fetch(internalRequest(billing.handle, `/internal/export?since=${encodeURIComponent(sinceIso)}`, 'GET'));
      return response.json() as Promise<{ id: string; title: string; body: string; updatedAt: string }[]>;
    },
    putBackup: async (key, bytes) => {
      await env.MCP_BACKUPS.put(key, bytes);
    },
    deleteAll: async () => {
      await stub.fetch(internalRequest(billing.handle, '/internal/delete-all'));
    },
  });
}

async function stripeWebhook(request: Request, env: McpEnv): Promise<Response> {
  const raw = await request.text();
  if (!verifyStripeSignature(raw, request.headers.get('stripe-signature'), env.STRIPE_WEBHOOK_SECRET || '', nowMs(env))) {
    return json({ error: 'bad signature' }, 400);
  }
  let event: { type?: string; data?: { object?: { status?: string; canceled_at?: number; metadata?: Record<string, string> } } };
  try {
    event = JSON.parse(raw) as typeof event;
  } catch {
    return json({ error: 'bad json' }, 400);
  }
  const billing = billingFromStripe(event, nowMs(env));
  if (!billing) return json({ ok: true, reaped: false, reason: 'ignored' });
  await env.MCP_EDGE_QUOTA.put(`billing:${billing.handle}`, JSON.stringify(billing));
  await rememberTenant(env, billing.handle);
  const result = await reapHandle(env, billing);
  return json({ ok: true, ...result });
}

async function processPendingDrips(env: McpEnv): Promise<number> {
  const keys = await listDripKeys(env);
  const now = nowMs(env);
  const secret = unsubscribeSecret(env);
  let sent = 0;
  for (const key of keys) {
    const raw = await env.MCP_EDGE_QUOTA.get(key);
    if (!raw) continue;
    let record: DripRecord;
    try {
      record = JSON.parse(raw) as DripRecord;
    } catch {
      continue;
    }
    if (!record || !record.email || record.unsubscribed) continue;
    const subscribedMs = Date.parse(record.subscribedAt);
    if (Number.isNaN(subscribedMs)) continue;
    const elapsed = now - subscribedMs;
    const unsubLink = unsubscribeUrl('https://mcp.laylinedigital.com', record.email, secret);
    if (!record.day3SentAt && elapsed >= DAY3_MS) {
      const ok = await sendResendEmail(env, record.email, DAY3_EMAIL_SUBJECT, day3EmailText(unsubLink), 'drip-day3', unsubLink);
      if (ok) {
        record.day3SentAt = new Date(now).toISOString();
        await env.MCP_EDGE_QUOTA.put(key, JSON.stringify(record));
        sent += 1;
      }
    } else if (!record.day8SentAt && elapsed >= DAY8_MS) {
      const ok = await sendResendEmail(env, record.email, DAY8_EMAIL_SUBJECT, day8EmailText(unsubLink), 'drip-day8', unsubLink);
      if (ok) {
        record.day8SentAt = new Date(now).toISOString();
        await env.MCP_EDGE_QUOTA.put(key, JSON.stringify(record));
        sent += 1;
      }
    }
  }
  return sent;
}

export async function handleScheduled(env: McpEnv): Promise<{ ran: number; dripsSent: number }> {
  const activeRaw = await env.MCP_EDGE_QUOTA.get(ACTIVE_TENANTS_KEY);
  const indexRaw = await env.MCP_EDGE_QUOTA.get('tenants:index');
  const activeList = activeRaw ? JSON.parse(activeRaw) as string[] : [];
  const indexList = indexRaw ? JSON.parse(indexRaw) as string[] : [];
  const handles = Array.from(new Set([...activeList, ...indexList]));
  let ran = 0;
  for (const handle of handles.slice(0, 20)) {
    const billingRaw = await env.MCP_EDGE_QUOTA.get(`billing:${handle}`);
    if (billingRaw) {
      const billing = JSON.parse(billingRaw) as BillingRecord;
      await reapHandle(env, billing);
    }
    if (await env.MCP_EDGE_QUOTA.get(`sync-disabled:${handle}`) === '1') continue;
    const sourcesRaw = await env.MCP_EDGE_QUOTA.get(`sources:${handle}`);
    if (!sourcesRaw) continue;
    const id = env.TENANT_NODE.idFromName(handle);
    const synced = await env.TENANT_NODE.get(id).fetch(new Request('https://tenant.internal/internal/sync', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pennant-handle': handle },
      body: sourcesRaw,
    }));
    if (synced.ok) {
      const payload = await synced.json() as { sources?: unknown };
      if (Array.isArray(payload.sources)) {
        await env.MCP_EDGE_QUOTA.put(`sources:${handle}`, JSON.stringify(payload.sources));
      }
    }
    ran += 1;
  }
  const dripsSent = await processPendingDrips(env);
  return { ran, dripsSent };
}

const worker = {
  fetch(request: Request, env: McpEnv): Promise<Response> {
    return handleFetch(request, env);
  },
  scheduled(_event: { cron: string; scheduledTime: number }, env: McpEnv): Promise<{ ran: number; dripsSent: number }> {
    return handleScheduled(env);
  },
};

export default worker;

export const CACHE_MAX_AGE = CACHE_SECONDS;
