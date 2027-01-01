/**
 * 2026-07-28 MCP skills, directory bundle, and Streamable HTTP FTS5 contract tests.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { TenantNodeDO, createSqlStorage } from '../src/durable-object.ts';
import { handleFetch, type EdgeCache, type EdgeKv, type McpEnv } from '../src/index.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const NOW = Date.parse('2026-12-13T15:00:00.000Z');
const TOKEN = 'ingest-test-token';

const SKILL_NAMES = [
  'pennant-creator-archive',
  'pennant-club-rulebook',
  'pennant-transcript-kb',
] as const;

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

function estimateTokens(text: string): number {
  return Math.ceil(text.trim().length / 4);
}

function parseFrontmatter(markdown: string): { frontmatter: string; body: string } {
  const normalized = markdown.replace(/\r\n/g, '\n');
  assert.ok(normalized.startsWith('---\n'), 'SKILL.md must start with YAML frontmatter');
  const end = normalized.indexOf('\n---\n', 4);
  assert.ok(end > 4, 'SKILL.md must close YAML frontmatter');
  return {
    frontmatter: normalized.slice(4, end),
    body: normalized.slice(end + 5),
  };
}

function harness(): { env: McpEnv; slots: Map<string, { node: TenantNodeDO; db: DatabaseSync }> } {
  const slots = new Map<string, { node: TenantNodeDO; db: DatabaseSync }>();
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
  return { env, slots };
}

async function callMcp(env: McpEnv, host: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await handleFetch(
    new Request(`https://${host}/mcp`, {
      method: 'POST',
      headers: { host, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    env,
  );
  const json = await response.json() as Record<string, unknown>;
  return { status: response.status, json };
}

async function main(): Promise<void> {
  console.log('[*] Testing 2026-07-28 MCP skills, directory bundle, and worker FTS5...');

  // 1. Verify all 3 progressive-disclosure SKILL.md files.
  for (const name of SKILL_NAMES) {
    const skillPath = path.join(root, 'skills', name, 'SKILL.md');
    assert.ok(fs.existsSync(skillPath), `missing skill file: ${skillPath}`);
    const raw = fs.readFileSync(skillPath, 'utf8');
    const { frontmatter, body } = parseFrontmatter(raw);
    const tokens = estimateTokens(frontmatter);
    assert.ok(tokens >= 30 && tokens <= 100, `${name} frontmatter tokens (${tokens}) must be in [30, 100]`);
    assert.ok(frontmatter.includes(`name: ${name}`), `${name} frontmatter must declare name: ${name}`);
    assert.ok(frontmatter.includes('description:'), `${name} frontmatter must declare description`);

    const bodyLines = body.split('\n').length;
    assert.ok(bodyLines < 500, `${name} body (${bodyLines} lines) must be < 500 lines`);

    assert.ok(!/https?:\/\//i.test(raw), `${name} must not contain external URLs`);
    assert.ok(!/\b(curl|wget)\b/i.test(raw), `${name} must not instruct external URL fetching`);
  }

  // 2. Verify registry/pennant-mcp-directory-bundle.json.
  const bundlePath = path.join(root, 'registry', 'pennant-mcp-directory-bundle.json');
  assert.ok(fs.existsSync(bundlePath), 'missing registry/pennant-mcp-directory-bundle.json');
  const bundleRaw = fs.readFileSync(bundlePath, 'utf8');
  assert.ok(!/alan\s+woodyard|alanwoodyard/i.test(bundleRaw), 'bundle product copy must have zero Alan Woodyard attribution');
  assert.ok(!/free\s+hosting/i.test(bundleRaw), 'bundle product copy must not mention "free hosting"');

  const bundle = JSON.parse(bundleRaw) as {
    acceptsStandaloneMcpb: boolean;
    remoteConnector: { type: string; url: string };
    plugin: { id: string; configPath: string };
    skills: Array<{ name: string; path: string }>;
  };
  assert.strictEqual(bundle.acceptsStandaloneMcpb, false);
  assert.strictEqual(bundle.remoteConnector.type, 'streamable-http');
  assert.ok(bundle.remoteConnector.url.startsWith('https://'));
  assert.strictEqual(bundle.plugin.id, 'pennant-mcp');
  assert.strictEqual(bundle.plugin.configPath, 'workers/pennant-mcp/wrangler.toml');
  assert.deepStrictEqual(
    bundle.skills.map((s) => s.name),
    [...SKILL_NAMES],
  );
  for (const skill of bundle.skills) {
    assert.ok(fs.existsSync(path.join(root, skill.path)), `bundle skill path missing: ${skill.path}`);
  }

  // 3. Verify no Workers AI, Vectorize, or sqlite-vec in worker config or source.
  const wranglerRaw = fs.readFileSync(path.join(root, 'workers', 'pennant-mcp', 'wrangler.toml'), 'utf8');
  assert.ok(!/\[\[vectorize\]\]|\[ai\]|workers\s+ai|sqlite-vec/i.test(wranglerRaw), 'wrangler.toml must not bind AI/Vectorize');

  // 4. Verify live Streamable HTTP JSON-RPC + SQLite FTS5 search against TenantNodeDO.
  const live = harness();
  const host = 'mcp.laylinedigital.com';

  const ingest = await handleFetch(
    new Request(`https://${host}/api/ingest`, {
      method: 'POST',
      headers: {
        host,
        authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        source: 'pennant-hoist',
        notes: [
          {
            id: 'workflow-worktree',
            title: 'One task, one worktree',
            body: 'Keep the change in one worktree and one branch.',
            tags: 'workflow',
            visibility: 'public',
          },
        ],
      }),
    }),
    live.env,
  );
  assert.strictEqual(ingest.status, 200);

  const init = await callMcp(live.env, host, { jsonrpc: '2.0', id: 1, method: 'initialize' });
  assert.strictEqual(init.status, 200);

  const list = await callMcp(live.env, host, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.strictEqual(list.status, 200);

  const searchRes = await callMcp(live.env, host, {
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'search', arguments: { query: 'worktree' } },
  });
  assert.strictEqual(searchRes.status, 200);
  const result = searchRes.json.result as { structuredContent?: { notes?: Array<{ id: string }> } };
  const notes = result.structuredContent?.notes || [];
  assert.ok(notes.some((n) => n.id === 'workflow-worktree'), 'FTS5 search should return workflow-worktree');

  console.log('[+] 2026-07-28 MCP skills, directory bundle, and worker FTS5 passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
