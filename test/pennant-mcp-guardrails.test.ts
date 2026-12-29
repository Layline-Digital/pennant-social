/**
 * Profit-protection checks for the Pennant MCP worker.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { canonicalEntitlement, signEntitlement } from '../packages/core/src/licensing/entitlements.ts';
import {
  CACHE_SECONDS,
  IMPORT_MAX_BYTES,
  IMPORT_TIMEOUT_MS,
  LIMIT_MAX,
  NETWORK_BYTES,
  POSTS_PER_MINUTE,
  SOLO_BYTES,
  SOLO_CHUNKS,
  SOLO_UNAUTH_CALLS_PER_MONTH,
  SOLO_WRITES_PER_DAY,
  assertLimitedSql,
  minuteBucket,
  sha256Hex,
  utcMonth,
} from '../workers/pennant-mcp/src/guardrails.ts';
import { TenantNodeDO, createSqlStorage } from '../workers/pennant-mcp/src/durable-object.ts';
import {
  fetchPublic,
  fetchYoutubeCaptions,
  parseEvernote,
  parseFeed,
  parseImportBody,
  parseJsonFeed,
  parseLinkedInArchive,
  parseMastodon,
  parseNostr,
  parsePodcast,
  parseTranscriptCues,
  parseTwitterArchive,
  parseWordpressPosts,
  runImport,
} from '../workers/pennant-mcp/src/importers.ts';
import {
  encodeSupporterToken,
  issueL402,
  rawEd25519PublicKey,
  signSupporter,
  verifyEd25519,
  verifyEd25519WebCrypto,
  type SupporterClaims,
} from '../workers/pennant-mcp/src/ed25519.ts';
import { handleFetch, type EdgeCache, type EdgeKv, type McpEnv } from '../workers/pennant-mcp/src/index.ts';
import { buildSqliteBackup } from '../workers/pennant-mcp/src/reaper.ts';

const NOW = Date.parse('2026-12-13T15:00:00.000Z');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

class MemoryKv implements EdgeKv {
  readonly rows = new Map<string, string>();
  async get(key: string): Promise<string | null> {
    return this.rows.has(key) ? this.rows.get(key) || null : null;
  }
  async put(key: string, value: string): Promise<void> {
    this.rows.set(key, value);
  }
}

class MemoryCache implements EdgeCache {
  readonly rows = new Map<string, { status: number; headers: [string, string][]; body: string }>();
  async match(request: Request): Promise<Response | undefined> {
    const hit = this.rows.get(request.url);
    if (!hit) return undefined;
    return new Response(hit.body, { status: hit.status, headers: hit.headers });
  }
  async put(request: Request, response: Response): Promise<void> {
    const body = await response.clone().text();
    this.rows.set(request.url, { status: response.status, headers: [...response.headers.entries()], body });
  }
}

interface Slot {
  node: TenantNodeDO;
  state: { deleted: boolean };
  db: DatabaseSync;
}

function harness(extra: Partial<McpEnv> = {}): { env: McpEnv; wakes: { n: number }; kv: MemoryKv; cache: MemoryCache; r2: Map<string, Uint8Array>; slots: Map<string, Slot>; calls: { url: string; method: string }[] } {
  const kv = new MemoryKv();
  const cache = new MemoryCache();
  const r2 = new Map<string, Uint8Array>();
  const wakes = { n: 0 };
  const slots = new Map<string, Slot>();
  const calls: { url: string; method: string }[] = [];
  const env = {
    MCP_EDGE_QUOTA: kv,
    EDGE_CACHE: cache,
    MCP_BACKUPS: {
      async put(key: string, value: Uint8Array | ArrayBuffer | string) {
        const bytes = typeof value === 'string' ? Buffer.from(value) : Buffer.from(value instanceof ArrayBuffer ? new Uint8Array(value) : value);
        r2.set(key, bytes);
      },
    },
    INGEST_BEARER: 'ingest-test-token',
    MACAROON_SECRET: 'macaroon-test-secret',
    STRIPE_WEBHOOK_SECRET: 'stripe-test-secret',
    CLOUDFLARE_API_TOKEN: 'cf-test-token',
    CLOUDFLARE_ZONE_ID: 'zone-test',
    now: () => NOW,
    fetchImpl: async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), method: init?.method || 'GET' });
      return new Response('{}', { status: 200 });
    },
    ...extra,
  } as McpEnv;
  env.TENANT_NODE = {
    idFromName(name: string) {
      return { name, toString: () => name };
    },
    get(id) {
      return {
        fetch: async (request: Request) => {
          wakes.n += 1;
          const key = id.toString();
          let slot = slots.get(key);
          if (!slot) {
            const db = new DatabaseSync(':memory:');
            const state = { deleted: false };
            const node = new TenantNodeDO({
              blockConcurrencyWhile: async (fn) => fn(),
              storage: {
                sql: createSqlStorage(db),
                deleteAll: async () => {
                  state.deleted = true;
                },
              },
            }, env);
            slot = { node, state, db };
            slots.set(key, slot);
          }
          return slot.node.fetch(request);
        },
      };
    },
  };
  return { env, wakes, kv, cache, r2, slots, calls };
}

async function send(env: McpEnv, url: string, init: RequestInit = {}): Promise<{ status: number; text: string; headers: Headers; json: Record<string, unknown> | null }> {
  const response = await handleFetch(new Request(url, init), env);
  const text = await response.text();
  let json: Record<string, unknown> | null = null;
  if (text && (response.headers.get('content-type') || '').includes('json')) {
    json = JSON.parse(text) as Record<string, unknown>;
  }
  return { status: response.status, text, headers: response.headers, json };
}

function stripeHeader(payload: string, secret: string): string {
  const stamp = String(Math.floor(NOW / 1000));
  const v1 = crypto.createHmac('sha256', secret).update(`${stamp}.${payload}`).digest('hex');
  return `t=${stamp},v1=${v1}`;
}

async function main(): Promise<void> {
  console.log('[*] Testing Pennant MCP guardrails...');
  assert.strictEqual(LIMIT_MAX, 20);
  assert.strictEqual(CACHE_SECONDS >= 60 && CACHE_SECONDS <= 300, true);
  assert.strictEqual(SOLO_WRITES_PER_DAY, 5000);
  assert.strictEqual(SOLO_UNAUTH_CALLS_PER_MONTH, 50000);
  assert.strictEqual(POSTS_PER_MINUTE, 60);
  assert.throws(() => assertLimitedSql('SELECT id FROM notes'), /LIMIT 20/);
  assert.throws(() => assertLimitedSql('SELECT id FROM notes LIMIT 21'), /LIMIT exceeds 20/);
  assert.doesNotThrow(() => assertLimitedSql('SELECT id FROM notes LIMIT 20'));
  assert.doesNotThrow(() => assertLimitedSql('INSERT INTO notes (id) VALUES (?)'));

  const directDb = new DatabaseSync(':memory:');
  const direct = new TenantNodeDO({
    blockConcurrencyWhile: async (fn) => fn(),
    storage: { sql: createSqlStorage(directDb), deleteAll: async () => undefined },
  }, { now: () => NOW });
  await direct.fetch(new Request('https://tenant.internal/internal/usage', { headers: { 'x-pennant-handle': 'ada' } }));
  directDb.prepare('INSERT INTO rate_counters (bucket, count, window_start) VALUES (?, ?, ?)').run('quota:bytes', SOLO_BYTES, '2026-12-13');
  assert.throws(() => direct.writeNote({
    id: 'over-bytes',
    title: 'Over',
    body: 'too big',
    tags: '',
    visibility: 'public',
    source: 'test',
    updatedAt: '2026-12-13T00:00:00.000Z',
  }), /quota exceeded for mcp-solo: 250 MB or 25000 chunks/);
  directDb.prepare('DELETE FROM rate_counters WHERE bucket = ?').run('quota:bytes');
  directDb.prepare('INSERT INTO rate_counters (bucket, count, window_start) VALUES (?, ?, ?)').run('quota:chunks', SOLO_CHUNKS, '2026-12-13');
  assert.throws(() => direct.writeNote({
    id: 'over-chunks',
    title: 'Chunks',
    body: 'too many',
    tags: '',
    visibility: 'public',
    source: 'test',
    updatedAt: '2026-12-13T00:00:00.000Z',
  }), /25000 chunks/);
  direct.setPlan('mcp-network');
  directDb.prepare('DELETE FROM rate_counters WHERE bucket = ?').run('quota:chunks');
  directDb.prepare('INSERT INTO rate_counters (bucket, count, window_start) VALUES (?, ?, ?)').run('quota:bytes', SOLO_BYTES, '2026-12-13');
  const networkOk = direct.writeNote({
    id: 'network-ok',
    title: 'Network',
    body: 'fits the larger plan',
    tags: 'plan',
    visibility: 'public',
    source: 'test',
    updatedAt: '2026-12-13T00:00:00.000Z',
  });
  assert.strictEqual(networkOk.skipped, false);
  directDb.prepare('DELETE FROM rate_counters WHERE bucket = ?').run('quota:bytes');
  directDb.prepare('INSERT INTO rate_counters (bucket, count, window_start) VALUES (?, ?, ?)').run('quota:bytes', NETWORK_BYTES, '2026-12-13');
  assert.throws(() => direct.writeNote({
    id: 'network-over',
    title: 'Network over',
    body: 'past 1 GB',
    tags: '',
    visibility: 'public',
    source: 'test',
    updatedAt: '2026-12-13T00:00:00.000Z',
  }), /quota exceeded for mcp-network: 1 GB or 100000 chunks/);

  const soloDb = new DatabaseSync(':memory:');
  const solo = new TenantNodeDO({
    blockConcurrencyWhile: async (fn) => fn(),
    storage: { sql: createSqlStorage(soloDb), deleteAll: async () => undefined },
  }, { now: () => NOW });
  await solo.fetch(new Request('https://tenant.internal/internal/usage', { headers: { 'x-pennant-handle': 'ada' } }));
  const first = solo.writeNote({ id: 'same', title: 'Same', body: 'body', tags: 't', visibility: 'public', source: 'test', updatedAt: '2026-12-13T00:00:00.000Z' });
  const second = solo.writeNote({ id: 'same', title: 'Same', body: 'body', tags: 't', visibility: 'public', source: 'test', updatedAt: '2026-12-13T00:00:00.000Z' });
  assert.strictEqual(first.skipped, false);
  assert.strictEqual(second.skipped, true);
  const usage = await solo.fetch(new Request('https://tenant.internal/internal/usage', { headers: { 'x-pennant-handle': 'ada' } }));
  const usageBody = await usage.json() as { writesToday: number };
  assert.strictEqual(usageBody.writesToday, 1);
  soloDb.prepare('DELETE FROM rate_counters WHERE bucket = ?').run(`writes:2026-12-13`);
  soloDb.prepare('INSERT INTO rate_counters (bucket, count, window_start) VALUES (?, ?, ?)').run('writes:2026-12-13', SOLO_WRITES_PER_DAY, '2026-12-13');
  assert.throws(() => solo.writeNote({
    id: 'write-cap',
    title: 'Cap',
    body: 'another row',
    tags: '',
    visibility: 'public',
    source: 'test',
    updatedAt: '2026-12-13T00:00:00.000Z',
  }), /5000 row writes per day/);
  const skippedAtCap = solo.writeNote({ id: 'same', title: 'Same', body: 'body', tags: 't', visibility: 'public', source: 'test', updatedAt: '2026-12-13T00:00:00.000Z' });
  assert.strictEqual(skippedAtCap.skipped, true);

  const found = solo.search('body');
  assert.ok(found.length <= 20);
  assert.strictEqual(found.some((card) => 'body' in card), false);

  const edge = harness();
  const discovery = await send(edge.env, 'https://mcp.alanwoodyard.com/.well-known/mcp.json', { headers: { host: 'mcp.alanwoodyard.com' } });
  assert.strictEqual(discovery.status, 200);
  assert.ok(discovery.headers.get('content-type')?.includes('application/json'));
  assert.ok(discovery.headers.get('cache-control')?.includes(`max-age=${CACHE_SECONDS}`));
  assert.ok(discovery.text.includes('registry.modelcontextprotocol.io'));
  assert.ok(discovery.text.includes('"version": "0.3.1"'));
  const nestedDiscovery = await send(edge.env, 'https://mcp.alanwoodyard.com/mcp/.well-known/mcp.json', { headers: { host: 'mcp.alanwoodyard.com' } });
  assert.strictEqual(nestedDiscovery.status, 200);
  assert.ok(nestedDiscovery.headers.get('content-type')?.includes('application/json'));
  assert.strictEqual(nestedDiscovery.text.includes('<html'), false);
  const again = await send(edge.env, 'https://mcp.alanwoodyard.com/.well-known/mcp.json', { headers: { host: 'mcp.alanwoodyard.com' } });
  assert.strictEqual(again.text, discovery.text);
  assert.strictEqual(edge.wakes.n, 0);
  const html = await send(edge.env, 'https://mcp.alanwoodyard.com/', { headers: { host: 'mcp.alanwoodyard.com', accept: 'text/html' } });
  assert.ok(html.text.includes('Alan Woodyard: Live Engineering MCP Node'));
  assert.ok(html.text.includes('https://mcp.alanwoodyard.com'));
  assert.ok(html.text.includes('mcpServers'));
  assert.ok(html.text.includes('Claude and Cursor'));
  assert.strictEqual(edge.wakes.n, 0);
  const llms = await send(edge.env, 'https://mcp.alanwoodyard.com/llms.txt', { headers: { host: 'mcp.alanwoodyard.com' } });
  assert.ok(llms.text.includes('askmyclanker/0.1'));
  assert.ok(llms.text.includes('registry.modelcontextprotocol.io'));
  const slashInit = await send(edge.env, 'https://mcp.alanwoodyard.com/mcp/', {
    method: 'POST',
    headers: {
      host: 'mcp.alanwoodyard.com',
      'content-type': 'application/json',
      accept: 'application/json',
      'cf-connecting-ip': '203.0.113.44',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  });
  assert.strictEqual(slashInit.status, 200, slashInit.text);
  assert.ok(slashInit.text.includes('"version":"0.3.1"'), slashInit.text);

  const throwing = harness();
  throwing.env.TENANT_NODE = {
    idFromName(name: string) { return { toString: () => name }; },
    get() { throw new Error('woke'); },
  };
  const ip = '203.0.113.10';
  await throwing.kv.put(`rpm:${ip}:${minuteBucket(NOW)}`, String(POSTS_PER_MINUTE));
  const limited = await send(throwing.env, 'https://ada.pennant.laylinedigital.com/mcp', {
    method: 'POST',
    headers: { host: 'ada.pennant.laylinedigital.com', 'cf-connecting-ip': ip, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  assert.strictEqual(limited.status, 429);
  assert.ok(limited.text.includes('rate limit exceeded'));
  const limitedAgain = await send(throwing.env, 'https://ada.pennant.laylinedigital.com/mcp', {
    method: 'POST',
    headers: { host: 'ada.pennant.laylinedigital.com', 'cf-connecting-ip': ip, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
  });
  assert.strictEqual(limitedAgain.status, 429);
  assert.strictEqual(limitedAgain.text, limited.text);

  const monthly = harness();
  monthly.env.TENANT_NODE = {
    idFromName(name: string) { return { toString: () => name }; },
    get() { throw new Error('woke'); },
  };
  await monthly.kv.put(`unauth:ada:${utcMonth(NOW)}`, String(SOLO_UNAUTH_CALLS_PER_MONTH));
  const monthHit = await send(monthly.env, 'https://ada.pennant.laylinedigital.com/mcp', {
    method: 'POST',
    headers: { host: 'ada.pennant.laylinedigital.com', 'cf-connecting-ip': '203.0.113.20', 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search', arguments: { query: 'notes' } } }),
  });
  assert.strictEqual(monthHit.status, 429);

  const live = harness();
  const ingested = await send(live.env, 'https://mcp.alanwoodyard.com/api/ingest', {
    method: 'POST',
    headers: { host: 'mcp.alanwoodyard.com', authorization: 'Bearer ingest-test-token', 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.30' },
    body: JSON.stringify({
      source: 'pennant-hoist',
      notes: [
        { id: 'public-note', title: 'Public hello', body: 'hello public # Heading\n\nVisible', visibility: 'public', summary: 'hello public' },
        { id: 'architect-vault', title: 'Architect Vault', body: '# Architect Vault\n\n## Map\n\nVAULT-PAID-BODY', visibility: 'supporter', summary: 'A supporter teaser' },
      ],
    }),
  });
  assert.strictEqual(ingested.status, 200, ingested.text);
  const denied = await send(live.env, 'https://mcp.alanwoodyard.com/api/ingest', {
    method: 'POST',
    headers: { host: 'mcp.alanwoodyard.com', 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.31' },
    body: JSON.stringify({ source: 'pennant-hoist', notes: [] }),
  });
  assert.strictEqual(denied.status, 401);
  assert.strictEqual(live.wakes.n >= 1, true);
  const wakesAfterDenied = live.wakes.n;

  const locked = await send(live.env, 'https://mcp.alanwoodyard.com/mcp', {
    method: 'POST',
    headers: { host: 'mcp.alanwoodyard.com', 'content-type': 'application/json', accept: 'application/json', 'cf-connecting-ip': '203.0.113.32' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'read_note', arguments: { id: 'architect-vault' } } }),
  });
  assert.strictEqual(locked.status, 200);
  assert.ok(locked.text.includes('A supporter teaser'));
  assert.ok(locked.text.includes('https://pennant.laylinedigital.com/support/alanwoodyard'));
  assert.strictEqual(locked.text.includes('VAULT-PAID-BODY'), false);
  assert.ok((locked.headers.get('www-authenticate') || '').startsWith('L402 '));
  assert.strictEqual(live.wakes.n > wakesAfterDenied, true);

  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const rawHex = rawEd25519PublicKey(publicPem).toString('hex');
  const studioClaims = {
    key: 'pennant-studio-2026',
    email: 'owner@example.com',
    tier: 'pennant-studio' as const,
    seats: 1,
    expiresAt: '2027-01-01T00:00:00.000Z',
    deployment: 'any' as const,
  };
  const studioSig = signEntitlement(studioClaims, privatePem);
  assert.strictEqual(verifyEd25519(canonicalEntitlement(studioClaims), studioSig, rawHex), true);
  assert.strictEqual(await verifyEd25519WebCrypto(canonicalEntitlement(studioClaims), studioSig, publicPem), true);
  const supporter: SupporterClaims = {
    key: 'supporter-1',
    email: 'reader@example.com',
    handle: 'alanwoodyard',
    expiresAt: '2027-01-01T00:00:00.000Z',
    noteId: '*',
  };
  const supporterToken = encodeSupporterToken(supporter, signSupporter(supporter, privatePem));
  live.env.SUPPORTER_PUBKEY = rawHex;
  const opened = await send(live.env, 'https://mcp.alanwoodyard.com/mcp', {
    method: 'POST',
    headers: {
      host: 'mcp.alanwoodyard.com',
      'content-type': 'application/json',
      authorization: `Bearer ${supporterToken}`,
      'cf-connecting-ip': '203.0.113.33',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'read_note', arguments: { id: 'architect-vault' } } }),
  });
  assert.ok(opened.text.includes('VAULT-PAID-BODY'), opened.text);

  const l402 = issueL402({ secret: 'macaroon-test-secret', handle: 'alanwoodyard', noteId: 'architect-vault', amountCents: 100, purpose: 'read' });
  const paidRead = await send(live.env, 'https://mcp.alanwoodyard.com/mcp', {
    method: 'POST',
    headers: {
      host: 'mcp.alanwoodyard.com',
      'content-type': 'application/json',
      authorization: `L402 ${l402.macaroon}:${l402.preimage}`,
      'cf-connecting-ip': '203.0.113.34',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'read_note', arguments: { id: 'architect-vault' } } }),
  });
  assert.ok(paidRead.text.includes('VAULT-PAID-BODY'), paidRead.text);

  const paired = await send(live.env, 'https://ada.pennant.laylinedigital.com/mcp', {
    method: 'POST',
    headers: { host: 'ada.pennant.laylinedigital.com', 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.40' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'pair', arguments: {} } }),
  });
  const pairedJson = JSON.parse(paired.text) as { result: { structuredContent: { code: string } } };
  const code = pairedJson.result.structuredContent.code;
  const missing = await send(live.env, 'https://ada.pennant.laylinedigital.com/mcp', {
    method: 'POST',
    headers: { host: 'ada.pennant.laylinedigital.com', 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.41' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'leave_note', arguments: { body: 'hello', author: 'Ada' } } }),
  });
  assert.ok(missing.text.includes('pairing code or Turnstile token required'));
  const emails: string[] = [];
  for (let i = 0; i < 3; i += 1) {
    const left = await send(live.env, 'https://ada.pennant.laylinedigital.com/mcp', {
      method: 'POST',
      headers: { host: 'ada.pennant.laylinedigital.com', 'content-type': 'application/json', 'cf-connecting-ip': `203.0.113.${50 + i}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3 + i, method: 'tools/call', params: { name: 'leave_note', arguments: { body: `note ${i}`, author: 'Ada', pairingCode: code } } }),
    });
    const parsed = JSON.parse(left.text) as { result: { structuredContent: { email: string } } };
    emails.push(parsed.result.structuredContent.email);
  }
  assert.deepStrictEqual(emails, ['instant', 'digest', 'none']);
  const fourth = await send(live.env, 'https://ada.pennant.laylinedigital.com/mcp', {
    method: 'POST',
    headers: { host: 'ada.pennant.laylinedigital.com', 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.60' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'leave_note', arguments: { body: 'fourth', author: 'Ada', pairingCode: code } } }),
  });
  assert.ok(fourth.text.includes('3 per day'));
  const inboxPay = issueL402({ secret: 'macaroon-test-secret', handle: 'ada', noteId: 'inbox', amountCents: 500, purpose: 'inbox' });
  const priority = await send(live.env, 'https://ada.pennant.laylinedigital.com/mcp', {
    method: 'POST',
    headers: { host: 'ada.pennant.laylinedigital.com', 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.61' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'leave_note', arguments: { body: 'paid note', author: 'Ada', l402: `${inboxPay.macaroon}:${inboxPay.preimage}` } } }),
  });
  assert.ok(priority.text.includes('"email":"immediate"'), priority.text);
  assert.ok(priority.text.includes('"paid":true'), priority.text);

  const gracePayload = JSON.stringify({
    type: 'customer.subscription.deleted',
    data: { object: { status: 'canceled', canceled_at: Math.floor(NOW / 1000), metadata: { handle: 'ada', hostname_id: 'host_grace' } } },
  });
  const grace = await send(live.env, 'https://mcp.alanwoodyard.com/webhooks/stripe', {
    method: 'POST',
    headers: { 'stripe-signature': stripeHeader(gracePayload, 'stripe-test-secret'), 'content-type': 'application/json' },
    body: gracePayload,
  });
  assert.strictEqual(grace.status, 200);
  assert.ok(grace.text.includes('grace window'));
  assert.strictEqual(live.calls.length, 0);
  assert.strictEqual(live.slots.get('ada')?.state.deleted, false);

  const oldPayload = JSON.stringify({
    type: 'customer.subscription.updated',
    data: { object: { status: 'unpaid', canceled_at: Math.floor((NOW - 8 * 24 * 60 * 60 * 1000) / 1000), metadata: { handle: 'ada', hostname_id: 'host_123' } } },
  });
  await send(live.env, 'https://ada.pennant.laylinedigital.com/api/ingest', {
    method: 'POST',
    headers: { host: 'ada.pennant.laylinedigital.com', authorization: 'Bearer ingest-test-token', 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.70' },
    body: JSON.stringify({
      source: 'pennant-hoist',
      notes: [
        { id: 'recent', title: 'Recent', body: 'keep me', updatedAt: '2026-12-12T00:00:00.000Z' },
        { id: 'stale', title: 'Stale', body: 'drop me', updatedAt: '2026-10-01T00:00:00.000Z' },
      ],
    }),
  });
  const reaped = await send(live.env, 'https://mcp.alanwoodyard.com/webhooks/stripe', {
    method: 'POST',
    headers: { 'stripe-signature': stripeHeader(oldPayload, 'stripe-test-secret'), 'content-type': 'application/json' },
    body: oldPayload,
  });
  assert.ok(reaped.text.includes('"reaped":true'), reaped.text);
  assert.ok(live.calls.some((call) => call.method === 'DELETE' && call.url.includes('/custom_hostnames/host_123')));
  const backup = [...live.r2.entries()].find(([key]) => key.endsWith('.sqlite'));
  assert.ok(backup, 'sqlite backup missing');
  assert.ok(Buffer.from(backup[1]).subarray(0, 16).toString('utf8').startsWith('SQLite format 3'));
  const file = path.join(os.tmpdir(), `pennant-reap-${Date.now()}.sqlite`);
  fs.writeFileSync(file, backup[1]);
  const openedDb = new DatabaseSync(file);
  const kept = openedDb.prepare('SELECT id, body FROM notes').all() as { id: string; body: string }[];
  openedDb.close();
  fs.unlinkSync(file);
  assert.deepStrictEqual(kept.map((row) => row.id), ['recent']);
  assert.strictEqual(live.slots.get('ada')?.state.deleted, true);

  const bytes = buildSqliteBackup([
    { id: 'a', title: 'Alpha', body: 'Z'.repeat(5000), updatedAt: '2026-12-01T00:00:00.000Z' },
    ...Array.from({ length: 8 }, (_, index) => ({ id: `n${index}`, title: `Title ${index}`, body: 'B'.repeat(800), updatedAt: '2026-12-02T00:00:00.000Z' })),
  ]);
  const overflowFile = path.join(os.tmpdir(), `pennant-overflow-${Date.now()}.sqlite`);
  fs.writeFileSync(overflowFile, bytes);
  const overflowDb = new DatabaseSync(overflowFile);
  const count = overflowDb.prepare('SELECT COUNT(*) AS n FROM notes').get() as { n: number };
  const longBody = overflowDb.prepare('SELECT length(body) AS n FROM notes WHERE id = ?').get('a') as { n: number };
  overflowDb.close();
  fs.unlinkSync(overflowFile);
  assert.strictEqual(count.n, 9);
  assert.strictEqual(longBody.n, 5000);

  assert.strictEqual(IMPORT_TIMEOUT_MS, 5000);
  assert.strictEqual(IMPORT_MAX_BYTES, 5 * 1024 * 1024);
  assert.strictEqual(sha256Hex('same-body'), sha256Hex('same-body'));
  assert.notStrictEqual(sha256Hex('same-body'), sha256Hex('other-body'));
  const rssBody = '<rss><channel><link>https://example.substack.com/feed</link><item><title>Letter</title><description>Letter body</description></item></channel></rss>';
  assert.strictEqual(parseFeed(rssBody, 'rss')[0].source, 'substack');
  assert.strictEqual(parseFeed('<rss><channel><generator>Ghost 5</generator><item><title>G</title><description>Ghost body</description></item></channel></rss>', 'ghost')[0].source, 'ghost');
  assert.strictEqual(parseFeed('<rss><channel><link>https://medium.com/feed/@ada</link><item><title>M</title><description>Medium body</description></item></channel></rss>', 'medium')[0].source, 'medium');
  assert.ok(parseWordpressPosts(JSON.stringify([{ id: 1, title: { rendered: 'WP' }, content: { rendered: '<p>WP body</p>' } }]))[0].body.includes('WP body'));
  assert.strictEqual(parseJsonFeed(JSON.stringify({ version: 'https://jsonfeed.org/version/1', items: [{ id: '1', title: 'J', content_text: 'JSON body' }] }), 'jsonfeed')[0].source, 'jsonfeed');
  assert.strictEqual(parseFeed('<feed><entry><title>Atom</title><content>Atom body</content></entry></feed>', 'atom')[0].title, 'Atom');
  const podcast = parsePodcast('<rss><channel><item><title>Ep</title><description>Notes</description><enclosure url="https://cdn.example/a.mp3" type="audio/mpeg"/><podcast:transcript url="https://cdn.example/a.vtt" type="text/vtt"/></item></channel></rss>');
  assert.strictEqual(podcast.skippedEnclosures[0], 'https://cdn.example/a.mp3');
  assert.strictEqual(parseTranscriptCues('1\n00:00:01,000 --> 00:00:02,000\nCue\n')[0].end, '00:00:02.000');
  assert.strictEqual(parseMastodon(JSON.stringify([{ id: '1', content: '<p>Toot</p>' }]))[0].source, 'mastodon');
  assert.strictEqual(parseNostr(JSON.stringify([{ kind: 1, content: 'note', created_at: 1, pubkey: 'abc', tags: [] }, { kind: 4, content: 'dm', tags: [] }])).length, 1);
  const zip = (name: string, data: string) => {
    const fileName = Buffer.from(name);
    const file = Buffer.from(data);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt32LE(file.length, 18);
    header.writeUInt32LE(file.length, 22);
    header.writeUInt16LE(fileName.length, 26);
    return Buffer.concat([header, fileName, file]);
  };
  assert.ok(parseTwitterArchive(zip('data/tweets.js', `window.YTD.tweets.part0 = ${JSON.stringify([{ tweet: { id_str: '1', full_text: 'Post' } }])}`))[0].body.includes('Post'));
  assert.strictEqual(parseLinkedInArchive(zip('Shares.csv', 'ShareCommentary,Visibility\nPublic post,PUBLIC\n')).length, 1);
  assert.ok(parseImportBody('markdown', zip('Note.md', '# Note\n\nHello\n'), { nowMs: NOW })[0].body.includes('Hello'));
  assert.strictEqual(parseImportBody('obsidian', zip('Note.md', '# Note\n\nVault\n'), { nowMs: NOW })[0].source, 'obsidian');
  assert.strictEqual(parseImportBody('notion', zip('Page.md', '# Page\n\nNotion\n'), { nowMs: NOW })[0].source, 'notion');
  assert.ok(parseEvernote(Buffer.from('<en-export><note><title>E</title><content><![CDATA[<en-note>Evernote</en-note>]]></content></note></en-export>')).notes[0].body.includes('Evernote'));
  assert.ok(parseImportBody('github', Buffer.from(JSON.stringify({ readme: '# R', readme_published_at: '2026-12-01T00:00:00.000Z' })), { nowMs: NOW, delayHours: 24 }).some((note) => note.source === 'github'));
  assert.ok(parseImportBody('bluesky', Buffer.from(JSON.stringify({ feed: [{ post: { record: { text: 'Skeet', createdAt: '2026-12-01T00:00:00.000Z' } } }] })), { nowMs: NOW, handle: 'ada' })[0].body.includes('Skeet'));
  const conditional = await runImport({ id: 'etag', kind: 'rss', url: 'https://cdn.example/feed.xml', etag: 'W/"feed"', failures: 0, paused: false }, {
    nowMs: NOW,
    fetchImpl: async (_input, init) => {
      assert.strictEqual(new Headers(init?.headers).get('if-none-match'), 'W/"feed"');
      return new Response(null, { status: 304, headers: { etag: 'W/"feed"' } });
    },
  });
  assert.strictEqual(conditional.report.status, 'unchanged');
  const same = sha256Hex(rssBody);
  const hashed = await runImport({ id: 'hash', kind: 'rss', url: 'https://cdn.example/hash.xml', etag: null, contentHash: same, failures: 0, paused: false }, {
    nowMs: NOW,
    fetchImpl: async () => new Response(rssBody, { status: 200, headers: { 'content-type': 'application/rss+xml' } }),
  });
  assert.strictEqual(hashed.skipped, true);
  assert.ok(hashed.report.reason.includes('content hash'));
  await assert.rejects(() => fetchPublic('https://cdn.example/audio', {
    fetchImpl: async () => new Response(Buffer.from('ID3'), { headers: { 'content-type': 'audio/mpeg' } }),
  }), /audio and video/);
  await assert.rejects(() => fetchPublic('https://cdn.example/big', {
    fetchImpl: async () => new Response(new Uint8Array(IMPORT_MAX_BYTES + 1), { headers: { 'content-type': 'text/plain' } }),
  }), /5 MB/);
  await assert.rejects(() => fetchPublic('https://cdn.example/slow', {
    timeoutMs: 20,
    fetchImpl: (_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      });
    }),
  }), /timed out/);
  const youtube = await fetchYoutubeCaptions('https://www.youtube.com/watch?v=abcdefghijk', {
    fetchImpl: async () => new Response('captions disabled', { status: 403, headers: { 'content-type': 'text/plain' } }),
  });
  assert.strictEqual(youtube.fallback, true);
  assert.strictEqual(youtube.notes.length, 0);
  assert.ok(youtube.reason.includes('captions unavailable'));

  const bannedFiles = [
    'workers/pennant-mcp/src/guardrails.ts',
    'workers/pennant-mcp/src/index.ts',
    'workers/pennant-mcp/src/html-showpiece.ts',
  ];
  for (const rel of bannedFiles) {
    const text = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.strictEqual(text.includes('\u2014'), false, rel);
    assert.strictEqual(text.includes(['M', 'eridian'].join('')), false, rel);
    assert.strictEqual(text.includes(['pages', '.dev'].join('')), false, rel);
  }

  console.log('[+] Pennant MCP guardrails passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
