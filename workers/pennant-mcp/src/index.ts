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
  POSTS_PER_MINUTE,
  cacheControl,
  minuteBucket,
  unauthMonthlyCap,
  utcMonth,
  type McpPlan,
} from './guardrails.ts';
import { verifySupporterToken } from './ed25519.ts';
import { renderLlmsTxt, renderMcpJson, renderShowpiece } from './html-showpiece.ts';
import { toolsForHandle } from './tenant-zero-tools.ts';
import { billingFromStripe, executeReap, verifyStripeSignature, type BillingRecord } from './reaper.ts';

export { TenantNodeDO } from './durable-object.ts';

export interface EdgeKv {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  delete?(key: string): Promise<void>;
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

export interface McpEnv {
  TENANT_NODE: DurableNamespace;
  MCP_BACKUPS: R2BucketLike;
  MCP_EDGE_QUOTA: EdgeKv;
  EDGE_CACHE?: EdgeCache;
  INGEST_BEARER?: string;
  SUPPORTER_PUBKEY?: string;
  MACAROON_SECRET?: string;
  TURNSTILE_SECRET?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  CLOUDFLARE_API_TOKEN?: string;
  CLOUDFLARE_ZONE_ID?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

const RESERVED = new Set(['www', 'app', 'social', 'mail', 'api']);

export function resolveHandle(host: string, custom: string | null): string | null {
  const name = host.split(':')[0].trim().toLowerCase();
  if (name === 'mcp.alanwoodyard.com') return 'alanwoodyard';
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
  return new Request(`https://tenant.internal${parsed.pathname}${parsed.search}`, init);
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

async function authed(request: Request, env: McpEnv, handle: string): Promise<boolean> {
  const header = request.headers.get('authorization');
  if (timingToken(bearer(header), env.INGEST_BEARER)) return true;
  const token = bearer(header);
  if (!token || !env.SUPPORTER_PUBKEY || !token.startsWith('v1.')) return false;
  return verifySupporterToken({ token, publicKey: env.SUPPORTER_PUBKEY, handle, nowMs: nowMs(env) });
}

export async function handleFetch(request: Request, env: McpEnv): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === '/webhooks/stripe' && request.method === 'POST') {
    return stripeWebhook(request, env);
  }
  const host = requestHost(request);
  const custom = host ? await env.MCP_EDGE_QUOTA.get(`custom-host:${host.split(':')[0]}`) : null;
  const handle = resolveHandle(host, custom);
  if (!handle) return json({ error: 'unknown host' }, 404);
  if (url.pathname.startsWith('/internal/')) return json({ error: 'not found' }, 404);

  const cache = pickCache(env);
  const origin = `https://${host.split(':')[0]}`;
  if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/.well-known/mcp.json' || url.pathname === '/llms.txt')) {
    const accept = request.headers.get('accept') || '';
    const kind = url.pathname === '/' && accept.includes('text/html') ? 'html' : 'json';
    const cacheKey = new Request(`${origin}${url.pathname}?view=${kind}`);
    const hit = await cache.match(cacheKey);
    if (hit) return hit;
    const response = discovery(url.pathname, kind, origin, handle);
    await cache.put(cacheKey, response.clone());
    return response;
  }

  if (request.method === 'POST' && (url.pathname === '/' || url.pathname === '/mcp' || url.pathname === '/api/ingest')) {
    const blocked = await postShield(request, env, cache, handle);
    if (blocked) return blocked;
    if (url.pathname === '/api/ingest') {
      const raw = await request.text();
      let push: { plan?: string } = {};
      try { push = JSON.parse(raw) as { plan?: string }; } catch { return json({ error: 'bad json' }, 400); }
      if (!timingToken(bearer(request.headers.get('authorization')), env.INGEST_BEARER)) {
        return json({ error: 'bearer required' }, 401);
      }
      if (push.plan === 'mcp-solo' || push.plan === 'mcp-network') {
        await env.MCP_EDGE_QUOTA.put(`plan:${handle}`, push.plan);
      }
      await rememberTenant(env, handle);
      const response = await forward(env, handle, tenantRequest(request, handle, raw));
      if (response.ok && cache.delete) {
        await cache.delete(new Request(`${origin}/__cache/start_here`));
      }
      return response;
    }
    const raw = await request.text();
    let payload: unknown = null;
    try { payload = JSON.parse(raw); } catch { payload = null; }
    if (isStartHere(payload)) {
      const hit = await cache.match(new Request(`${origin}/__cache/start_here`));
      if (hit) return hit;
    }
    if (!(await authed(request, env, handle))) {
      const limited = await monthlyShield(env, cache, handle, clientIp(request));
      if (limited) return limited;
    }
    const response = await forward(env, handle, tenantRequest(request, handle, raw));
    if (isStartHere(payload) && response.ok) {
      await cache.put(new Request(`${origin}/__cache/start_here`), response.clone());
    }
    return response;
  }

  if (request.method === 'GET' && url.pathname === '/start_here') {
    const cacheKey = new Request(`${origin}/__cache/start_here`);
    const hit = await cache.match(cacheKey);
    if (hit) return hit;
    const rpc = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'start_here', arguments: {} } });
    const response = await forward(env, handle, new Request(request.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pennant-handle': handle, accept: 'application/json' },
      body: rpc,
    }));
    if (response.ok) await cache.put(cacheKey, response.clone());
    return response;
  }

  return json({ error: 'not found' }, 404);
}

function discovery(pathname: string, kind: string, origin: string, handle: string): Response {
  const headers = new Headers();
  headers.set('cache-control', cacheControl());
  headers.set('x-content-type-options', 'nosniff');
  if (pathname === '/.well-known/mcp.json') {
    headers.set('content-type', 'application/json; charset=utf-8');
    return new Response(renderMcpJson(origin), { headers });
  }
  if (pathname === '/llms.txt') {
    headers.set('content-type', 'text/plain; charset=utf-8');
    return new Response(renderLlmsTxt(origin, toolsForHandle(handle)), { headers });
  }
  if (kind === 'html') {
    headers.set('content-type', 'text/html; charset=utf-8');
    return new Response(renderShowpiece(origin), { headers });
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
  const raw = await env.MCP_EDGE_QUOTA.get('tenants:index');
  const list = raw ? JSON.parse(raw) as string[] : [];
  if (!list.includes(handle)) {
    list.push(handle);
    await env.MCP_EDGE_QUOTA.put('tenants:index', JSON.stringify(list.slice(0, 5000)));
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

export async function handleScheduled(env: McpEnv): Promise<{ ran: number }> {
  const raw = await env.MCP_EDGE_QUOTA.get('tenants:index');
  const handles = raw ? JSON.parse(raw) as string[] : [];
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
    await env.TENANT_NODE.get(id).fetch(new Request('https://tenant.internal/internal/sync', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pennant-handle': handle },
      body: sourcesRaw,
    }));
    ran += 1;
  }
  return { ran };
}

const worker = {
  fetch(request: Request, env: McpEnv): Promise<Response> {
    return handleFetch(request, env);
  },
  scheduled(_event: { cron: string; scheduledTime: number }, env: McpEnv): Promise<{ ran: number }> {
    return handleScheduled(env);
  },
};

export default worker;

export const CACHE_MAX_AGE = CACHE_SECONDS;
