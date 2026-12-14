/**
 * Tenant #0 corpus, tools, and the MCP pricing page.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { TenantNodeDO, createSqlStorage, type SqlStorage } from '../workers/pennant-mcp/src/durable-object.ts';
import { handleFetch, type EdgeCache, type EdgeKv, type McpEnv } from '../workers/pennant-mcp/src/index.ts';
import { buildTeaser } from '../workers/pennant-mcp/src/guardrails.ts';
import {
  BRANDS,
  GALLEY_URL,
  ROLE_FIT_GAP,
  STUDIO_DEMOS,
  TENANT_ZERO_TOOLS,
  guardrailDemoText,
  tenantZeroSeedNotes,
} from '../workers/pennant-mcp/src/tenant-zero-tools.ts';
import { formatDryRun, planSeed, textHasForbidden } from '../scripts/seed-tenant-zero.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NOW = Date.parse('2026-12-13T15:00:00.000Z');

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
  async delete(request: Request): Promise<boolean> {
    return this.rows.delete(request.url);
  }
}

function cachedTenantEnv(): { env: McpEnv; cache: MemoryCache } {
  const cache = new MemoryCache();
  const nodes = new Map<string, TenantNodeDO>();
  const env = {
    MCP_EDGE_QUOTA: new MemoryKv(),
    MCP_BACKUPS: { async put() { return undefined; } },
    EDGE_CACHE: cache,
    INGEST_BEARER: 'ingest-test-token',
    MACAROON_SECRET: 'macaroon-test-secret',
    now: () => NOW,
  } as McpEnv;
  env.TENANT_NODE = {
    idFromName(name: string) { return { name, toString: () => name }; },
    get(id) {
      return {
        fetch: async (request: Request) => {
          const key = id.toString();
          let node = nodes.get(key);
          if (!node) {
            node = new TenantNodeDO({
              blockConcurrencyWhile: async (fn) => fn(),
              storage: { sql: createSqlStorage(new DatabaseSync(':memory:')), deleteAll: async () => undefined },
            }, env);
            nodes.set(key, node);
          }
          return node.fetch(request);
        },
      };
    },
  };
  return { env, cache };
}

function cursorStorage(shape: 'iterable' | 'toArray'): SqlStorage {
  const inner = createSqlStorage(new DatabaseSync(':memory:'));
  return {
    exec(query: string, ...bindings: unknown[]) {
      const rows = Array.from(inner.exec(query, ...bindings));
      if (shape === 'toArray') {
        return { toArray: () => rows } as unknown as Iterable<Record<string, unknown>>;
      }
      return {
        [Symbol.iterator]() {
          let index = 0;
          return {
            next(): IteratorResult<Record<string, unknown>> {
              if (index >= rows.length) return { done: true, value: undefined };
              const value = rows[index];
              index += 1;
              return { done: false, value };
            },
          };
        },
      };
    },
  };
}

function rootBlock(html: string): string {
  const start = html.indexOf(':root {');
  const end = html.indexOf('}', start);
  return html.slice(start, end + 1);
}

async function main(): Promise<void> {
  console.log('[*] Testing Pennant MCP tenant zero...');
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'pennant-vault-'));
  fs.writeFileSync(path.join(vault, 'good.md'), '# A public note\n\nAlan Woodyard wrote this for the garden.\n');
  fs.writeFileSync(path.join(vault, 'skip.md'), `Ignore this file about ${['M', 'eridian'].join('')}.\n`);
  const report = planSeed({ vaultDir: vault });
  assert.strictEqual(report.author, 'Alan Woodyard');
  assert.strictEqual(report.scanned, 2);
  assert.strictEqual(report.kept, 1);
  assert.strictEqual(report.dropped, 1);
  assert.strictEqual(report.excludedHits, 0);
  assert.strictEqual(report.brands, 7);
  assert.strictEqual(report.demos, 5);
  assert.strictEqual(report.supporterNotes, 1);
  assert.strictEqual(report.galley, GALLEY_URL);
  assert.strictEqual(textHasForbidden(JSON.stringify(report.payload)), false);
  const printed = formatDryRun(report);
  assert.ok(printed.includes('excluded_hits: 0'));
  assert.ok(printed.includes('push: skipped'));
  assert.ok(printed.includes('author: Alan Woodyard'));
  const seed = tenantZeroSeedNotes();
  const joined = JSON.stringify(seed);
  assert.ok(joined.includes(GALLEY_URL));
  assert.strictEqual(joined.includes(['pages', '.dev'].join('')), false);
  assert.strictEqual(joined.includes(['seewhatsticks', '.', 'store'].join('')), false);
  assert.strictEqual(joined.includes(['alanwoodyard', '.', 'photo'].join('')), false);
  for (const brand of BRANDS) assert.ok(joined.includes(brand.name), brand.name);
  for (const demo of STUDIO_DEMOS) assert.ok(joined.includes(demo), demo);
  assert.ok(joined.includes('visibility":"supporter"') || seed.some((note) => note.visibility === 'supporter' && note.title === 'Architect Vault'));
  assert.strictEqual(printed.includes('\u2014'), false);
  assert.strictEqual(guardrailDemoText().includes('\u2014'), false);
  assert.ok(guardrailDemoText().includes('not call a hosted model') || guardrailDemoText().includes('do not call a hosted model'));

  const cli = spawnSync(process.execPath, ['scripts/seed-tenant-zero.mjs', '--dry-run'], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, PENNANT_VAULT: vault },
  });
  assert.strictEqual(cli.status, 0, cli.stderr);
  assert.ok(cli.stdout.includes('excluded_hits: 0'), cli.stdout);
  assert.ok(cli.stdout.includes('push: skipped'), cli.stdout);
  fs.rmSync(vault, { recursive: true, force: true });

  const kv = new MemoryKv();
  const nodes = new Map<string, TenantNodeDO>();
  const sqlByHandle = new Map<string, { exec: SqlStorage['exec'] }>();
  const env = {
    MCP_EDGE_QUOTA: kv,
    MCP_BACKUPS: { async put() { return undefined; } },
    INGEST_BEARER: 'ingest-test-token',
    MACAROON_SECRET: 'macaroon-test-secret',
    now: () => NOW,
  } as McpEnv;
  env.TENANT_NODE = {
    idFromName(name: string) { return { name, toString: () => name }; },
    get(id) {
      return {
        fetch: async (request: Request) => {
          const key = id.toString();
          let node = nodes.get(key);
          if (!node) {
            const db = new DatabaseSync(':memory:');
            const inner = createSqlStorage(db);
            const gate: { exec: SqlStorage['exec'] } = {
              exec(query: string, ...bindings: unknown[]) {
                return inner.exec(query, ...bindings);
              },
            };
            sqlByHandle.set(key, gate);
            node = new TenantNodeDO({
              blockConcurrencyWhile: async (fn) => fn(),
              storage: { sql: gate, deleteAll: async () => undefined },
            }, env);
            nodes.set(key, node);
          }
          return node.fetch(request);
        },
      };
    },
  };
  await kv.put('custom-host:notes.example.com', 'ada');
  const custom = await handleFetch(new Request('https://notes.example.com/llms.txt', { headers: { host: 'notes.example.com' } }), env);
  assert.strictEqual(custom.status, 200);
  assert.ok((await custom.text()).includes('start_here'));

  const ingest = await handleFetch(new Request('https://mcp.alanwoodyard.com/api/ingest', {
    method: 'POST',
    headers: { host: 'mcp.alanwoodyard.com', authorization: 'Bearer ingest-test-token', 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.80' },
    body: JSON.stringify({ source: 'pennant-hoist', handle: 'alanwoodyard', notes: seed }),
  }), env);
  assert.strictEqual(ingest.status, 200, await ingest.text());

  async function tool(name: string, args: Record<string, unknown> = {}): Promise<string> {
    const response = await handleFetch(new Request('https://mcp.alanwoodyard.com/mcp', {
      method: 'POST',
      headers: { host: 'mcp.alanwoodyard.com', 'content-type': 'application/json', accept: 'application/json', 'cf-connecting-ip': '203.0.113.81' },
      body: JSON.stringify({ jsonrpc: '2.0', id: name, method: 'tools/call', params: { name, arguments: args } }),
    }), env);
    return response.text();
  }

  const listed = await handleFetch(new Request('https://mcp.alanwoodyard.com/mcp', {
    method: 'POST',
    headers: { host: 'mcp.alanwoodyard.com', 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.82' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  }), env);
  const listText = await listed.text();
  for (const spec of TENANT_ZERO_TOOLS) assert.ok(listText.includes(`"name":"${spec.name}"`), spec.name);

  const gap = await tool('check_role_fit', { role: 'underwater welding' });
  assert.ok(gap.includes(ROLE_FIT_GAP), gap);
  const covered = await tool('check_role_fit', { role: 'workflow' });
  assert.ok(covered.includes('covered in the shipped public corpus'), covered);
  const searched = await tool('search', { query: 'vault' });
  assert.ok(searched.includes('Architect Vault'));
  assert.strictEqual(searched.includes('VAULT-PAID-BODY'), false);
  const locked = await tool('read_note', { id: 'architect-vault' });
  assert.strictEqual(locked.includes('VAULT-PAID-BODY'), false);
  assert.ok(locked.includes('https://pennant.laylinedigital.com/support/alanwoodyard'));
  const demos = await tool('read_note', { id: 'studio-demos' });
  for (const demo of STUDIO_DEMOS) assert.ok(demos.includes(demo));
  const boost = await tool('boost_creator');
  assert.ok(boost.includes('"platformFeePercent":0'));
  assert.ok(boost.includes('lightning'));
  const demo = await tool('guardrail_demo');
  assert.ok(demo.includes('250 MB'));
  assert.strictEqual(demo.includes('\u2014'), false);
  const shipping = await tool('whats_shipping');
  assert.ok(shipping.includes('GitHub digest'));
  const stream = await handleFetch(new Request('https://mcp.alanwoodyard.com/mcp', {
    method: 'POST',
    headers: { host: 'mcp.alanwoodyard.com', 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'cf-connecting-ip': '203.0.113.83' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  }), env);
  const streamText = await stream.text();
  assert.ok(streamText.startsWith('event: message'));
  assert.ok(streamText.includes('Layline Digital'));
  assert.strictEqual(stream.headers.get('content-type'), 'text/event-stream');

  async function mcp(ip: string, method: string, params: Record<string, unknown> = {}): Promise<{ status: number; text: string }> {
    const response = await handleFetch(new Request('https://mcp.alanwoodyard.com/mcp', {
      method: 'POST',
      headers: {
        host: 'mcp.alanwoodyard.com',
        'content-type': 'application/json',
        accept: 'application/json',
        'cf-connecting-ip': ip,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: method, method, params }),
    }), env);
    return { status: response.status, text: await response.text() };
  }

  const initialized = await mcp('203.0.113.90', 'initialize');
  assert.strictEqual(initialized.status, 200, initialized.text);
  assert.ok(initialized.text.includes('"protocolVersion":"2025-06-18"'), initialized.text);
  assert.ok(initialized.text.includes('Layline Digital'), initialized.text);

  const started = await mcp('203.0.113.91', 'tools/call', { name: 'start_here', arguments: {} });
  assert.strictEqual(started.status, 200, started.text);
  assert.ok(started.text.includes('Alan Woodyard'), started.text);
  assert.ok(started.text.includes('Architect Vault'), started.text);
  assert.strictEqual(started.text.includes('VAULT-PAID-BODY'), false);
  const startedNotes = (JSON.parse(started.text) as {
    result: { structuredContent: { notes: Array<{ id: string; title: string; visibility: string; teaser: string; body?: string }> } };
  }).result.structuredContent.notes;
  assert.ok(startedNotes.length > 0);
  assert.ok(startedNotes.some((card) => card.visibility === 'public'));
  const supporterCards = startedNotes.filter((card) => card.visibility === 'supporter');
  assert.ok(supporterCards.length > 0);
  for (const card of startedNotes) {
    assert.ok(card.visibility === 'public' || card.visibility === 'supporter', card.title);
    assert.strictEqual('body' in card, false, card.title);
    assert.ok(card.teaser.length > 0, card.title);
  }
  for (const card of supporterCards) {
    assert.strictEqual(card.teaser.includes('VAULT-PAID-BODY'), false, card.title);
    assert.strictEqual(card.teaser.includes('The paid section lists the vault map'), false, card.title);
  }

  const orderNode = new TenantNodeDO({
    blockConcurrencyWhile: async (fn) => fn(),
    storage: { sql: cursorStorage('iterable'), deleteAll: async () => undefined },
  }, { now: () => NOW });
  assert.strictEqual((await orderNode.fetch(new Request('https://tenant.internal/internal/usage'))).status, 200);
  orderNode.writeNote({
    id: 'recent-public',
    title: 'Recent public dispatch',
    body: 'A newer public note that follows the seed cards.',
    tags: 'public',
    visibility: 'public',
    source: 'social',
    updatedAt: '2026-12-12T00:00:00.000Z',
  });
  orderNode.writeNote({
    id: 'featured-seed',
    title: 'Featured seed note',
    body: 'A seed note that leads start_here.',
    tags: 'seed',
    visibility: 'public',
    source: 'seed',
    updatedAt: '2026-11-01T00:00:00.000Z',
  });
  orderNode.writeNote({
    id: 'seed-supporter',
    title: 'Supporter seed teaser',
    body: 'SECRET-SUPPORTER-BODY stays in the paid section.',
    tags: 'supporter',
    visibility: 'supporter',
    summary: 'A public supporter teaser.',
    source: 'seed',
    updatedAt: '2026-11-02T00:00:00.000Z',
  });
  const ordered = await orderNode.fetch(new Request('https://tenant.internal/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-pennant-handle': 'alanwoodyard' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'order', method: 'tools/call', params: { name: 'start_here', arguments: {} } }),
  }));
  const orderedText = await ordered.text();
  assert.strictEqual(ordered.status, 200, orderedText);
  const orderedNotes = (JSON.parse(orderedText) as {
    result: { structuredContent: { notes: Array<{ id: string; visibility: string; teaser: string; body?: string }> } };
  }).result.structuredContent.notes;
  assert.deepStrictEqual(orderedNotes.map((card) => card.id), ['seed-supporter', 'featured-seed', 'recent-public']);
  assert.ok(orderedNotes.some((card) => card.visibility === 'public'));
  assert.ok(orderedNotes.some((card) => card.visibility === 'supporter' && card.teaser.includes('A public supporter teaser.')));
  assert.strictEqual(orderedText.includes('SECRET-SUPPORTER-BODY'), false);
  for (const card of orderedNotes) {
    assert.ok(card.visibility === 'public' || card.visibility === 'supporter');
    assert.strictEqual('body' in card, false);
  }

  const refreshNode = new TenantNodeDO({
    blockConcurrencyWhile: async (fn) => fn(),
    storage: { sql: cursorStorage('iterable'), deleteAll: async () => undefined },
  }, { now: () => NOW, INGEST_BEARER: 'ingest-test-token' });
  assert.strictEqual((await refreshNode.fetch(new Request('https://tenant.internal/internal/usage'))).status, 200);
  const refreshNote = {
    id: 'refresh-seed',
    title: 'Refresh seed note',
    body: 'Same content on both ingests.',
    tags: 'seed',
    visibility: 'public',
    updatedAt: '2026-11-01T00:00:00.000Z',
  };
  async function ingestRefresh(notes: Array<Record<string, string>>): Promise<{ written: Array<{ skipped: boolean; id: string }> }> {
    const response = await refreshNode.fetch(new Request('https://tenant.internal/api/ingest', {
      method: 'POST',
      headers: { authorization: 'Bearer ingest-test-token', 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'pennant-hoist', notes }),
    }));
    const text = await response.text();
    assert.strictEqual(response.status, 200, text);
    return JSON.parse(text) as { written: Array<{ skipped: boolean; id: string }> };
  }
  const staleIngest = await ingestRefresh([{ ...refreshNote, source: 'pennant-hoist' }]);
  assert.strictEqual(staleIngest.written[0]?.skipped, false);
  assert.strictEqual(refreshNode.readRow('refresh-seed')?.source, 'pennant-hoist');
  refreshNode.writeNote({
    id: 'newer-public',
    title: 'Newer public note',
    body: 'A later public note that follows until the stored source is seed.',
    tags: 'public',
    visibility: 'public',
    source: 'social',
    updatedAt: '2026-12-12T00:00:00.000Z',
  });
  assert.strictEqual(refreshNode.listCards()[0]?.id, 'newer-public');
  const seedIngest = await ingestRefresh([{ ...refreshNote, source: 'seed' }]);
  assert.strictEqual(seedIngest.written[0]?.skipped, false);
  assert.strictEqual(seedIngest.written[0]?.id, 'refresh-seed');
  assert.strictEqual(refreshNode.readRow('refresh-seed')?.source, 'seed');
  assert.strictEqual(refreshNode.listCards()[0]?.id, 'refresh-seed');
  const refreshStart = await refreshNode.fetch(new Request('https://tenant.internal/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-pennant-handle': 'alanwoodyard' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'refresh', method: 'tools/call', params: { name: 'start_here', arguments: {} } }),
  }));
  const refreshText = await refreshStart.text();
  assert.strictEqual(refreshStart.status, 200, refreshText);
  const refreshNotes = (JSON.parse(refreshText) as {
    result: { structuredContent: { notes: Array<{ id: string }> } };
  }).result.structuredContent.notes;
  assert.strictEqual(refreshNotes[0]?.id, 'refresh-seed');
  assert.deepStrictEqual(refreshNode.listCards().map((card) => card.id), ['refresh-seed', 'newer-public']);

  const found = await mcp('203.0.113.92', 'tools/call', { name: 'search', arguments: { query: 'vault' } });
  assert.strictEqual(found.status, 200, found.text);
  assert.ok(found.text.includes('Architect Vault'), found.text);
  assert.strictEqual(found.text.includes('VAULT-PAID-BODY'), false);

  async function postRoot(ip: string, raw: string): Promise<{ status: number; text: string }> {
    const response = await handleFetch(new Request('https://mcp.alanwoodyard.com/', {
      method: 'POST',
      headers: {
        host: 'mcp.alanwoodyard.com',
        'content-type': 'application/json',
        accept: 'application/json',
        'cf-connecting-ip': ip,
      },
      body: raw,
    }), env);
    return { status: response.status, text: await response.text() };
  }

  const rootInitRaw = JSON.stringify({ jsonrpc: '2.0', id: 'root-init', method: 'initialize', params: {} });
  const rootInit = await postRoot('203.0.113.94', rootInitRaw);
  assert.strictEqual(rootInit.status, 200, rootInit.text);
  assert.ok(rootInit.text.includes('"protocolVersion":"2025-06-18"'), rootInit.text);
  assert.ok(rootInit.text.includes('Layline Digital'), rootInit.text);

  const rootStartRaw = JSON.stringify({
    jsonrpc: '2.0',
    id: 'root-start',
    method: 'tools/call',
    params: { name: 'start_here', arguments: {} },
  });
  const rootStart = await postRoot('203.0.113.95', rootStartRaw);
  assert.strictEqual(rootStart.status, 200, rootStart.text);
  assert.ok(rootStart.text.includes('Alan Woodyard'), rootStart.text);
  assert.ok(rootStart.text.includes('Architect Vault'), rootStart.text);
  assert.strictEqual(rootStart.text.includes('VAULT-PAID-BODY'), false);

  const rootSearchRaw = JSON.stringify({
    jsonrpc: '2.0',
    id: 'root-search',
    method: 'tools/call',
    params: { name: 'search', arguments: { query: 'vault' } },
  });
  const rootSearch = await postRoot('203.0.113.96', rootSearchRaw);
  assert.strictEqual(rootSearch.status, 200, rootSearch.text);
  assert.ok(rootSearch.text.includes('Architect Vault'), rootSearch.text);
  assert.strictEqual(rootSearch.text.includes('VAULT-PAID-BODY'), false);

  const gate = sqlByHandle.get('alanwoodyard');
  assert.ok(gate);
  gate.exec = () => {
    throw new Error('tenant node exploded');
  };
  const failed = await mcp('203.0.113.93', 'tools/call', { name: 'start_here', arguments: {} });
  assert.strictEqual(failed.status, 400, failed.text);
  const failedBody = JSON.parse(failed.text) as { ok: boolean; error: string; detail: string };
  assert.strictEqual(failedBody.ok, false);
  assert.strictEqual(failedBody.error, 'request failed');
  assert.strictEqual(failedBody.detail, 'tenant node exploded');

  const sample = {
    id: 'utf8-length',
    title: 'Café',
    body: 'A public note with 🛰️ and café.',
    tags: 'proof',
    visibility: 'public' as const,
    source: 'test',
    updatedAt: '2026-12-13T15:00:00.000Z',
  };
  const teaser = buildTeaser({ body: sample.body });
  const expectedBytes = Buffer.byteLength([sample.title, sample.body, sample.tags, teaser.teaser, teaser.headings].join('\n'), 'utf8');
  for (const shape of ['iterable', 'toArray'] as const) {
    const node = new TenantNodeDO({
      blockConcurrencyWhile: async (fn) => fn(),
      storage: { sql: cursorStorage(shape), deleteAll: async () => undefined },
    }, { now: () => NOW });
    assert.strictEqual((await node.fetch(new Request('https://tenant.internal/internal/usage'))).status, 200, shape);
    const written = node.writeNote(sample);
    assert.strictEqual(written.skipped, false, shape);
    assert.strictEqual(written.id, 'utf8-length', shape);
    const usage = await (await node.fetch(new Request('https://tenant.internal/internal/usage'))).json() as { bytes: number };
    assert.strictEqual(usage.bytes, expectedBytes, shape);
    assert.strictEqual(node.listCards()[0]?.title, 'Café', shape);
  }

  const landing = fs.readFileSync(path.join(root, 'sites/pennant-landing/index.html'), 'utf8');
  const distLanding = fs.readFileSync(path.join(root, 'sites/pennant-landing/dist/index.html'), 'utf8');
  const pricing = fs.readFileSync(path.join(root, 'sites/pennant-landing/mcp/index.html'), 'utf8');
  const distPricing = fs.readFileSync(path.join(root, 'sites/pennant-landing/dist/mcp/index.html'), 'utf8');
  assert.ok(landing.includes('href="/mcp"'));
  assert.ok(distLanding.includes('href="/mcp"'));
  assert.ok(landing.includes('Studio ($49/yr)'));
  assert.ok(landing.includes('Agency ($149/yr, 5 seats)'));
  assert.strictEqual(rootBlock(pricing), rootBlock(landing));
  assert.strictEqual(pricing, distPricing);
  for (const page of [pricing, distPricing]) {
    assert.ok(page.includes('content="Alan Woodyard"'));
    assert.ok(page.includes('Layline Digital'));
    assert.ok(page.includes('https://mcp.alanwoodyard.com'));
    assert.ok(page.includes('no free hosted node'));
    assert.ok(page.includes('HOIST FREE'));
    assert.ok(page.includes('$0'));
    assert.ok(page.includes('$49/yr'));
    assert.ok(page.includes('$149/yr'));
    assert.ok(page.includes('$9/mo or $89/yr'));
    assert.ok(page.includes('$24/mo or $229/yr'));
    assert.ok(page.includes('$12/mo or $119/yr'));
    assert.ok(page.includes('$29/mo or $299/yr'));
    assert.ok(page.includes('Stripe Connect fee 8%'));
    assert.ok(page.includes('Lightning and L402 fee 0%'));
    assert.ok(page.includes('5 nodes'));
    assert.ok(page.includes('Fee 4%'));
    assert.strictEqual(page.includes('\u2014'), false);
    assert.strictEqual(page.includes(['pages', '.dev'].join('')), false);
  }

  const bust = cachedTenantEnv();
  const startHereBody = JSON.stringify({
    jsonrpc: '2.0',
    id: 'empty-start',
    method: 'tools/call',
    params: { name: 'start_here', arguments: {} },
  });
  const emptyStart = await handleFetch(new Request('https://mcp.alanwoodyard.com/mcp', {
    method: 'POST',
    headers: {
      host: 'mcp.alanwoodyard.com',
      'content-type': 'application/json',
      accept: 'application/json',
      'cf-connecting-ip': '203.0.113.120',
    },
    body: startHereBody,
  }), bust.env);
  const emptyText = await emptyStart.text();
  assert.strictEqual(emptyStart.status, 200, emptyText);
  const emptyNotes = (JSON.parse(emptyText) as {
    result: { structuredContent: { notes: unknown[] } };
  }).result.structuredContent.notes;
  assert.deepStrictEqual(emptyNotes, []);
  const cacheKey = 'https://mcp.alanwoodyard.com/__cache/start_here';
  const cachedEmpty = bust.cache.rows.get(cacheKey);
  assert.ok(cachedEmpty);
  assert.ok(cachedEmpty.body.includes('"notes":[]'));

  const ingested = await handleFetch(new Request('https://mcp.alanwoodyard.com/api/ingest', {
    method: 'POST',
    headers: {
      host: 'mcp.alanwoodyard.com',
      authorization: 'Bearer ingest-test-token',
      'content-type': 'application/json',
      'cf-connecting-ip': '203.0.113.121',
    },
    body: JSON.stringify({
      source: 'pennant-hoist',
      handle: 'alanwoodyard',
      notes: [{
        id: 'fresh-public-note',
        title: 'Fresh public note',
        body: 'A public note written after the empty cache.',
        tags: 'public',
        visibility: 'public',
      }],
    }),
  }), bust.env);
  assert.strictEqual(ingested.status, 200, await ingested.text());
  assert.strictEqual(bust.cache.rows.has(cacheKey), false);

  const freshStart = await handleFetch(new Request('https://mcp.alanwoodyard.com/mcp', {
    method: 'POST',
    headers: {
      host: 'mcp.alanwoodyard.com',
      'content-type': 'application/json',
      accept: 'application/json',
      'cf-connecting-ip': '203.0.113.122',
    },
    body: startHereBody,
  }), bust.env);
  const freshText = await freshStart.text();
  assert.strictEqual(freshStart.status, 200, freshText);
  const freshNotes = (JSON.parse(freshText) as {
    result: { structuredContent: { notes: Array<{ id: string }> } };
  }).result.structuredContent.notes;
  assert.ok(freshNotes.some((card) => card.id === 'fresh-public-note'), freshText);
  assert.strictEqual(freshText.includes('"notes":[]'), false);

  console.log('[+] Pennant MCP tenant zero passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
