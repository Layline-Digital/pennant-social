/**
 * 20-question FTS5 pass/miss evaluation gate (>= 3/20 gap flag) with zero AI/Vectorize/sqlite-vec.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { TenantNodeDO, createSqlStorage } from '../workers/pennant-mcp/src/durable-object.ts';
import { handleFetch, type EdgeCache, type EdgeKv, type McpEnv } from '../workers/pennant-mcp/src/index.ts';
import { tenantZeroSeedNotes } from '../workers/pennant-mcp/src/tenant-zero-tools.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NOW = Date.parse('2026-12-13T15:00:00.000Z');
const TOKEN = 'ingest-test-token';
const GAP_FLAG_THRESHOLD = 3;

interface EvalQuestion {
  id: number;
  question: string;
  query: string;
  expectedNoteId: string | null;
}

interface EvalResult {
  id: number;
  passed: boolean;
  matchedIds: string[];
}

interface EvalSummary {
  total: number;
  passes: number;
  misses: number;
  gapFlagged: boolean;
  results: EvalResult[];
}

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

function assertNoVectorOrAiDependencies(): void {
  const filesToScan = [
    path.join(root, 'workers', 'pennant-mcp', 'wrangler.toml'),
    ...fs
      .readdirSync(path.join(root, 'workers', 'pennant-mcp', 'src'))
      .filter((name) => name.endsWith('.ts'))
      .map((name) => path.join(root, 'workers', 'pennant-mcp', 'src', name)),
  ];

  const forbidden = /\b(workers\s+ai|vectorize|sqlite-vec|vec0)\b|\[\[vectorize\]\]|^\[ai\]/im;
  for (const filePath of filesToScan) {
    const content = fs.readFileSync(filePath, 'utf8');
    assert.ok(!forbidden.test(content), `Forbidden AI/Vectorize/sqlite-vec reference found in ${filePath}`);
  }
}

function summarizeResults(results: EvalResult[]): EvalSummary {
  const passes = results.filter((r) => r.passed).length;
  const misses = results.length - passes;
  return {
    total: results.length,
    passes,
    misses,
    gapFlagged: misses >= GAP_FLAG_THRESHOLD,
    results,
  };
}

async function ingestCorpus(env: McpEnv, host: string): Promise<void> {
  const notes = [
    ...tenantZeroSeedNotes(),
    {
      id: 'rule-quorum-2026',
      title: 'Club Bylaws: Quorum and Voting',
      body: 'Club governance requires a simple majority quorum for routine motions and two-thirds for bylaw amendments.',
      tags: 'rulebook bylaws quorum',
      visibility: 'public',
    },
    {
      id: 'rule-safety-pfd',
      title: 'Harbor Safety: Lifejacket Rule',
      body: 'All dinghy sailors must wear a USCG-approved personal flotation device while on the water.',
      tags: 'rulebook safety harbor',
      visibility: 'public',
    },
    {
      id: 'transcript-ep-42',
      title: 'Transcript Ep 42: Local-First Sync',
      body: 'In episode 42 we discuss conflict-free note reconciliation and SQLite FTS5 indexing without cloud embeddings.',
      tags: 'transcript podcast sqlite',
      visibility: 'public',
    },
    {
      id: 'transcript-ep-43',
      title: 'Transcript Ep 43: Ed25519 Capability Grants',
      body: 'Episode 43 covers offline Ed25519 capability grants, nonce revocation, and tenant isolation.',
      tags: 'transcript security ed25519',
      visibility: 'public',
    },
  ];

  const response = await handleFetch(
    new Request(`https://${host}/api/ingest`, {
      method: 'POST',
      headers: {
        host,
        authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ source: 'pennant-hoist', notes }),
    }),
    env,
  );
  assert.strictEqual(response.status, 200, 'corpus ingest must succeed');
}

async function searchMcp(env: McpEnv, host: string, query: string): Promise<string[]> {
  const response = await handleFetch(
    new Request(`https://${host}/mcp`, {
      method: 'POST',
      headers: { host, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'search', arguments: { query } },
      }),
    }),
    env,
  );
  assert.strictEqual(response.status, 200);
  const payload = await response.json() as {
    result?: { structuredContent?: { notes?: Array<{ id: string }> } };
  };
  return (payload.result?.structuredContent?.notes || []).map((n) => n.id);
}

const EVAL_QUESTIONS: EvalQuestion[] = [
  { id: 1, question: 'How should worktrees be scoped?', query: 'worktree', expectedNoteId: 'workflow-worktree' },
  { id: 2, question: 'What should you open before editing?', query: 'failing assertion', expectedNoteId: 'workflow-failing-test' },
  { id: 3, question: 'How big should a code review diff be?', query: 'reviewer patch', expectedNoteId: 'workflow-small-diff' },
  { id: 4, question: 'What must accompany a test claim?', query: 'command exit', expectedNoteId: 'workflow-name-the-command' },
  { id: 5, question: 'What should you load before typing?', query: 'surrounding function', expectedNoteId: 'workflow-read-the-file' },
  { id: 6, question: 'Which brands are on the mast?', query: 'Layline Digital Bosun', expectedNoteId: 'brand-roster' },
  { id: 7, question: 'Where does SQLite live on the tenant node?', query: 'SQLite tenant node', expectedNoteId: 'adr-sqlite-edge' },
  { id: 8, question: 'What quorum is required for club bylaws?', query: 'quorum bylaw amendments', expectedNoteId: 'rule-quorum-2026' },
  { id: 9, question: 'Are lifejackets required on dinghies?', query: 'personal flotation device', expectedNoteId: 'rule-safety-pfd' },
  { id: 10, question: 'Which episode covers FTS5 without embeddings?', query: 'conflict free reconciliation', expectedNoteId: 'transcript-ep-42' },
  { id: 11, question: 'Which episode covers Ed25519 grants?', query: 'nonce revocation', expectedNoteId: 'transcript-ep-43' },
  { id: 12, question: 'How are ADR decisions tagged?', query: 'adr', expectedNoteId: 'adr-sqlite-edge' },
  { id: 13, question: 'How are workflow nuggets tagged?', query: 'workflow', expectedNoteId: 'workflow-worktree' },
  { id: 14, question: 'Where is Bosun PKM galley hosted?', query: 'galley', expectedNoteId: 'brand-roster' },
  { id: 15, question: 'What does harbor safety require?', query: 'dinghy sailors', expectedNoteId: 'rule-safety-pfd' },
  { id: 16, question: 'How does episode 43 isolate tenants?', query: 'tenant isolation', expectedNoteId: 'transcript-ep-43' },
  // 4 deliberate corpus gaps to verify the >= 3/20 gap flag:
  { id: 17, question: 'What is the winter regatta dock fee?', query: 'winter regatta dock fee', expectedNoteId: 'gap-regatta-fee' },
  { id: 18, question: 'Which kubernetes helm chart is used?', query: 'kubernetes helm chart', expectedNoteId: 'gap-k8s-helm' },
  { id: 19, question: 'What is the Q4 2029 tax withholding rate?', query: 'tax withholding 2029', expectedNoteId: 'gap-tax-rate' },
  { id: 20, question: 'How to configure GraphQL federation?', query: 'graphql federation', expectedNoteId: 'gap-graphql' },
];

async function main(): Promise<void> {
  console.log('[*] Running 20-question FTS5 pass/miss eval gate...');
  assertNoVectorOrAiDependencies();

  assert.strictEqual(EVAL_QUESTIONS.length, 20, 'eval suite must contain exactly 20 questions');

  const live = harness();
  const host = 'mcp.alanwoodyard.com';
  await ingestCorpus(live.env, host);

  const results: EvalResult[] = [];
  for (const item of EVAL_QUESTIONS) {
    const matchedIds = await searchMcp(live.env, host, item.query);
    const passed = item.expectedNoteId !== null && matchedIds.includes(item.expectedNoteId);
    results.push({ id: item.id, passed, matchedIds });
  }

  const summary = summarizeResults(results);
  console.log(`[*] FTS5 eval summary: ${summary.passes}/${summary.total} pass, ${summary.misses}/${summary.total} miss, gapFlagged=${summary.gapFlagged}`);

  assert.strictEqual(summary.total, 20);
  assert.strictEqual(summary.passes, 16, 'all 16 in-corpus FTS5 questions must pass');
  assert.strictEqual(summary.misses, 4, 'all 4 deliberate gap questions must miss');
  assert.strictEqual(summary.gapFlagged, true, 'misses >= 3/20 must trigger gapFlagged');

  // Verify threshold boundary (< 3 misses does not flag; >= 3 misses flags).
  const belowThreshold = summarizeResults([
    ...Array.from({ length: 18 }, (_, i) => ({ id: i + 1, passed: true, matchedIds: ['ok'] })),
    { id: 19, passed: false, matchedIds: [] },
    { id: 20, passed: false, matchedIds: [] },
  ]);
  assert.strictEqual(belowThreshold.misses, 2);
  assert.strictEqual(belowThreshold.gapFlagged, false);

  const atThreshold = summarizeResults([
    ...Array.from({ length: 17 }, (_, i) => ({ id: i + 1, passed: true, matchedIds: ['ok'] })),
    { id: 18, passed: false, matchedIds: [] },
    { id: 19, passed: false, matchedIds: [] },
    { id: 20, passed: false, matchedIds: [] },
  ]);
  assert.strictEqual(atThreshold.misses, 3);
  assert.strictEqual(atThreshold.gapFlagged, true);

  console.log('[+] 20-question FTS5 pass/miss eval gate passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
