/**
 * Authenticated listing of queued inbox notes.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import assert from 'node:assert';
import { DatabaseSync } from 'node:sqlite';
import { TenantNodeDO, createSqlStorage } from '../src/durable-object.ts';
import { handleFetch, type EdgeCache, type EdgeKv, type McpEnv } from '../src/index.ts';

const TOKEN = 'ingest-test-token';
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
  async match(): Promise<Response | undefined> {
    return undefined;
  }
  async put(): Promise<void> {
    return undefined;
  }
}

interface Slot {
  node: TenantNodeDO;
  db: DatabaseSync;
}

interface InboxNote {
  id: string;
  author: string;
  body: string;
  paid: number;
  amount_cents: number;
  created_at: string;
  alerted: number;
}

interface InboxBody {
  ok?: boolean;
  handle?: string;
  error?: string;
  notes?: InboxNote[];
}

function harness(): { env: McpEnv; wakes: { n: number }; slots: Map<string, Slot> } {
  const wakes = { n: 0 };
  const slots = new Map<string, Slot>();
  const env = {
    MCP_EDGE_QUOTA: new MemoryKv(),
    EDGE_CACHE: new MemoryCache(),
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
          wakes.n += 1;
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
  return { env, wakes, slots };
}

async function send(env: McpEnv, url: string, authorization?: string): Promise<{ status: number; json: InboxBody }> {
  const headers = new Headers({ host: new URL(url).host });
  if (authorization !== undefined) headers.set('authorization', authorization);
  const response = await handleFetch(new Request(url, { method: 'GET', headers }), env);
  const json = await response.json() as InboxBody;
  return { status: response.status, json };
}

function seed(db: DatabaseSync): void {
  const insert = db.prepare(
    'INSERT INTO inbox_notes (id, author, body, paid, amount_cents, created_at, alerted) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  insert.run('inbox-paid', 'Ada', 'Paid queue note', 1, 500, '2026-12-13T15:01:00.000Z', 0);
  insert.run('inbox-free', 'Bea', 'Free queue note', 0, 0, '2026-12-13T15:02:00.000Z', 1);
}

async function main(): Promise<void> {
  console.log('[*] Testing Pennant MCP inbox queue listing...');
  const live = harness();
  const ada = 'https://ada.pennant.laylinedigital.com/v1/inbox';

  const missing = await send(live.env, ada);
  assert.strictEqual(missing.status, 401);
  assert.deepStrictEqual(missing.json, { error: 'bearer required' });
  assert.strictEqual(live.wakes.n, 0);

  const invalid = await send(live.env, ada, 'Bearer not-the-ingest-token');
  assert.strictEqual(invalid.status, 401);
  assert.deepStrictEqual(invalid.json, { error: 'bearer required' });
  assert.strictEqual(live.wakes.n, 0);

  const empty = await send(live.env, ada, `Bearer ${TOKEN}`);
  assert.strictEqual(empty.status, 200);
  assert.strictEqual(empty.json.ok, true);
  assert.strictEqual(empty.json.handle, 'ada');
  assert.deepStrictEqual(empty.json.notes, []);

  const slot = live.slots.get('ada');
  assert.ok(slot, 'tenant node was not opened');
  seed(slot.db);

  const listed = await send(live.env, ada, `Bearer ${TOKEN}`);
  assert.strictEqual(listed.status, 200);
  assert.deepStrictEqual(listed.json.notes, [
    {
      id: 'inbox-paid',
      author: 'Ada',
      body: 'Paid queue note',
      paid: 1,
      amount_cents: 500,
      created_at: '2026-12-13T15:01:00.000Z',
      alerted: 0,
    },
    {
      id: 'inbox-free',
      author: 'Bea',
      body: 'Free queue note',
      paid: 0,
      amount_cents: 0,
      created_at: '2026-12-13T15:02:00.000Z',
      alerted: 1,
    },
  ]);

  const directMissing = await slot.node.fetch(new Request('https://tenant.internal/v1/inbox', {
    headers: { 'x-pennant-handle': 'ada' },
  }));
  assert.strictEqual(directMissing.status, 401);
  const directInvalid = await slot.node.fetch(new Request('https://tenant.internal/v1/inbox', {
    headers: { 'x-pennant-handle': 'ada', authorization: 'Bearer not-the-ingest-token' },
  }));
  assert.strictEqual(directInvalid.status, 401);

  const other = await send(live.env, 'https://mcp.alanwoodyard.com/v1/inbox', `Bearer ${TOKEN}`);
  assert.strictEqual(other.status, 200);
  assert.strictEqual(other.json.handle, 'alanwoodyard');
  assert.deepStrictEqual(other.json.notes, []);

  for (const item of live.slots.values()) item.db.close();
  console.log('[+] Pennant MCP inbox queue listing passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
