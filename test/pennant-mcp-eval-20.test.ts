/**
 * MCP 2026-07-28 compatibility and 20-question FTS5 baseline evaluation.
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
import { tenantZeroSeedNotes } from '../workers/pennant-mcp/src/tenant-zero-tools.ts';

const NOW = Date.parse('2026-12-13T15:00:00.000Z');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const BASELINE_20_QUERIES = [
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
] as const;

export interface Fts5BaselineReport {
  total: number;
  hits: number;
  misses: number;
  missedQueries: string[];
  FTS5_GAP_FLAG: boolean;
}

export function evaluateFts5Baseline(
  queries: readonly string[],
  searchFn: (query: string) => unknown[],
): Fts5BaselineReport {
  const missedQueries: string[] = [];
  for (const query of queries) {
    const results = searchFn(query);
    if (!Array.isArray(results) || results.length === 0) {
      missedQueries.push(query);
    }
  }
  const total = queries.length;
  const misses = missedQueries.length;
  const hits = total - misses;
  return {
    total,
    hits,
    misses,
    missedQueries,
    FTS5_GAP_FLAG: misses >= 3,
  };
}

async function rpcCall(
  node: TenantNodeDO,
  method: string,
  params: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: Headers; body: Record<string, unknown> }> {
  const res = await node.fetch(
    new Request('https://mcp.alanwoodyard.com/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        'x-pennant-handle': 'alanwoodyard',
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }),
  );
  const body = (await res.json()) as Record<string, unknown>;
  return { status: res.status, headers: res.headers, body };
}

async function main(): Promise<void> {
  console.log('[*] Evaluating MCP 2026-07-28 compatibility and 20-question FTS5 baseline...');

  const db = new DatabaseSync(':memory:');
  const node = new TenantNodeDO(
    {
      blockConcurrencyWhile: async (fn) => fn(),
      storage: { sql: createSqlStorage(db), deleteAll: async () => undefined },
    },
    { now: () => NOW },
  );
  await node.fetch(new Request('https://tenant.internal/internal/usage', { headers: { 'x-pennant-handle': 'alanwoodyard' } }));

  for (const note of tenantZeroSeedNotes()) {
    node.writeNote(note);
  }

  // 1. Verify MCP 2026-07-28 compatibility
  const initRes = await rpcCall(node, 'initialize', { protocolVersion: '2026-07-28' });
  assert.strictEqual(initRes.status, 200);
  assert.strictEqual(initRes.headers.get('mcp-protocol-version'), '2026-07-28');
  const initResult = initRes.body.result as {
    protocolVersion: string;
    capabilities: { tools?: unknown; resources?: unknown };
  };
  assert.strictEqual(initResult.protocolVersion, '2026-07-28');
  assert.ok(initResult.capabilities.tools);
  assert.ok(initResult.capabilities.resources);

  const badHeader = await rpcCall(node, 'tools/list', {}, { 'mcp-protocol-version': '1999-01-01' });
  assert.strictEqual(badHeader.status, 400);

  // 2. Verify FTS5_GAP_FLAG threshold logic (misses >= 3/20)
  const syntheticMiss = evaluateFts5Baseline(BASELINE_20_QUERIES, (q) =>
    q === 'worktree' || q === 'sqlite' || q === 'github' ? [] : [{ id: q }],
  );
  assert.strictEqual(syntheticMiss.misses, 3);
  assert.strictEqual(syntheticMiss.FTS5_GAP_FLAG, true);

  // 3. Run 20-question FTS5 baseline against live TenantNodeDO search
  assert.strictEqual(BASELINE_20_QUERIES.length, 20);
  const resultsByQuery = new Map<string, unknown[]>();
  for (const query of BASELINE_20_QUERIES) {
    const res = await rpcCall(node, 'tools/call', { name: 'search', arguments: { query } });
    assert.strictEqual(res.status, 200);
    const structured = (res.body.result as { structuredContent: { notes: unknown[] } }).structuredContent;
    resultsByQuery.set(query, structured.notes);
  }
  const report = evaluateFts5Baseline(BASELINE_20_QUERIES, (q) => resultsByQuery.get(q) || []);
  console.log(
    `[+] FTS5 20-question baseline: ${report.hits}/${report.total} hits, ${report.misses}/${report.total} misses, FTS5_GAP_FLAG=${report.FTS5_GAP_FLAG}`,
  );
  assert.strictEqual(report.FTS5_GAP_FLAG, false, `Expected < 3 misses, got ${report.misses}: ${report.missedQueries.join(', ')}`);
  assert.strictEqual(report.misses, 0);

  // 4. Verify UI metadata and plain-text fallback citations after baseline gate passes
  const toolsListRes = await rpcCall(node, 'tools/list');
  const tools = (toolsListRes.body.result as { tools: Array<{ name: string; _meta?: { ui?: { resourceUri?: string } } }> }).tools;
  assert.strictEqual(tools.find((t) => t.name === 'search')?._meta?.ui?.resourceUri, 'ui://pennant/citation-card');
  assert.strictEqual(tools.find((t) => t.name === 'read_note')?._meta?.ui?.resourceUri, 'ui://pennant/citation-card');

  const resListRes = await rpcCall(node, 'resources/list');
  const resources = (resListRes.body.result as { resources: Array<{ uri: string; mimeType: string }> }).resources;
  assert.ok(resources.some((r) => r.uri === 'ui://pennant/citation-card' && r.mimeType === 'text/html;profile=mcp-app'));

  const readRes = await rpcCall(node, 'tools/call', { name: 'read_note', arguments: { id: 'workflow-worktree' } });
  const readStructured = (readRes.body.result as { structuredContent: { citationText?: string; sha256?: string } }).structuredContent;
  assert.ok(typeof readStructured.citationText === 'string' && readStructured.citationText.includes('SHA-256:'));
  assert.ok(typeof readStructured.sha256 === 'string' && readStructured.sha256.length === 64);

  // 5. Verify zero server-side LLM calls, zero Workers AI, zero sqlite-vec in workers/pennant-mcp/src
  const srcDir = path.join(root, 'workers/pennant-mcp/src');
  for (const file of fs.readdirSync(srcDir)) {
    if (!file.endsWith('.ts')) continue;
    const content = fs.readFileSync(path.join(srcDir, file), 'utf8');
    assert.strictEqual(/\bsqlite-vec\b/i.test(content), false, `${file} must not reference sqlite-vec`);
    assert.strictEqual(/\bWorkers\s*AI\b|env\.AI\b|@cloudflare\/ai\b/i.test(content), false, `${file} must not reference Workers AI`);
    assert.strictEqual(/fetch\([^)]*(?:api\.openai\.com|api\.anthropic\.com|generativelanguage\.googleapis\.com)/i.test(content), false, `${file} must not make server-side LLM calls`);
  }

  console.log('[+] Pennant MCP 20-question eval passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
