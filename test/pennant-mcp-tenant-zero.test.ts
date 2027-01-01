/**
 * Tenant #0 corpus, tools, and the MCP pricing page.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { encodeSupporterToken, signSupporter, type SupporterClaims } from '../workers/pennant-mcp/src/ed25519.ts';
import { renderShowpiece } from '../workers/pennant-mcp/src/html-showpiece.ts';
import {
  CapabilityGrantError,
  TenantNodeDO,
  createSqlStorage,
  type SqlStorage,
} from '../workers/pennant-mcp/src/durable-object.ts';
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
  const lockedResponse = await handleFetch(new Request('https://mcp.alanwoodyard.com/mcp', {
    method: 'POST',
    headers: { host: 'mcp.alanwoodyard.com', 'content-type': 'application/json', accept: 'application/json', 'cf-connecting-ip': '203.0.113.84' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'locked', method: 'tools/call', params: { name: 'read_note', arguments: { id: 'architect-vault' } } }),
  }), env);
  const locked = await lockedResponse.text();
  assert.strictEqual(lockedResponse.status, 200, locked);
  assert.ok((lockedResponse.headers.get('www-authenticate') || '').startsWith('L402 '));
  assert.strictEqual(locked.includes('VAULT-PAID-BODY'), false);
  assert.strictEqual(locked.includes('The paid section lists the vault map'), false);
  assert.strictEqual(locked.includes('Office hours sit with the supporter key'), false);
  assert.ok(locked.includes('https://pennant.laylinedigital.com/support/alanwoodyard'));
  assert.ok(locked.includes('The public teaser stops here'));
  const lockedCard = (JSON.parse(locked) as {
    result: { structuredContent: { teaser: string; outline: string[]; supportUrl: string; l402: string; locked: boolean; body?: string } };
  }).result.structuredContent;
  assert.strictEqual(lockedCard.locked, true);
  assert.strictEqual('body' in lockedCard, false);
  assert.strictEqual(lockedCard.supportUrl, 'https://pennant.laylinedigital.com/support/alanwoodyard');
  assert.ok(lockedCard.l402.startsWith('L402 '));
  assert.ok(lockedCard.outline.includes('# Architect Vault'));
  assert.ok(lockedCard.outline.includes('## Map'));
  assert.ok(lockedCard.outline.includes('## Hours'));
  assert.strictEqual(lockedCard.teaser.includes('VAULT-PAID-BODY'), false);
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
  assert.ok(initialized.text.includes('"protocolVersion":"2026-07-28"'), initialized.text);
  const compatInit = await mcp('203.0.113.90', 'initialize', { protocolVersion: '2025-06-18' });
  assert.strictEqual(compatInit.status, 200, compatInit.text);
  assert.ok(compatInit.text.includes('"protocolVersion":"2025-06-18"'), compatInit.text);
  assert.ok(initialized.text.includes('Layline Digital'), initialized.text);
  assert.ok(initialized.text.includes('"version":"0.4.0"'), initialized.text);
  assert.strictEqual(initialized.text.includes('"version":"0.1.0"'), false, initialized.text);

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
  assert.ok(rootInit.text.includes('"protocolVersion":"2026-07-28"'), rootInit.text);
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

  // SEP-1865 ui:// citation card and progressive-disclosure SKILL.md via resources/list & resources/read
  const resListText = await mcp('203.0.113.143', 'resources/list');
  assert.strictEqual(resListText.status, 200, resListText.text);
  assert.ok(resListText.text.includes('pennant://alanwoodyard/SKILL.md'), resListText.text);
  assert.ok(resListText.text.includes('ui://pennant/alanwoodyard/citation-card'), resListText.text);
  assert.ok(resListText.text.includes('text/html;profile=mcp-app'), resListText.text);

  const skillRead = await mcp('203.0.113.144', 'resources/read', { uri: 'pennant://alanwoodyard/SKILL.md' });
  assert.strictEqual(skillRead.status, 200, skillRead.text);
  assert.ok(skillRead.text.includes('disclosure: progressive'), skillRead.text);
  assert.ok(skillRead.text.includes('protocol: 2026-07-28'), skillRead.text);

  const uiRead = await mcp('203.0.113.145', 'resources/read', { uri: 'ui://pennant/alanwoodyard/citation-card' });
  assert.strictEqual(uiRead.status, 200, uiRead.text);
  assert.ok(uiRead.text.includes('text/html;profile=mcp-app'), uiRead.text);
  assert.ok(uiRead.text.includes('text/plain'), uiRead.text);
  assert.ok(uiRead.text.includes('textContent'), uiRead.text);

  // 20-query FTS5 baseline assertions on tenant zero
  const baselineQueries = [
    'worktree',
    'sqlite',
    'github',
    'bosun',
    'layline',
    'outrigger',
    'pennant',
    'fixdiyai',
    'ap-multitool',
    'workflow',
    'adr',
    'hash',
    'teaser',
    'vault',
    'demos',
    'dispatch',
    'shipping',
    'brands',
    'nugget',
    'social',
  ];
  assert.strictEqual(baselineQueries.length, 20);
  for (const query of baselineQueries) {
    const resText = await tool('search', { query });
    const parsed = JSON.parse(resText) as {
      result: { structuredContent: { notes: Array<{ id: string; title: string; body?: string }> } };
    };
    const notes = parsed.result.structuredContent.notes;
    assert.ok(notes.length >= 1 && notes.length <= 20, `baseline query "${query}" returned ${notes.length}`);
    for (const card of notes) {
      assert.strictEqual('body' in card, false, `body leaked for ${query}`);
    }
    assert.strictEqual(resText.includes('VAULT-PAID-BODY'), false, query);
    assert.strictEqual(resText.toLowerCase().includes('meridian'), false, query);
    assert.strictEqual(resText.toLowerCase().includes('alanwoodyard.photo'), false, query);
    assert.strictEqual(resText.toLowerCase().includes('seewhatsticks.store'), false, query);
  }
  for (const excludedQuery of ['meridian', 'alanwoodyard.photo', 'seewhatsticks.store']) {
    const resText = await tool('search', { query: excludedQuery });
    const parsed = JSON.parse(resText) as {
      result: { structuredContent: { notes: unknown[] } };
    };
    assert.strictEqual(parsed.result.structuredContent.notes.length, 0, excludedQuery);
  }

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
  for (const rel of [
    'sites/pennant-landing/og-image.png',
    'sites/pennant-landing/dist/og-image.png',
    'sites/pennant-landing/mcp/og-image.png',
    'sites/pennant-landing/dist/mcp/og-image.png',
  ]) {
    const bytes = fs.readFileSync(path.join(root, rel));
    assert.strictEqual(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', rel);
    assert.strictEqual(bytes.readUInt32BE(16), 1200, rel);
    assert.strictEqual(bytes.readUInt32BE(20), 630, rel);
  }
  assert.ok(landing.includes('href="/mcp"'));
  assert.ok(distLanding.includes('href="/mcp"'));
  assert.ok(landing.includes('Studio ($49/yr)'));
  assert.ok(landing.includes('Agency ($149/yr, 5 seats)'));
  assert.strictEqual(rootBlock(pricing), rootBlock(landing));
  assert.strictEqual(pricing, distPricing);
  for (const page of [pricing, distPricing]) {
    assert.ok(page.includes('content="Layline Digital"'));
    assert.ok(page.includes('Layline Digital'));
    assert.strictEqual(page.includes('Alan Woodyard'), false, 'mcp page must not name Alan Woodyard');
    assert.ok(page.includes('https://mcp.laylinedigital.com'));
    assert.ok(page.includes('OPEN mcp.laylinedigital.com'));
    assert.ok(page.includes('no free hosted node'));
    assert.strictEqual(page.includes('HOIST STANDALONE'), false);
    assert.strictEqual(page.includes('app.pennant.laylinedigital.com'), false);
    assert.ok(page.includes('SEPARATE PRODUCT'));
    assert.ok(page.indexOf('id="pricing">HOSTED MCP') < page.indexOf('SEPARATE PRODUCT'));
    assert.strictEqual((page.match(/href="\/"/g) || []).length, 1, 'mcp page must have a single cross-link to /');
    assert.ok(page.includes('Pennant Social is the local broadcast deck and scheduler'));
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
    assert.strictEqual(page.includes('\u2013'), false);
    assert.ok(page.includes('<meta property="og:image" content="https://pennant.laylinedigital.com/og-image.png" />'));
    assert.ok(page.includes('<meta property="og:image:type" content="image/png" />'));
    assert.ok(page.includes('<meta property="og:image:width" content="1200" />'));
    assert.ok(page.includes('<meta property="og:image:height" content="630" />'));
    assert.ok(page.includes('<meta property="og:image:alt" content="Pennant MCP hosted tenant nodes by Layline Digital" />'));
    assert.ok(page.includes('<meta name="twitter:image" content="https://pennant.laylinedigital.com/og-image.png" />'));
    assert.strictEqual(page.includes(['pages', '.dev'].join('')), false);
    const skus = [
      ['mcp-solo-month', 'mcp-solo', 'month', 'Checkout $9/mo'],
      ['mcp-solo-year', 'mcp-solo', 'year', 'Checkout $89/yr'],
      ['mcp-network-month', 'mcp-network', 'month', 'Checkout $24/mo'],
      ['mcp-network-year', 'mcp-network', 'year', 'Checkout $229/yr'],
      ['pennant-full-mast-month', 'pennant-full-mast', 'month', 'Checkout $12/mo'],
      ['pennant-full-mast-year', 'pennant-full-mast', 'year', 'Checkout $119/yr'],
      ['pennant-fleet-month', 'pennant-fleet', 'month', 'Checkout $29/mo'],
      ['pennant-fleet-year', 'pennant-fleet', 'year', 'Checkout $299/yr'],
    ];
    for (const [sku, tier, interval, label] of skus) {
      assert.ok(page.includes(`data-sku="${sku}"`), sku);
      assert.ok(page.includes(`data-checkout-tier="${tier}"`), tier);
      assert.ok(page.includes(`data-interval="${interval}"`), interval);
      assert.ok(page.includes(`id="checkout-${sku}"`), sku);
      assert.ok(page.includes('href="#pricing"'), sku);
      assert.ok(page.includes(label), label);
    }
    assert.ok(page.includes('id="onboard-handle"'));
    assert.ok(page.includes('id="source-a-kind"'));
    assert.ok(page.includes('id="source-b-kind"'));
    assert.ok(page.includes('Bluesky @handle'));
    assert.ok(page.includes('RSS or Substack'));
    assert.ok(page.includes('GitHub'));
    assert.ok(page.includes('Markdown .zip'));
    assert.ok(page.includes('id="mcp-endpoint"'));
    assert.ok(page.includes('id="ingest-token"'));
    assert.ok(page.includes('id="test-start-here"'));
    assert.ok(page.includes('id="test-search"'));
    assert.ok(page.includes('.pennant.laylinedigital.com'));
    assert.ok(page.includes('No free hosted node. Checkout a plan or paste a Supporter Key.'));
    assert.ok(page.includes('data-unlock-tier="mcp-solo"'));
    assert.ok(page.includes('data-unlock-tier="pennant-fleet"'));
    assert.strictEqual(page.includes(['7sY00jdseffe9Z978C8AE', '01'].join('')), false);
    assert.strictEqual(page.includes('STRIPE_CHECKOUT'), false);
    assert.strictEqual(page.includes('buy.stripe.com'), false);
    assert.ok(page.includes('id="pricing"'));
    assert.ok(page.includes('id="checkout-error"'));
    assert.ok(page.includes("fetch('/mcp/checkout'"));
    assert.ok(page.includes('window.location.assign(url)'));
    assert.ok(page.includes("setCheckoutError('Checkout could not start. Try again or paste a Supporter Key.')"));
    assert.strictEqual(page.includes("fetch('/checkout'"), false);
    assert.strictEqual(page.includes("fetch('/api/checkout'"), false);
    assert.strictEqual(page.includes("fetch('/api/license'"), false);
    assert.strictEqual(page.includes('pennant.laylinedigital.com/mcp'), true);
  }
  const deadCheckoutId = ['7sY00jdseffe9Z978C8AE', '01'].join('');
  const landingRedirects = fs.readFileSync(path.join(root, 'sites/pennant-landing/_redirects'), 'utf8');
  const distRedirects = fs.readFileSync(path.join(root, 'sites/pennant-landing/dist/_redirects'), 'utf8');
  const checkoutFn = fs.readFileSync(path.join(root, 'sites/pennant-landing/functions/mcp/checkout.js'), 'utf8');
  for (const redirects of [landingRedirects, distRedirects]) {
    assert.strictEqual(redirects.includes(deadCheckoutId), false);
    assert.strictEqual(redirects.includes('/mcp/checkout'), false);
    assert.strictEqual(redirects.includes('/buy                     /mcp/#pricing 302'), false);
    assert.ok(redirects.includes('/pro                     /buy?tier=pennant-studio 302'));
    assert.ok(redirects.includes('/checkout                /buy?tier=pennant-studio 302'));
  }
  assert.strictEqual(checkoutFn.includes(deadCheckoutId), false);
  assert.strictEqual(checkoutFn.includes('STRIPE_CHECKOUT'), false);
  assert.ok(checkoutFn.includes("jsonError(503, 'checkout_unavailable')"));
  assert.strictEqual(landing.includes(deadCheckoutId), false);
  assert.strictEqual(distLanding.includes(deadCheckoutId), false);
  assert.ok(landing.includes('href="/buy?tier=pennant-studio"'));
  assert.ok(landing.includes('href="/buy?tier=pennant-agency"'));
  assert.ok(distLanding.includes('href="/buy?tier=pennant-studio"'));
  assert.ok(distLanding.includes('href="/buy?tier=pennant-agency"'));
  assert.strictEqual(landing.includes('href="/mcp/#pricing"'), false);
  assert.strictEqual(distLanding.includes('href="/mcp/#pricing"'), false);

  const landingRoot = path.join(root, 'sites/pennant-landing');
  const textExts = new Set(['.html', '.js', '.mjs', '.cjs', '.ts', '.css', '.json', '.md', '.txt', '.xml', '.toml']);
  function walkLandingFiles(dir: string): string[] {
    const out: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walkLandingFiles(full));
      else if (entry.isFile() && textExts.has(path.extname(entry.name).toLowerCase())) out.push(full);
    }
    return out;
  }
  for (const file of walkLandingFiles(landingRoot)) {
    const content = fs.readFileSync(file, 'utf8');
    assert.strictEqual(
      content.toLowerCase().includes('root page still sells'),
      false,
      `stale copy found in ${path.relative(root, file)}`,
    );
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

  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const supporter: SupporterClaims = {
    key: 'supporter-launch',
    email: 'reader@example.com',
    handle: 'alanwoodyard',
    expiresAt: '2027-01-01T00:00:00.000Z',
    noteId: '*',
  };
  const supporterToken = encodeSupporterToken(supporter, signSupporter(supporter, privatePem));
  const launch = cachedTenantEnv();
  launch.env.SUPPORTER_PUBKEY = publicPem;
  const seeded = await handleFetch(new Request('https://mcp.alanwoodyard.com/api/ingest', {
    method: 'POST',
    headers: {
      host: 'mcp.alanwoodyard.com',
      authorization: 'Bearer ingest-test-token',
      'content-type': 'application/json',
      'cf-connecting-ip': '203.0.113.150',
    },
    body: JSON.stringify({ source: 'pennant-hoist', handle: 'alanwoodyard', notes: seed }),
  }), launch.env);
  assert.strictEqual(seeded.status, 200, await seeded.text());
  async function launchTool(name: string, args: Record<string, unknown>, ip: string): Promise<string> {
    const response = await handleFetch(new Request('https://mcp.alanwoodyard.com/mcp', {
      method: 'POST',
      headers: {
        host: 'mcp.alanwoodyard.com',
        'content-type': 'application/json',
        accept: 'application/json',
        'cf-connecting-ip': ip,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: name, method: 'tools/call', params: { name, arguments: args } }),
    }), launch.env);
    const text = await response.text();
    assert.strictEqual(response.status, 200, text);
    return text;
  }
  const paired = await launchTool('pair', { key: supporterToken }, '203.0.113.151');
  assert.ok(paired.includes('"unlocked":true'), paired);
  assert.strictEqual(paired.includes('VAULT-PAID-BODY'), false);
  const viaPair = await launchTool('read_note', { id: 'architect-vault', pair: supporterToken }, '203.0.113.152');
  assert.ok(viaPair.includes('VAULT-PAID-BODY'), viaPair);
  const viaBearer = await handleFetch(new Request('https://mcp.alanwoodyard.com/mcp', {
    method: 'POST',
    headers: {
      host: 'mcp.alanwoodyard.com',
      'content-type': 'application/json',
      accept: 'application/json',
      authorization: `Bearer ${supporterToken}`,
      'cf-connecting-ip': '203.0.113.130',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'bearer', method: 'tools/call', params: { name: 'read_note', arguments: { id: 'architect-vault' } } }),
  }), launch.env);
  const bearerText = await viaBearer.text();
  assert.strictEqual(viaBearer.status, 200, bearerText);
  assert.ok(bearerText.includes('VAULT-PAID-BODY'), bearerText);
  const rejected = await launchTool('read_note', { id: 'architect-vault', pair: 'v1.not-a-real-key' }, '203.0.113.153');
  assert.strictEqual(rejected.includes('VAULT-PAID-BODY'), false);

  const showpiece = renderShowpiece('https://mcp.alanwoodyard.com');
  assert.ok(showpiece.includes('https://mcp.alanwoodyard.com'));
  assert.ok(showpiece.includes('mcpServers'));
  assert.ok(showpiece.includes('Claude and Cursor'));
  assert.ok(showpiece.includes('Layline Digital'));
  assert.strictEqual(showpiece.includes('Alan Woodyard'), false);
  assert.strictEqual(showpiece.toLowerCase().includes('meridian'), false);
  assert.strictEqual(showpiece.includes('console.'), false);
  assert.strictEqual(showpiece.includes('\u2014'), false);
  const shown = await handleFetch(new Request('https://mcp.alanwoodyard.com/', {
    headers: { host: 'mcp.alanwoodyard.com', accept: 'text/html', 'cf-connecting-ip': '203.0.113.131' },
  }), launch.env);
  const shownText = await shown.text();
  assert.strictEqual(shown.status, 200, shownText);
  assert.ok(shownText.includes('id="endpoint"'));
  assert.ok(shownText.includes('id="mcp-config"'));

  const badWait = await handleFetch(new Request('https://mcp.alanwoodyard.com/api/waitlist', {
    method: 'POST',
    headers: { host: 'mcp.alanwoodyard.com', 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.132' },
    body: JSON.stringify({ email: 'not-an-email' }),
  }), launch.env);
  assert.strictEqual(badWait.status, 400);
  const joinedWait = await handleFetch(new Request('https://mcp.alanwoodyard.com/api/waitlist', {
    method: 'POST',
    headers: { host: 'mcp.alanwoodyard.com', 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.133' },
    body: JSON.stringify({ email: 'reader@example.com', company: '' }),
  }), launch.env);
  const joinedWaitText = await joinedWait.text();
  assert.strictEqual(joinedWait.status, 200, joinedWaitText);
  assert.ok(joinedWaitText.includes('"ok":true'));
  const againWait = await handleFetch(new Request('https://mcp.alanwoodyard.com/api/waitlist', {
    method: 'POST',
    headers: { host: 'mcp.alanwoodyard.com', 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.134' },
    body: JSON.stringify({ email: 'reader@example.com' }),
  }), launch.env);
  assert.ok((await againWait.text()).includes('alreadySubscribed'));
  const honey = await handleFetch(new Request('https://mcp.alanwoodyard.com/api/waitlist', {
    method: 'POST',
    headers: { host: 'mcp.alanwoodyard.com', 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.135' },
    body: JSON.stringify({ email: 'other@example.com', company: 'spam' }),
  }), launch.env);
  assert.strictEqual(honey.status, 400);

  const left = await handleFetch(new Request('https://mcp.alanwoodyard.com/mcp', {
    method: 'POST',
    headers: { host: 'mcp.alanwoodyard.com', 'content-type': 'application/json', accept: 'application/json', 'cf-connecting-ip': '203.0.113.136' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 'leave',
      method: 'tools/call',
      params: { name: 'leave_note', arguments: { author: 'Reader', body: 'Hello from the showpiece', pairingCode: '' } },
    }),
  }), launch.env);
  const leftText = await left.text();
  assert.strictEqual(left.status, 200, leftText);
  assert.ok(leftText.includes('pairing code or Turnstile token required'), leftText);

  const freeNode = await handleFetch(new Request('https://ada.pennant.laylinedigital.com/api/onboard', {
    method: 'POST',
    headers: { host: 'ada.pennant.laylinedigital.com', 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.137' },
    body: JSON.stringify({
      sources: [
        { kind: 'bluesky', handle: '@ada.bsky.social' },
        { kind: 'rss', url: 'https://example.substack.com/feed' },
      ],
    }),
  }), launch.env);
  const freeText = await freeNode.text();
  assert.strictEqual(freeNode.status, 402, freeText);
  assert.ok(freeText.includes('no free hosted node'), freeText);

  const adaKey: SupporterClaims = {
    key: 'ada-launch',
    email: 'ada@example.com',
    handle: 'ada',
    expiresAt: '2027-01-01T00:00:00.000Z',
    noteId: '*',
  };
  const adaToken = encodeSupporterToken(adaKey, signSupporter(adaKey, privatePem));
  launch.env.fetchImpl = async (input) => {
    const url = String(input);
    if (url.includes('public.api.bsky.app')) {
      return new Response(JSON.stringify({ feed: [{ post: { uri: 'at://did/post/ada', record: { text: 'BLUESKYWORD from Ada', createdAt: '2026-12-01T00:00:00.000Z' } } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.includes('substack.com')) {
      return new Response('<rss><channel><link>https://example.substack.com/feed</link><item><title>SUBSTACKWORD letter</title><description>A public letter</description></item></channel></rss>', { status: 200, headers: { 'content-type': 'application/xml' } });
    }
    return new Response('missing', { status: 404, headers: { 'content-type': 'text/plain' } });
  };
  const openedNode = await handleFetch(new Request('https://ada.pennant.laylinedigital.com/api/onboard', {
    method: 'POST',
    headers: {
      host: 'ada.pennant.laylinedigital.com',
      'content-type': 'application/json',
      authorization: `Bearer ${adaToken}`,
      'cf-connecting-ip': '203.0.113.138',
    },
    body: JSON.stringify({
      sources: [
        { kind: 'bluesky', handle: '@ada.bsky.social' },
        { kind: 'rss', url: 'https://example.substack.com/feed' },
      ],
    }),
  }), launch.env);
  const openedNodeText = await openedNode.text();
  assert.strictEqual(openedNode.status, 200, openedNodeText);
  const openedNodeJson = JSON.parse(openedNodeText) as { endpoint: string; ingestToken: string; ran: string[] };
  assert.strictEqual(openedNodeJson.endpoint, 'https://ada.pennant.laylinedigital.com/mcp');
  assert.ok(openedNodeJson.ingestToken.length >= 32);
  assert.ok(openedNodeJson.ran.includes('bluesky'));
  assert.ok(openedNodeJson.ran.includes('rss'));
  const adaStart = await handleFetch(new Request('https://ada.pennant.laylinedigital.com/mcp', {
    method: 'POST',
    headers: { host: 'ada.pennant.laylinedigital.com', 'content-type': 'application/json', accept: 'application/json', 'cf-connecting-ip': '203.0.113.139' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'ada-start', method: 'tools/call', params: { name: 'start_here', arguments: {} } }),
  }), launch.env);
  const adaStartText = await adaStart.text();
  assert.strictEqual(adaStart.status, 200, adaStartText);
  assert.ok(adaStartText.includes('BLUESKYWORD'), adaStartText);
  assert.ok(adaStartText.includes('SUBSTACKWORD'), adaStartText);
  const adaSearch = await handleFetch(new Request('https://ada.pennant.laylinedigital.com/mcp', {
    method: 'POST',
    headers: { host: 'ada.pennant.laylinedigital.com', 'content-type': 'application/json', accept: 'application/json', 'cf-connecting-ip': '203.0.113.141' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'ada-search', method: 'tools/call', params: { name: 'search', arguments: { query: 'BLUESKYWORD' } } }),
  }), launch.env);
  const adaSearchText = await adaSearch.text();
  assert.ok(adaSearchText.includes('BLUESKYWORD'), adaSearchText);
  assert.strictEqual(adaSearchText.includes('VAULT-PAID-BODY'), false);
  const tokenIngest = await handleFetch(new Request('https://ada.pennant.laylinedigital.com/api/ingest', {
    method: 'POST',
    headers: {
      host: 'ada.pennant.laylinedigital.com',
      authorization: `Bearer ${openedNodeJson.ingestToken}`,
      'content-type': 'application/json',
      'cf-connecting-ip': '203.0.113.142',
    },
    body: JSON.stringify({
      source: 'pennant-hoist',
      notes: [{ id: 'after-token', title: 'After token', body: 'TOKENWORD landed after the issued ingest token.', visibility: 'public' }],
    }),
  }), launch.env);
  assert.strictEqual(tokenIngest.status, 200, await tokenIngest.text());

  // Tenant #0 write isolation + DO-persisted grant revocation without mutating state on rejection
  const tzWriteReject = await handleFetch(new Request('https://mcp.alanwoodyard.com/mcp', {
    method: 'POST',
    headers: { host: 'mcp.alanwoodyard.com', 'content-type': 'application/json', accept: 'application/json', 'cf-connecting-ip': '203.0.113.143' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 'tz-write-reject',
      method: 'tools/call',
      params: { name: 'vault_write', arguments: { vaultId: 'alan-private-vault', body: 'blocked' } },
    }),
  }), env);
  const tzWriteRejectJson = await tzWriteReject.json() as { error?: { code?: number; message?: string; data?: Record<string, unknown> } };
  assert.strictEqual(tzWriteReject.status, 200);
  assert.strictEqual(tzWriteRejectJson.error?.code, -32602);
  assert.strictEqual(tzWriteRejectJson.error?.data?.type, 'HostedWriteIsolationError');
  assert.ok(String(tzWriteRejectJson.error?.message || '').includes('outrigger-protocol v0.3.0'));
  assert.ok(String(tzWriteRejectJson.error?.message || '').includes('harbormaster'));

  const revokeDb = new DatabaseSync(':memory:');
  const revokeNode = new TenantNodeDO({
    blockConcurrencyWhile: async (fn) => fn(),
    storage: { sql: createSqlStorage(revokeDb), deleteAll: async () => undefined },
  }, { now: () => NOW });
  await revokeNode.fetch(new Request('https://tenant.internal/internal/usage', { headers: { 'x-pennant-handle': 'alanwoodyard' } }));
  const handoffGrant = {
    scope: 'private-vault:write',
    vaultId: 'alan-local-vault',
    issuer: 'harbormaster',
    issuedAt: new Date(NOW - 30_000).toISOString(),
    expiresAt: new Date(NOW + 300_000).toISOString(),
    revoked: false,
    nonce: 'tz-nonce-001',
    target: 'local',
  };
  assert.strictEqual(revokeNode.verifyHandoffGrant(handoffGrant).nonce, 'tz-nonce-001');
  revokeNode.revokeHandoffGrant(handoffGrant);
  const grantsBeforeReject = Number(revokeDb.prepare('SELECT COUNT(*) AS n FROM capability_grants').get()?.n || 0);
  const notesBeforeReject = Number(revokeDb.prepare('SELECT COUNT(*) AS n FROM notes').get()?.n || 0);
  assert.throws(
    () => revokeNode.verifyHandoffGrant(handoffGrant),
    (err: unknown) => err instanceof CapabilityGrantError && err.code === 'GRANT_REVOKED' && err.rpcCode === -32602,
  );
  assert.strictEqual(Number(revokeDb.prepare('SELECT COUNT(*) AS n FROM capability_grants').get()?.n || 0), grantsBeforeReject);
  assert.strictEqual(Number(revokeDb.prepare('SELECT COUNT(*) AS n FROM notes').get()?.n || 0), notesBeforeReject);

  console.log('[+] Pennant MCP tenant zero passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
