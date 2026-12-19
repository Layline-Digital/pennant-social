/**
 * Tenant #0 start_here titles, teasers, and attribution.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import assert from 'node:assert';
import { DatabaseSync } from 'node:sqlite';
import { TenantNodeDO, createSqlStorage } from '../src/durable-object.ts';
import { handleFetch, type EdgeCache, type EdgeKv, type McpEnv } from '../src/index.ts';
import { publicTeaser, publicTitle } from '../src/tenant-zero-tools.ts';

const TOKEN = 'ingest-test-token';
const NOW = Date.parse('2026-12-13T15:00:00.000Z');
const BANNED = 'sovereign';
const ISOLATED = ['M', 'eridian'].join('');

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
  readonly rows = new Map<string, { body: string; status: number; headers: [string, string][] }>();
  async match(request: Request): Promise<Response | undefined> {
    const found = this.rows.get(request.url);
    if (!found) return undefined;
    return new Response(found.body, { status: found.status, headers: found.headers });
  }
  async put(request: Request, response: Response): Promise<void> {
    this.rows.set(request.url, {
      body: await response.text(),
      status: response.status,
      headers: [...response.headers.entries()],
    });
  }
  async delete(request: Request): Promise<boolean> {
    return this.rows.delete(request.url);
  }
}

interface Slot {
  node: TenantNodeDO;
  db: DatabaseSync;
}

function harness(): { env: McpEnv; slots: Map<string, Slot>; cache: MemoryCache } {
  const slots = new Map<string, Slot>();
  const cache = new MemoryCache();
  const env = {
    MCP_EDGE_QUOTA: new MemoryKv(),
    EDGE_CACHE: cache,
    MCP_BACKUPS: { async put() { return undefined; } },
    INGEST_BEARER: TOKEN,
    now: () => NOW,
  } as McpEnv;
  env.TENANT_NODE = {
    idFromName(name: string) {
      return { name, toString: () => name };
    },
    get(id) {
      return {
        fetch: async (request: Request) => {
          const key = id.toString();
          let slot = slots.get(key);
          if (!slot) {
            const db = new DatabaseSync(':memory:');
            const node = new TenantNodeDO({
              blockConcurrencyWhile: async (fn) => fn(),
              storage: { sql: createSqlStorage(db), deleteAll: async () => undefined },
            }, env);
            slot = { node, db };
            slots.set(key, slot);
          }
          return slot.node.fetch(request);
        },
      };
    },
  };
  return { env, slots, cache };
}

function yeomanBody(id: string, heading: string): string {
  return [
    '---',
    `title: "${id} - ${heading}"`,
    'date: 2026-09-17',
    'blog: "02-yeoman"',
    'draft: false',
    'visibility: public',
    'tags:',
    '  - dispatch',
    '  - yeoman',
    '---',
    '',
    `# ${heading}`,
    '',
    `${heading} stays in the public Yeoman notes.`,
  ].join('\n');
}

async function main(): Promise<void> {
  console.log('[*] Testing tenant zero start_here titles and teasers...');

  assert.strictEqual(publicTitle('YMN-1001 - The Sovereign Contact Graph.md'), 'YMN-1001 - The Contact Graph');
  assert.strictEqual(publicTitle('YMN-1002 - Interaction Cadence and FIFO Decay.md'), 'YMN-1002 - Interaction Cadence and FIFO Decay');
  assert.strictEqual(publicTitle('YMN-1009 - Offline Conflict-Free Note Reconciliation.md'), 'YMN-1009 - Offline Conflict-Free Note Reconciliation');
  assert.strictEqual(
    publicTeaser('--- title: "YMN-1007 - Clinical and Provider Relations" date: 2026-09-17 blog: "02-yeoman" draft: false visibility: public tags: - dispatch - yeoman --- > Living Document Notice'),
    '> Living Document Notice',
  );

  const live = harness();
  const notes = [
    {
      id: 'YMN-1001 - The Sovereign Contact Graph',
      title: 'YMN-1001 - The Sovereign Contact Graph.md',
      body: yeomanBody('YMN-1001', 'The Sovereign Contact Graph'),
      source: 'vault',
    },
    {
      id: 'YMN-1002 - Interaction Cadence and FIFO Decay',
      title: 'YMN-1002 - Interaction Cadence and FIFO Decay.md',
      body: yeomanBody('YMN-1002', 'Interaction Cadence and FIFO Decay'),
      source: 'vault',
    },
    {
      id: 'YMN-1009 - Offline Conflict-Free Note Reconciliation',
      title: 'YMN-1009 - Offline Conflict-Free Note Reconciliation.md',
      body: yeomanBody('YMN-1009', 'Offline Conflict-Free Note Reconciliation'),
      source: 'vault',
    },
  ];

  const ingest = await handleFetch(new Request('https://mcp.alanwoodyard.com/api/ingest', {
    method: 'POST',
    headers: {
      host: 'mcp.alanwoodyard.com',
      authorization: `Bearer ${TOKEN}`,
      'content-type': 'application/json',
      'cf-connecting-ip': '203.0.113.80',
    },
    body: JSON.stringify({ source: 'pennant-hoist', handle: 'alanwoodyard', notes }),
  }), live.env);
  assert.strictEqual(ingest.status, 200, await ingest.text());

  const started = await handleFetch(new Request('https://mcp.alanwoodyard.com/mcp', {
    method: 'POST',
    headers: {
      host: 'mcp.alanwoodyard.com',
      'content-type': 'application/json',
      accept: 'application/json',
      'cf-connecting-ip': '203.0.113.91',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'start', method: 'tools/call', params: { name: 'start_here', arguments: {} } }),
  }), live.env);
  const startedText = await started.text();
  assert.strictEqual(started.status, 200, startedText);
  const payload = JSON.parse(startedText) as {
    result: { structuredContent: { author: string; notes: Array<{ id: string; title: string; teaser: string }> } };
  };
  assert.strictEqual(payload.result.structuredContent.author, 'Alan Woodyard');
  const cards = payload.result.structuredContent.notes;
  const byTitle = new Map(cards.map((card) => [card.title, card]));
  assert.ok(byTitle.has('YMN-1001 - The Contact Graph'), startedText);
  assert.ok(byTitle.has('YMN-1002 - Interaction Cadence and FIFO Decay'), startedText);
  assert.ok(byTitle.has('YMN-1009 - Offline Conflict-Free Note Reconciliation'), startedText);
  for (const card of cards) {
    assert.strictEqual(card.title.toLowerCase().endsWith('.md'), false, card.title);
    assert.strictEqual(card.title.toLowerCase().includes(BANNED), false, card.title);
    assert.strictEqual(card.teaser.startsWith('---'), false, card.teaser);
    assert.strictEqual(card.teaser.includes('blog: "02-yeoman"'), false, card.teaser);
    assert.strictEqual(/\btitle:\s*"/.test(card.teaser), false, card.teaser);
    assert.ok(card.teaser.length > 0, card.title);
  }
  assert.strictEqual(startedText.toLowerCase().includes(ISOLATED.toLowerCase()), false);
  assert.ok(startedText.includes('Alan Woodyard'));

  const stored = live.slots.get('alanwoodyard');
  assert.ok(stored);
  stored.node.writeNote({
    id: 'legacy-ymn-1001',
    title: 'YMN-1001 - The Sovereign Contact Graph.md',
    body: 'A stored note whose public card still needs a clean title.',
    tags: 'hoist',
    visibility: 'public',
    source: 'vault',
    updatedAt: '2026-12-13T15:00:00.000Z',
  });
  stored.db.prepare('UPDATE notes SET teaser = ? WHERE id = ?').run(
    '--- title: "YMN-1001 - The Sovereign Contact Graph" date: 2026-09-17 blog: "02-yeoman" draft: false visibility: public --- > Living Document Notice',
    'legacy-ymn-1001',
  );
  const replay = await stored.node.fetch(new Request('https://tenant.internal/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-pennant-handle': 'alanwoodyard' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'replay', method: 'tools/call', params: { name: 'start_here', arguments: {} } }),
  }));
  const replayText = await replay.text();
  const replayPayload = JSON.parse(replayText) as {
    result: { structuredContent: { author: string; notes: Array<{ id: string; title: string; teaser: string }> } };
  };
  assert.strictEqual(replayPayload.result.structuredContent.author, 'Alan Woodyard');
  const legacy = replayPayload.result.structuredContent.notes.find((card) => card.id === 'legacy-ymn-1001');
  assert.ok(legacy, replayText);
  assert.strictEqual(legacy.title, 'YMN-1001 - The Contact Graph');
  assert.strictEqual(legacy.teaser.startsWith('---'), false, legacy.teaser);
  assert.strictEqual(legacy.teaser.includes('blog: "02-yeoman"'), false, legacy.teaser);
  assert.ok(legacy.teaser.includes('Living Document Notice'), legacy.teaser);

  const readIds = [
    { title: 'YMN-1001 - The Contact Graph', banned: true },
    { title: 'YMN-1002 - Interaction Cadence and FIFO Decay', banned: false },
    { title: 'YMN-1009 - Offline Conflict-Free Note Reconciliation', banned: false },
  ];
  for (const expected of readIds) {
    const card = cards.find((item) => item.title === expected.title);
    assert.ok(card, expected.title);
    const read = await handleFetch(new Request('https://mcp.alanwoodyard.com/mcp', {
      method: 'POST',
      headers: {
        host: 'mcp.alanwoodyard.com',
        'content-type': 'application/json',
        accept: 'application/json',
        'cf-connecting-ip': '203.0.113.92',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: `read-${card.id}`, method: 'tools/call', params: { name: 'read_note', arguments: { id: card.id } } }),
    }), live.env);
    const readText = await read.text();
    assert.strictEqual(read.status, 200, readText);
    const readPayload = JSON.parse(readText) as {
      result: { structuredContent: { id: string; title: string; body: string } };
    };
    assert.strictEqual(readPayload.result.structuredContent.title, expected.title, readText);
    assert.strictEqual(readPayload.result.structuredContent.title.toLowerCase().endsWith('.md'), false, readText);
    if (expected.banned) {
      assert.strictEqual(readPayload.result.structuredContent.title.toLowerCase().includes(BANNED), false, readText);
    }
    assert.strictEqual(readText.toLowerCase().includes(ISOLATED.toLowerCase()), false);
  }

  const otherRead = await stored.node.fetch(new Request('https://tenant.internal/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-pennant-handle': 'alanwoodyard' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'read-legacy', method: 'tools/call', params: { name: 'read_note', arguments: { id: 'legacy-ymn-1001' } } }),
  }));
  const otherText = await otherRead.text();
  const otherPayload = JSON.parse(otherText) as { result: { structuredContent: { title: string } } };
  assert.strictEqual(otherPayload.result.structuredContent.title, 'YMN-1001 - The Contact Graph', otherText);

  stored.node.writeNote({
    id: 'locked-ymn-title',
    title: 'YMN-1001 - The Sovereign Contact Graph.md',
    body: 'Supporter body stays locked.',
    tags: 'supporter',
    visibility: 'supporter',
    summary: 'A supporter teaser.',
    source: 'vault',
    updatedAt: '2026-12-13T15:00:00.000Z',
  });
  const locked = await stored.node.fetch(new Request('https://tenant.internal/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-pennant-handle': 'alanwoodyard' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'locked-read', method: 'tools/call', params: { name: 'read_note', arguments: { id: 'locked-ymn-title' } } }),
  }));
  const lockedText = await locked.text();
  const lockedPayload = JSON.parse(lockedText) as { result: { structuredContent: { title: string; locked?: boolean } } };
  assert.strictEqual(lockedPayload.result.structuredContent.title, 'YMN-1001 - The Contact Graph', lockedText);
  assert.strictEqual(lockedPayload.result.structuredContent.locked, true, lockedText);

  const cacheKey = 'https://mcp.alanwoodyard.com/__cache/start_here';
  const stale = JSON.stringify({
    jsonrpc: '2.0',
    id: 'stale',
    result: {
      content: [{
        type: 'text',
        text: JSON.stringify({
          author: 'Alan Woodyard',
          notes: [{
            id: 'stale-ymn-1001',
            title: 'YMN-1001 - The Sovereign Contact Graph.md',
            tags: 'yeoman',
            headings: 'The Contact Graph',
            teaser: 'Stale cached teaser.',
            visibility: 'public',
          }],
        }),
      }],
      structuredContent: {
        author: 'Alan Woodyard',
        notes: [{
          id: 'stale-ymn-1001',
          title: 'YMN-1001 - The Sovereign Contact Graph.md',
          tags: 'yeoman',
          headings: 'The Contact Graph',
          teaser: 'Stale cached teaser.',
          visibility: 'public',
        }],
      },
      isError: false,
    },
  });
  live.cache.rows.set(cacheKey, {
    body: stale,
    status: 200,
    headers: [['content-type', 'application/json; charset=utf-8']],
  });
  const cachedStart = await handleFetch(new Request('https://mcp.alanwoodyard.com/mcp', {
    method: 'POST',
    headers: {
      host: 'mcp.alanwoodyard.com',
      'content-type': 'application/json',
      accept: 'application/json',
      'cf-connecting-ip': '203.0.113.93',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'cached-start', method: 'tools/call', params: { name: 'start_here', arguments: {} } }),
  }), live.env);
  const cachedText = await cachedStart.text();
  assert.strictEqual(cachedStart.status, 200, cachedText);
  const cachedPayload = JSON.parse(cachedText) as {
    result: { structuredContent: { author: string; notes: Array<{ title: string }> } };
  };
  assert.strictEqual(cachedPayload.result.structuredContent.author, 'Alan Woodyard');
  assert.strictEqual(cachedPayload.result.structuredContent.notes[0].title, 'YMN-1001 - The Contact Graph', cachedText);
  assert.strictEqual(cachedText.toLowerCase().includes('.md'), false, cachedText);
  assert.strictEqual(cachedText.toLowerCase().includes(BANNED), false, cachedText);
  assert.ok(cachedText.includes('Alan Woodyard'));

  live.cache.rows.set(cacheKey, {
    body: stale,
    status: 200,
    headers: [['content-type', 'application/json; charset=utf-8']],
  });
  const cachedGet = await handleFetch(new Request('https://mcp.alanwoodyard.com/start_here', {
    method: 'GET',
    headers: { host: 'mcp.alanwoodyard.com', accept: 'application/json' },
  }), live.env);
  const cachedGetText = await cachedGet.text();
  assert.strictEqual(cachedGet.status, 200, cachedGetText);
  assert.strictEqual(cachedGetText.toLowerCase().includes('.md'), false, cachedGetText);
  assert.strictEqual(cachedGetText.toLowerCase().includes(BANNED), false, cachedGetText);
  assert.ok(cachedGetText.includes('YMN-1001 - The Contact Graph'), cachedGetText);
  assert.ok(cachedGetText.includes('Alan Woodyard'));

  console.log('[+] Tenant zero start_here titles and teasers passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
