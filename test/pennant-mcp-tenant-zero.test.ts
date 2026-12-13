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
import { TenantNodeDO, createSqlStorage } from '../workers/pennant-mcp/src/durable-object.ts';
import { handleFetch, type EdgeKv, type McpEnv } from '../workers/pennant-mcp/src/index.ts';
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
            node = new TenantNodeDO({
              blockConcurrencyWhile: async (fn) => fn(),
              storage: { sql: createSqlStorage(db), deleteAll: async () => undefined },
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

  console.log('[+] Pennant MCP tenant zero passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
