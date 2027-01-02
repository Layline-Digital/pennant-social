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
import {
  CAPABILITY_GRANT_SCHEMA,
  CapabilityGrantError,
  HostedWriteIsolationError,
  TenantNodeDO,
  createSqlStorage,
  signCapabilityGrant,
  verifyCapabilityGrant,
  type CapabilityGrant,
} from '../workers/pennant-mcp/src/durable-object.ts';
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
import { dripKeyFor, handleFetch, handleScheduled, signUnsubscribe, type EdgeCache, type EdgeKv, type McpEnv } from '../workers/pennant-mcp/src/index.ts';
import { LIST_IDS, listDripKey, listSubscriberKey, signListUnsubscribe } from '../workers/pennant-mcp/src/lists.ts';
import { formatMonthlyUsageCard, formatCitationPlainText, renderCitationCardHtml, renderShowpiece, renderSkillMd } from '../workers/pennant-mcp/src/html-showpiece.ts';
import { MCP_APP_CITATION_URI, MCP_APP_MIME_TYPE, renderMcpAppCardHtml, sanitizeHttpsUrl } from '../workers/pennant-mcp/src/mcp-app-card.ts';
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
  assert.ok(discovery.text.includes('"version": "0.4.0"'));
  const nestedDiscovery = await send(edge.env, 'https://mcp.alanwoodyard.com/mcp/.well-known/mcp.json', { headers: { host: 'mcp.alanwoodyard.com' } });
  assert.strictEqual(nestedDiscovery.status, 200);
  assert.ok(nestedDiscovery.headers.get('content-type')?.includes('application/json'));
  assert.strictEqual(nestedDiscovery.text.includes('<html'), false);
  const again = await send(edge.env, 'https://mcp.alanwoodyard.com/.well-known/mcp.json', { headers: { host: 'mcp.alanwoodyard.com' } });
  assert.strictEqual(again.text, discovery.text);
  assert.strictEqual(edge.wakes.n, 0);
  const html = await send(edge.env, 'https://mcp.alanwoodyard.com/', { headers: { host: 'mcp.alanwoodyard.com', accept: 'text/html' } });
  assert.ok(html.text.includes('Pennant MCP: Live Engineering MCP Node'));
  assert.strictEqual(html.text.includes('Alan Woodyard'), false);
  assert.ok(html.text.includes('https://mcp.alanwoodyard.com'));
  assert.ok(html.text.includes('mcpServers'));
  assert.ok(html.text.includes('Claude and Cursor'));
  assert.strictEqual(edge.wakes.n, 0);
  const llms = await send(edge.env, 'https://mcp.alanwoodyard.com/llms.txt', { headers: { host: 'mcp.alanwoodyard.com' } });
  assert.ok(llms.text.includes('askmyclanker/0.1'));
  assert.ok(llms.text.includes('registry.modelcontextprotocol.io'));
  assert.ok(llms.text.includes('Author: Layline Digital'));
  assert.strictEqual(llms.text.includes('Alan Woodyard'), false);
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
  assert.ok(slashInit.text.includes('"version":"0.4.0"'), slashInit.text);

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

  // Day 3 / Day 8 drips, idempotency, and unsubscribe opt-out
  const dripEmails: Array<{ to: string[]; from: string; subject: string; text: string }> = [];
  let fakeNow = NOW;
  const dripHarness = harness({
    RESEND_API_KEY: 're_test_key',
    UNSUBSCRIBE_SECRET: 'unsub-secret-test',
    now: () => fakeNow,
    fetchImpl: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === 'https://api.resend.com/emails') {
        const body = JSON.parse(String(init?.body || '{}')) as { to: string[]; from: string; subject: string; text: string };
        dripEmails.push(body);
        return new Response(JSON.stringify({ id: `em_${dripEmails.length}` }), { status: 200 });
      }
      if (url === 'https://cdn.example/active-feed.xml') {
        return new Response('<rss><channel><item><title>Updated</title><description>Fresh note body</description></item></channel></rss>', {
          status: 200,
          headers: { etag: 'W/"v1"', 'content-type': 'application/rss+xml' },
        });
      }
      if (url === 'https://cdn.example/unchanged-feed.xml') {
        return new Response(null, { status: 304, headers: { etag: 'W/"u1"' } });
      }
      if (url === 'https://cdn.example/failing-feed.xml') {
        return new Response('nope', { status: 200, headers: { 'content-type': 'video/mp4' } });
      }
      return new Response('{}', { status: 200 });
    },
  });

  const signupRes = await send(dripHarness.env, 'https://mcp.laylinedigital.com/api/waitlist', {
    method: 'POST',
    headers: { host: 'mcp.laylinedigital.com', 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.90' },
    body: JSON.stringify({ email: 'drip@example.com' }),
  });
  assert.strictEqual(signupRes.status, 200, signupRes.text);
  assert.strictEqual(dripEmails.length, 1);
  assert.strictEqual(dripEmails[0].from, 'Pennant MCP <hello@laylinedigital.com>');
  assert.ok(dripEmails[0].text.includes('/api/unsubscribe?list=pennant-mcp&email=drip%40example.com&sig='));

  const dripKey = dripKeyFor('drip@example.com');
  assert.ok(dripKey.startsWith('drip:pennant-mcp:'));
  assert.notStrictEqual(listDripKey(LIST_IDS.MCP, 'drip@example.com'), listDripKey(LIST_IDS.SOCIAL, 'drip@example.com'));
  assert.notStrictEqual(listSubscriberKey(LIST_IDS.MCP, 'drip@example.com'), listSubscriberKey(LIST_IDS.SOCIAL, 'drip@example.com'));
  const savedDrip = JSON.parse(await dripHarness.kv.get(dripKey) || '{}') as {
    email: string;
    subscribedAt: string;
    day3SentAt: string | null;
    day8SentAt: string | null;
    unsubscribed: boolean;
  };
  assert.strictEqual(savedDrip.email, 'drip@example.com');
  assert.strictEqual(savedDrip.day3SentAt, null);
  assert.strictEqual(savedDrip.day8SentAt, null);
  assert.strictEqual(savedDrip.unsubscribed, false);

  // Before 72h: no Day 3 sent
  fakeNow = NOW + 71 * 60 * 60 * 1000;
  const earlyTick = await handleScheduled(dripHarness.env);
  assert.strictEqual(earlyTick.dripsSent, 0);
  assert.strictEqual(dripEmails.length, 1);

  // At 72h: Day 3 sent once, idempotent on repeat
  fakeNow = NOW + 72 * 60 * 60 * 1000;
  const day3Tick = await handleScheduled(dripHarness.env);
  assert.strictEqual(day3Tick.dripsSent, 1);
  assert.strictEqual(dripEmails.length, 2);
  assert.ok(dripEmails[1].text.includes('Pennant Hoist'));
  assert.ok(dripEmails[1].text.includes('/api/unsubscribe?'));
  const day3Repeat = await handleScheduled(dripHarness.env);
  assert.strictEqual(day3Repeat.dripsSent, 0);
  assert.strictEqual(dripEmails.length, 2);

  // At 192h: Day 8 sent once, idempotent on repeat
  fakeNow = NOW + 192 * 60 * 60 * 1000;
  const day8Tick = await handleScheduled(dripHarness.env);
  assert.strictEqual(day8Tick.dripsSent, 1);
  assert.strictEqual(dripEmails.length, 3);
  assert.ok(dripEmails[2].text.includes('Solo $9/mo'));
  assert.ok(dripEmails[2].text.includes('Network $24/mo'));
  assert.ok(dripEmails[2].text.includes('Full Mast $12/mo'));
  assert.ok(dripEmails[2].text.includes('Fleet $29/mo'));
  assert.ok(dripEmails[2].text.includes('zero per-query token bills'));
  const day8Repeat = await handleScheduled(dripHarness.env);
  assert.strictEqual(day8Repeat.dripsSent, 0);
  assert.strictEqual(dripEmails.length, 3);

  // Unsubscribe opt-out flow
  await send(dripHarness.env, 'https://mcp.laylinedigital.com/api/waitlist', {
    method: 'POST',
    headers: { host: 'mcp.laylinedigital.com', 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.91' },
    body: JSON.stringify({ email: 'optout@example.com' }),
  });
  const badUnsub = await send(dripHarness.env, 'https://mcp.laylinedigital.com/api/unsubscribe?email=optout@example.com&sig=' + '0'.repeat(64), {
    headers: { host: 'mcp.laylinedigital.com' },
  });
  assert.strictEqual(badUnsub.status, 400);
  const socialOnlySig = signListUnsubscribe(LIST_IDS.SOCIAL, 'optout@example.com', 'unsub-secret-test');
  const crossListUnsub = await send(dripHarness.env, `https://mcp.laylinedigital.com/api/unsubscribe?list=pennant-mcp&email=optout@example.com&sig=${socialOnlySig}`, {
    headers: { host: 'mcp.laylinedigital.com' },
  });
  assert.strictEqual(crossListUnsub.status, 400);
  const validSig = signUnsubscribe('optout@example.com', 'unsub-secret-test');
  const okUnsub = await send(dripHarness.env, `https://mcp.laylinedigital.com/api/unsubscribe?list=pennant-mcp&email=optout@example.com&sig=${validSig}`, {
    headers: { host: 'mcp.laylinedigital.com' },
  });
  assert.strictEqual(okUnsub.status, 200);
  assert.ok(okUnsub.text.includes('You are unsubscribed'));
  const postUnsub = await send(dripHarness.env, `https://mcp.laylinedigital.com/api/unsubscribe?list=pennant-mcp&email=optout@example.com&sig=${validSig}`, {
    method: 'POST',
    headers: { host: 'mcp.laylinedigital.com', 'content-type': 'application/x-www-form-urlencoded' },
    body: 'List-Unsubscribe=One-Click',
  });
  assert.strictEqual(postUnsub.status, 200);
  assert.strictEqual(postUnsub.json?.unsubscribed, true);
  const optoutRecord = JSON.parse(await dripHarness.kv.get(dripKeyFor('optout@example.com')) || '{}') as { unsubscribed: boolean };
  assert.strictEqual(optoutRecord.unsubscribed, true);
  fakeNow = NOW + 400 * 60 * 60 * 1000;
  const countBeforeOptoutTick = dripEmails.length;
  const afterOptoutTick = await handleScheduled(dripHarness.env);
  assert.strictEqual(afterOptoutTick.dripsSent, 0);
  assert.strictEqual(dripEmails.length, countBeforeOptoutTick);

  // Scheduled auto-reindex + GET /api/status + monthly usage card
  await dripHarness.kv.put('tenants:active', JSON.stringify(['ada']));
  await dripHarness.kv.put(`unauth:ada:${utcMonth(fakeNow)}`, '42');
  await dripHarness.kv.put('sources:ada', JSON.stringify([
    { id: 'feed-ok', kind: 'rss', url: 'https://cdn.example/active-feed.xml', etag: null, failures: 0, paused: false },
    { id: 'feed-unchanged', kind: 'rss', url: 'https://cdn.example/unchanged-feed.xml', etag: 'W/"u1"', failures: 0, paused: false },
    { id: 'feed-paused', kind: 'rss', url: 'https://cdn.example/failing-feed.xml', etag: null, failures: 2, paused: false },
  ]));
  const syncTick = await handleScheduled(dripHarness.env);
  assert.strictEqual(syncTick.ran, 1);

  const statusRes = await send(dripHarness.env, 'https://ada.pennant.laylinedigital.com/api/status', {
    headers: { host: 'ada.pennant.laylinedigital.com' },
  });
  assert.strictEqual(statusRes.status, 200, statusRes.text);
  const statusJson = statusRes.json as {
    queries_this_month: number;
    token_bill_usd: number;
    usage_card: string;
    sources: Array<{ id: string; last_sync_at: string; paused: boolean; failures: number; status: string }>;
  };
  assert.strictEqual(statusJson.queries_this_month, 42);
  assert.strictEqual(statusJson.token_bill_usd, 0);
  assert.strictEqual(statusJson.usage_card, '42 queries served this month, $0 token bill');
  const byId = new Map(statusJson.sources.map((item) => [item.id, item]));
  assert.strictEqual(byId.get('feed-ok')?.status, 'ok');
  assert.ok(byId.get('feed-ok')?.last_sync_at);
  assert.strictEqual(byId.get('feed-unchanged')?.status, 'unchanged');
  assert.strictEqual(byId.get('feed-paused')?.status, 'paused');
  assert.strictEqual(byId.get('feed-paused')?.paused, true);
  assert.strictEqual(byId.get('feed-paused')?.failures, 3);

  assert.strictEqual(formatMonthlyUsageCard(42), '42 queries served this month, $0 token bill');
  assert.ok(renderShowpiece('https://ada.pennant.laylinedigital.com', 'ada', 42).includes('42 queries served this month, $0 token bill'));
  assert.ok(renderShowpiece('https://mcp.alanwoodyard.com', 'alanwoodyard', 7).includes('7 queries served this month, $0 token bill'));

  // Starter template markers on mcp/index.html and dist/mcp/index.html
  const mcpHtml = fs.readFileSync(path.join(root, 'sites/pennant-landing/mcp/index.html'), 'utf8');
  const mcpDistHtml = fs.readFileSync(path.join(root, 'sites/pennant-landing/dist/mcp/index.html'), 'utf8');
  assert.strictEqual(mcpHtml, mcpDistHtml);
  for (const label of ['Club Rulebook Node', 'Podcast Transcript Node', 'Creator Press Kit Node', 'How it works / For developers', 'demo-search-form', 'tab-claude', 'tab-chatgpt', 'tab-cursor', 'tab-generic', 'ios-shortcut-json', 'android-pwa-manifest']) {
    assert.ok(mcpHtml.includes(label), label);
  }
  const loweredMcp = mcpHtml.toLowerCase();
  for (const banned of ['sovereign', 'seamless', 'robust', 'orchestrator', 'delve', 'crucial']) {
    assert.strictEqual(loweredMcp.includes(banned), false, `banned word: ${banned}`);
  }

  // /internal/usage, /ingest, /intake, and /manifest.webmanifest edge routing
  const intakeDb = new DatabaseSync(':memory:');
  const intakeFetchImpl = async (url: string | URL | Request) => {
    const u = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
    if (u === 'https://example.com/article') {
      return new Response('<html><head><title>Phone Article</title></head><body><p>Hello from phone.</p></body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    }
    return new Response('not found', { status: 404 });
  };
  const intakeDo = new TenantNodeDO({
    blockConcurrencyWhile: async (fn) => fn(),
    storage: { sql: createSqlStorage(intakeDb), deleteAll: async () => undefined },
  }, { now: () => NOW, INGEST_BEARER: 'ingest-secret', fetchImpl: intakeFetchImpl });
  const edgeEnv = {
    MCP_EDGE_QUOTA: new MemoryKv(),
    EDGE_CACHE: new MemoryCache(),
    MCP_BACKUPS: { async put() { return undefined; } },
    INGEST_BEARER: 'ingest-secret',
    TENANT_NODE: {
      idFromName(name: string) { return { name, toString: () => name }; },
      get() { return intakeDo; },
    },
    fetchImpl: intakeFetchImpl,
  };
  assert.strictEqual((await handleFetch(new Request('https://ada.pennant.laylinedigital.com/internal/usage', {
    headers: { host: 'ada.pennant.laylinedigital.com' },
  }), edgeEnv as never)).status, 401);
  const edgeUsage = await handleFetch(new Request('https://ada.pennant.laylinedigital.com/internal/usage', {
    headers: { host: 'ada.pennant.laylinedigital.com', authorization: 'Bearer ingest-secret' },
  }), edgeEnv as never);
  assert.strictEqual(edgeUsage.status, 200);
  const manifestRes = await handleFetch(new Request('https://ada.pennant.laylinedigital.com/manifest.webmanifest', {
    headers: { host: 'ada.pennant.laylinedigital.com' },
  }), edgeEnv as never);
  assert.strictEqual(manifestRes.status, 200);
  assert.ok((await manifestRes.text()).includes('share_target'));
  const intakePageRes = await handleFetch(new Request('https://ada.pennant.laylinedigital.com/intake', {
    headers: { host: 'ada.pennant.laylinedigital.com' },
  }), edgeEnv as never);
  assert.strictEqual(intakePageRes.status, 200);
  assert.ok((await intakePageRes.text()).includes('id="mobile-intake"'));
  assert.strictEqual((await handleFetch(new Request('https://ada.pennant.laylinedigital.com/ingest', {
    method: 'POST',
    headers: { host: 'ada.pennant.laylinedigital.com', 'content-type': 'application/json' },
    body: JSON.stringify({ note: 'unsigned' }),
  }), edgeEnv as never)).status, 401);
  assert.strictEqual((await handleFetch(new Request('https://ada.pennant.laylinedigital.com/ingest', {
    method: 'POST',
    headers: { host: 'ada.pennant.laylinedigital.com', 'content-type': 'application/json', authorization: 'Bearer wrong' },
    body: JSON.stringify({ note: 'wrong token' }),
  }), edgeEnv as never)).status, 403);
  const noteIngest = await handleFetch(new Request('https://ada.pennant.laylinedigital.com/ingest', {
    method: 'POST',
    headers: { host: 'ada.pennant.laylinedigital.com', 'content-type': 'application/json', authorization: 'Bearer ingest-secret' },
    body: JSON.stringify({ title: 'Quick Note', note: 'Saved from iPhone shortcut.' }),
  }), edgeEnv as never);
  assert.strictEqual(noteIngest.status, 200);
  assert.strictEqual((await noteIngest.json() as { status?: string }).status, 'indexed');
  const urlIngest = await handleFetch(new Request('https://ada.pennant.laylinedigital.com/ingest', {
    method: 'POST',
    headers: { host: 'ada.pennant.laylinedigital.com', 'content-type': 'application/json', authorization: 'Bearer ingest-secret' },
    body: JSON.stringify({ url: 'https://example.com/article' }),
  }), edgeEnv as never);
  assert.strictEqual(urlIngest.status, 200);
  const ssrfIngest = await handleFetch(new Request('https://ada.pennant.laylinedigital.com/ingest', {
    method: 'POST',
    headers: { host: 'ada.pennant.laylinedigital.com', 'content-type': 'application/json', authorization: 'Bearer ingest-secret' },
    body: JSON.stringify({ url: 'http://127.0.0.1/secret' }),
  }), edgeEnv as never);
  assert.strictEqual(ssrfIngest.status, 400);

  // MCP 2026-07-28 Streamable HTTP, progressive-disclosure SKILL.md, and SEP-1865 ui:// citation card
  const mcpCard = JSON.parse(discovery.text) as {
    protocolVersion?: string;
    skills?: Array<{ name: string; path: string; uri: string; disclosure: string }>;
    extensions?: Record<string, { version?: string; resourceUri?: string }>;
  };
  assert.strictEqual(mcpCard.protocolVersion, '2026-07-28');
  assert.strictEqual(mcpCard.skills?.[0]?.path, '/SKILL.md');
  assert.strictEqual(mcpCard.skills?.[0]?.disclosure, 'progressive');
  assert.strictEqual(mcpCard.extensions?.['io.modelcontextprotocol/ui']?.version, 'sep-1865');
  assert.strictEqual(mcpCard.extensions?.['io.modelcontextprotocol/ui']?.resourceUri, 'ui://pennant/alanwoodyard/citation-card');

  const skillRes = await send(edge.env, 'https://mcp.alanwoodyard.com/SKILL.md', { headers: { host: 'mcp.alanwoodyard.com' } });
  assert.strictEqual(skillRes.status, 200);
  assert.ok(skillRes.headers.get('content-type')?.includes('text/markdown'));
  assert.ok(skillRes.text.includes('protocol: 2026-07-28'));
  assert.ok(skillRes.text.includes('disclosure: progressive'));
  assert.ok(skillRes.text.includes('ui://pennant/alanwoodyard/citation-card'));

  const deleteRes = await send(edge.env, 'https://mcp.alanwoodyard.com/mcp', {
    method: 'DELETE',
    headers: { host: 'mcp.alanwoodyard.com', 'mcp-session-id': 'test-session' },
  });
  assert.strictEqual(deleteRes.status, 204);
  assert.strictEqual(deleteRes.headers.get('mcp-protocol-version'), '2026-07-28');

  const sseGetRes = await send(edge.env, 'https://mcp.alanwoodyard.com/mcp', {
    method: 'GET',
    headers: { host: 'mcp.alanwoodyard.com', accept: 'text/event-stream' },
  });
  assert.strictEqual(sseGetRes.status, 405);
  assert.ok(sseGetRes.headers.get('allow')?.includes('POST'));

  const badVersionRes = await send(edge.env, 'https://mcp.alanwoodyard.com/mcp', {
    method: 'POST',
    headers: {
      host: 'mcp.alanwoodyard.com',
      'content-type': 'application/json',
      'mcp-protocol-version': '1999-01-01',
      'cf-connecting-ip': '203.0.113.45',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  assert.strictEqual(badVersionRes.status, 400);

  const citationHtml = renderCitationCardHtml('https://mcp.alanwoodyard.com', 'alanwoodyard');
  const citationPlain = formatCitationPlainText({
    title: 'One task, one worktree',
    source: 'pennant://alanwoodyard/notes/workflow-worktree',
    offset: 'line 1',
    sha256: sha256Hex('worktree'),
    excerpt: 'Keep the change in one worktree and one branch.',
    url: 'https://mcp.alanwoodyard.com/mcp',
  });
  const BANNED_BUZZWORDS = ['sovereign', 'orchestrator', 'paradigm', 'delve', 'crucial', 'seamless', 'robust', 'unleash', 'industrial-grade', 'elite', 'meridian'];
  const EXCLUDED_DOMAINS = ['alanwoodyard.photo', 'seewhatsticks.store'];
  assert.ok(citationHtml.includes('node.textContent = String(value || \'\')'));
  assert.strictEqual(/\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/.test(citationHtml), false);
  assert.ok(citationHtml.includes('id="cit-fallback"'));
  const citationVisibleText = citationHtml
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ');
  for (const sample of [citationVisibleText, citationPlain, skillRes.text, renderSkillMd('https://mcp.laylinedigital.com', 'layline')]) {
    assert.strictEqual(sample.includes('\u2014'), false);
    assert.strictEqual(sample.includes('&mdash;'), false);
    assert.strictEqual(/\([^)]*\)\s*\([^)]*\)/.test(sample), false);
    assert.strictEqual(/\([^)]*\(/.test(sample), false);
    const lower = sample.toLowerCase();
    for (const word of BANNED_BUZZWORDS) assert.strictEqual(lower.includes(word), false, word);
    for (const domain of EXCLUDED_DOMAINS) assert.strictEqual(lower.includes(domain), false, domain);
  }
  assert.strictEqual(citationHtml.includes('\u2014'), false);
  assert.strictEqual(citationHtml.includes('&mdash;'), false);
  for (const word of BANNED_BUZZWORDS) assert.strictEqual(citationHtml.toLowerCase().includes(word), false, word);
  for (const domain of EXCLUDED_DOMAINS) assert.strictEqual(citationHtml.toLowerCase().includes(domain), false, domain);

  // Static ui://pennant/citation-card endpoint, sandbox CSP, and https:-only validation
  const wakesBeforeUi = edge.wakes.n;
  const uiCardRes = await send(edge.env, 'https://mcp.alanwoodyard.com/ui/citation-card', { headers: { host: 'mcp.alanwoodyard.com' } });
  assert.strictEqual(uiCardRes.status, 200);
  assert.strictEqual(uiCardRes.headers.get('content-type'), MCP_APP_MIME_TYPE);
  assert.ok((uiCardRes.headers.get('content-security-policy') || '').includes("default-src 'none'"));
  assert.ok((uiCardRes.headers.get('content-security-policy') || '').includes("connect-src 'none'"));
  assert.strictEqual(edge.wakes.n, wakesBeforeUi, 'Static citation card route must not wake DO');
  const appCardHtml = renderMcpAppCardHtml('https://mcp.alanwoodyard.com', 'alanwoodyard');
  assert.ok(appCardHtml.includes('node.textContent = String(value || \'\')'));
  assert.strictEqual(/\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/.test(appCardHtml), false);
  assert.strictEqual(sanitizeHttpsUrl('http://example.com'), undefined);
  assert.strictEqual(sanitizeHttpsUrl('javascript:alert(1)'), undefined);
  assert.strictEqual(sanitizeHttpsUrl('https://mcp.alanwoodyard.com/mcp'), 'https://mcp.alanwoodyard.com/mcp');
  for (const word of BANNED_BUZZWORDS) assert.strictEqual(appCardHtml.toLowerCase().includes(word), false, word);
  for (const domain of EXCLUDED_DOMAINS) assert.strictEqual(appCardHtml.toLowerCase().includes(domain), false, domain);
  assert.strictEqual(MCP_APP_CITATION_URI, 'ui://pennant/citation-card');

  // V1 write isolation + scoped, revocable capability grants for local/tailnet handoffs.
  const isolationDb = new DatabaseSync(':memory:');
  const isolationNode = new TenantNodeDO({
    blockConcurrencyWhile: async (fn) => fn(),
    storage: { sql: createSqlStorage(isolationDb), deleteAll: async () => undefined },
  }, { now: () => NOW, INGEST_BEARER: 'ingest-test-token' });
  await isolationNode.fetch(new Request('https://tenant.internal/internal/usage', { headers: { 'x-pennant-handle': 'ada' } }));
  isolationNode.writeNote({
    id: 'baseline-note',
    title: 'Baseline',
    body: 'Baseline public note',
    tags: 'public',
    visibility: 'public',
    source: 'test',
    updatedAt: '2026-12-13T00:00:00.000Z',
  });
  const snapshotCounts = () => ({
    notes: Number(isolationDb.prepare('SELECT COUNT(*) AS n FROM notes').get()?.n || 0),
    inbox: Number(isolationDb.prepare('SELECT COUNT(*) AS n FROM inbox_notes').get()?.n || 0),
    grants: Number(isolationDb.prepare('SELECT COUNT(*) AS n FROM capability_grants').get()?.n || 0),
    counters: Number(isolationDb.prepare('SELECT COUNT(*) AS n FROM rate_counters').get()?.n || 0),
  });
  const beforeIsolation = snapshotCounts();

  const writeToolResp = await isolationNode.fetch(new Request('https://tenant.internal/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-pennant-handle': 'ada' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 'write-1',
      method: 'tools/call',
      params: { name: 'write_note', arguments: { id: 'vault-secret', body: 'should not write' } },
    }),
  }));
  const writeToolJson = await writeToolResp.json() as { error?: { code?: number; message?: string; data?: Record<string, unknown> } };
  assert.strictEqual(writeToolResp.status, 200);
  assert.strictEqual(writeToolJson.error?.code, -32602);
  assert.strictEqual(writeToolJson.error?.data?.type, 'HostedWriteIsolationError');
  assert.strictEqual(writeToolJson.error?.data?.code, 'HOSTED_WRITE_ISOLATION');
  assert.ok(String(writeToolJson.error?.message || '').includes('outrigger-protocol v0.3.0'));
  assert.ok(String(writeToolJson.error?.message || '').includes('harbormaster'));
  assert.ok(String(writeToolJson.error?.message || '').includes('-32602 path containment'));

  const writeMethodResp = await isolationNode.fetch(new Request('https://tenant.internal/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-pennant-handle': 'ada' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 'write-2',
      method: 'vault/write',
      params: { vaultId: 'local-vault', path: 'note.md', content: 'blocked' },
    }),
  }));
  const writeMethodJson = await writeMethodResp.json() as { error?: { code?: number; data?: Record<string, unknown> } };
  assert.strictEqual(writeMethodJson.error?.code, -32602);
  assert.strictEqual(writeMethodJson.error?.data?.type, 'HostedWriteIsolationError');

  const ingestVaultResp = await isolationNode.fetch(new Request('https://tenant.internal/api/ingest', {
    method: 'POST',
    headers: {
      authorization: 'Bearer ingest-test-token',
      'content-type': 'application/json',
      'x-pennant-handle': 'ada',
    },
    body: JSON.stringify({
      source: 'pennant-hoist',
      privateVault: true,
      vaultId: 'vault-local-1',
      notes: [{ id: 'private-1', title: 'Private', body: 'Should not land', visibility: 'public' }],
    }),
  }));
  assert.strictEqual(ingestVaultResp.status, 403);
  const ingestVaultJson = await ingestVaultResp.json() as { type?: string; code?: string; rpcCode?: number; error?: string };
  assert.strictEqual(ingestVaultJson.type, 'HostedWriteIsolationError');
  assert.strictEqual(ingestVaultJson.code, 'HOSTED_WRITE_ISOLATION');
  assert.strictEqual(ingestVaultJson.rpcCode, -32602);

  const edgeIsolation = harness();
  const edgeVaultWrite = await send(edgeIsolation.env, 'https://ada.pennant.laylinedigital.com/api/vault/write', {
    method: 'POST',
    headers: { host: 'ada.pennant.laylinedigital.com', 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.55' },
    body: JSON.stringify({ vaultId: 'local-vault', path: 'secret.md', body: 'blocked' }),
  });
  assert.strictEqual(edgeVaultWrite.status, 403);
  assert.strictEqual(edgeVaultWrite.json?.type, 'HostedWriteIsolationError');
  assert.strictEqual(edgeVaultWrite.json?.rpcCode, -32602);
  assert.strictEqual(edgeIsolation.wakes.n, 0);

  assert.deepStrictEqual(CAPABILITY_GRANT_SCHEMA.required, ['scope', 'vaultId', 'issuer', 'issuedAt', 'expiresAt', 'revoked', 'nonce']);
  const grantSecret = 'handoff-grant-secret';
  const baseGrant: Omit<CapabilityGrant, 'signature'> = {
    scope: 'vault:write',
    vaultId: 'vault-alan-local',
    issuer: 'harbormaster',
    issuedAt: new Date(NOW - 60_000).toISOString(),
    expiresAt: new Date(NOW + 300_000).toISOString(),
    revoked: false,
    nonce: 'nonce-valid-001',
    target: 'tailnet',
    protocol: 'outrigger-protocol/0.3.0',
  };
  const signedGrant: CapabilityGrant = {
    ...baseGrant,
    signature: signCapabilityGrant(baseGrant, grantSecret),
  };
  const verified = isolationNode.verifyHandoffGrant(signedGrant, {
    expectedVaultId: 'vault-alan-local',
    expectedIssuer: 'harbormaster',
    secret: grantSecret,
  });
  assert.strictEqual(verified.nonce, 'nonce-valid-001');
  assert.strictEqual(verified.target, 'tailnet');

  // Expired grant rejected cleanly
  assert.throws(
    () => isolationNode.verifyHandoffGrant({
      ...baseGrant,
      nonce: 'nonce-expired-001',
      expiresAt: new Date(NOW - 1000).toISOString(),
    }),
    (err: unknown) => err instanceof CapabilityGrantError && err.code === 'GRANT_EXPIRED' && err.rpcCode === -32602,
  );

  // Revoked flag rejected cleanly
  assert.throws(
    () => isolationNode.verifyHandoffGrant({
      ...baseGrant,
      nonce: 'nonce-revoked-flag-001',
      revoked: true,
    }),
    (err: unknown) => err instanceof CapabilityGrantError && err.code === 'GRANT_REVOKED' && err.rpcCode === -32602,
  );

  // Revoked nonce set rejected cleanly
  assert.throws(
    () => verifyCapabilityGrant({ ...baseGrant, nonce: 'nonce-revoked-set-001' }, {
      nowMs: NOW,
      revokedNonces: new Set(['nonce-revoked-set-001']),
    }),
    (err: unknown) => err instanceof CapabilityGrantError && err.code === 'GRANT_REVOKED' && err.rpcCode === -32602,
  );

  // Out-of-scope grant rejected cleanly
  assert.throws(
    () => isolationNode.verifyHandoffGrant({
      ...baseGrant,
      nonce: 'nonce-out-of-scope-001',
      scope: 'vault:admin',
    }),
    (err: unknown) => err instanceof CapabilityGrantError && err.code === 'GRANT_OUT_OF_SCOPE' && err.rpcCode === -32602,
  );
  assert.throws(
    () => isolationNode.verifyHandoffGrant(
      { ...baseGrant, nonce: 'nonce-wrong-vault-001', vaultId: 'vault-other' },
      { expectedVaultId: 'vault-alan-local' },
    ),
    (err: unknown) => err instanceof CapabilityGrantError && err.code === 'GRANT_OUT_OF_SCOPE' && err.rpcCode === -32602,
  );

  // Hosted-write-target grant rejected cleanly
  for (const hostedGrant of [
    { ...baseGrant, nonce: 'nonce-hosted-target-001', target: 'hosted' },
    { ...baseGrant, nonce: 'nonce-hosted-mcp-001', target: 'hosted-mcp' },
    { ...baseGrant, nonce: 'nonce-hosted-vault-001', vaultId: 'https://mcp.alanwoodyard.com' },
    { ...baseGrant, nonce: 'nonce-hosted-prefix-001', vaultId: 'hosted:alanwoodyard' },
  ]) {
    assert.throws(
      () => isolationNode.verifyHandoffGrant(hostedGrant),
      (err: unknown) => err instanceof CapabilityGrantError && err.code === 'HOSTED_WRITE_TARGET' && err.rpcCode === -32602,
    );
  }

  // Invalid signature rejected cleanly
  assert.throws(
    () => isolationNode.verifyHandoffGrant(
      { ...signedGrant, signature: '0'.repeat(64) },
      { secret: grantSecret },
    ),
    (err: unknown) => err instanceof CapabilityGrantError && err.code === 'INVALID_GRANT_SIGNATURE' && err.rpcCode === -32602,
  );

  // Confirm none of the rejected write isolation calls or rejected grants mutated DO/SQLite state
  assert.deepStrictEqual(snapshotCounts(), beforeIsolation);
  assert.strictEqual(new HostedWriteIsolationError().rpcCode, -32602);

  console.log('[+] Pennant MCP guardrails passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
