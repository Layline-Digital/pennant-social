/**
 * Dedicated brand MCP hosts, tenant isolation, and personal-name exclusion.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TenantNodeDO, createSqlStorage } from '../workers/pennant-mcp/src/durable-object.ts';
import { handleFetch, resolveHandle, type McpEnv } from '../workers/pennant-mcp/src/index.ts';
import { renderShowpiece } from '../workers/pennant-mcp/src/html-showpiece.ts';
import {
  assertBrandPayloadsSafe,
  forbiddenBrandTerms,
  formatDryRun,
  planBrandSeed,
} from '../scripts/seed-brand-nodes.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NOW = Date.parse('2026-12-17T15:00:00.000Z');

const HOSTS: Array<{ host: string; handle: string; title: string; marker: string }> = [
  { host: 'mcp.laylinedigital.com', handle: 'layline', title: 'Layline Digital MCP Node', marker: 'hoist-demo.mp4' },
  { host: 'pennant.pennant.laylinedigital.com', handle: 'pennant', title: 'Pennant MCP Node', marker: 'pennant.laylinedigital.com/mcp/' },
  { host: 'mcp.bosunpkm.com', handle: 'bosun', title: 'Bosun PKM MCP Node', marker: 'galley.bosunpkm.com/' },
  { host: 'outrigger.pennant.laylinedigital.com', handle: 'outrigger', title: 'Outrigger MCP Node', marker: '-32602' },
  { host: 'mcp.fixdiyai.com', handle: 'fixdiyai', title: 'FixDIYAi.com MCP Node', marker: 'fixdiyai.com/diagnostic/' },
  { host: 'mcp.accessparalegalservices.com', handle: 'ap-multitool', title: 'AP-Multitool MCP Node', marker: 'software.accessparalegalservices.com/' },
];

const BANNED_COPY = ['sovereign', 'orchestrator', 'paradigm', 'delve', 'crucial', 'seamless', 'robust', 'unleash', 'industrial-grade', 'elite'];

function assertNoPersonal(text: string, label: string): void {
  const lower = text.toLowerCase();
  for (const term of forbiddenBrandTerms()) {
    assert.strictEqual(lower.includes(String(term).toLowerCase()), false, `${label} contains a blocked term`);
  }
  for (const word of BANNED_COPY) {
    assert.strictEqual(lower.includes(word), false, `${label} contains ${word}`);
  }
  assert.strictEqual(text.includes('\u2014'), false, `${label} contains an em dash`);
}

function assertCopyShape(text: string, label: string): void {
  assertNoPersonal(text, label);
  assert.strictEqual(/\([^()\n]*\(/.test(text), false, `${label} has stacked parentheticals`);
  assert.strictEqual(/\)[ \t]*\(/.test(text), false, `${label} has stacked parentheticals`);
}

function brandEnv(): { env: McpEnv; nodes: Map<string, TenantNodeDO>; names: string[] } {
  const nodes = new Map<string, TenantNodeDO>();
  const names: string[] = [];
  const env = {
    MCP_EDGE_QUOTA: {
      async get() { return null; },
      async put() { return undefined; },
    },
    MCP_BACKUPS: { async put() { return undefined; } },
    EDGE_CACHE: {
      async match() { return undefined; },
      async put() { return undefined; },
    },
    INGEST_BEARER: 'ingest-test-token',
    now: () => NOW,
  } as McpEnv;
  env.TENANT_NODE = {
    idFromName(name: string) {
      names.push(name);
      return { name, toString: () => name };
    },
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
  return { env, nodes, names };
}

async function main(): Promise<void> {
  console.log('[*] Testing dedicated brand MCP nodes...');

  for (const row of HOSTS) {
    assert.strictEqual(resolveHandle(row.host, null), row.handle, row.host);
    assert.strictEqual(resolveHandle(`${row.host}:443`, null), row.handle, row.host);
  }
  assert.strictEqual(resolveHandle('mcp.alanwoodyard.com', null), 'alanwoodyard');
  assert.strictEqual(resolveHandle('www.pennant.laylinedigital.com', null), null);
  assert.strictEqual(resolveHandle('notes.example.com', 'ada'), 'ada');
  assert.strictEqual(resolveHandle('outrigger.pennant.laylinedigital.com', 'layline'), 'outrigger');

  const report = planBrandSeed('all');
  assert.strictEqual(report.brands.length, 6);
  assert.strictEqual(report.forbiddenHits, 0);
  assertBrandPayloadsSafe(report.payloads);
  const printed = formatDryRun(report, 'skipped');
  assert.ok(printed.includes('brands: 6'));
  assert.ok(printed.includes('forbidden_hits: 0'));
  assert.ok(printed.includes('push: skipped'));
  assert.strictEqual(printed.includes('\u2014'), false);

  const byHandle = new Map(report.brands.map((item) => [item.handle, JSON.stringify(item.payload)]));
  for (const row of HOSTS) {
    const payload = byHandle.get(row.handle) || '';
    assert.ok(payload.includes(row.marker), row.handle);
    assert.ok(payload.includes('"tags":"docs"'), row.handle);
    assert.ok(payload.includes('"tags":"architecture"'), row.handle);
    assert.ok(payload.includes('"tags":"tools"'), row.handle);
    assert.ok(payload.includes('"tags":"pricing"'), row.handle);
    assert.ok(payload.includes(`"handle":"${row.handle}"`), row.handle);
    assertCopyShape(payload, row.handle);
    for (const other of HOSTS) {
      if (other.handle === row.handle) continue;
      assert.strictEqual(payload.includes(other.marker), false, `${row.handle} includes ${other.handle}`);
    }
  }
  const fix = byHandle.get('fixdiyai') || '';
  assert.ok(fix.includes('FixDIYAi.com'));
  assert.ok(fix.includes('https://fixdiyai.com/pay'));
  assert.strictEqual(fix.includes('https://galley.bosunpkm.com/'), false);
  const bosun = byHandle.get('bosun') || '';
  assert.ok(bosun.includes('https://galley.bosunpkm.com/'));
  assert.ok(bosun.includes('UUIDv7'));
  const outrigger = byHandle.get('outrigger') || '';
  assert.ok(outrigger.includes('v0.2.0'));
  assert.ok(outrigger.includes('v0.3.0'));
  const desk = byHandle.get('ap-multitool') || '';
  assert.ok(desk.includes('v1.0.1'));
  assert.ok(desk.includes('Ed25519'));

  const sample = JSON.parse(JSON.stringify(report.payloads[0])) as { notes: Array<{ body: string }> };
  for (const term of forbiddenBrandTerms()) {
    const poisoned = JSON.parse(JSON.stringify(sample)) as { notes: Array<{ body: string }> };
    poisoned.notes[0].body += ` ${term}`;
    assert.throws(() => assertBrandPayloadsSafe([poisoned]), /isolation check/, String(term));
  }

  const one = planBrandSeed('bosun');
  assert.strictEqual(one.brands.length, 1);
  assert.strictEqual(one.brands[0].handle, 'bosun');
  assert.throws(() => planBrandSeed('nope'), /unknown brand/);

  const dry = spawnSync(process.execPath, ['scripts/seed-brand-nodes.mjs', '--dry-run'], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.strictEqual(dry.status, 0, dry.stderr);
  assert.ok(dry.stdout.includes('forbidden_hits: 0'), dry.stdout);
  assert.ok(dry.stdout.includes('push: skipped'), dry.stdout);
  assert.ok(dry.stdout.includes('layline:'), dry.stdout);
  assert.ok(dry.stdout.includes('ap-multitool:'), dry.stdout);

  const only = spawnSync(process.execPath, ['scripts/seed-brand-nodes.mjs', '--dry-run', '--brand', 'bosun'], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.strictEqual(only.status, 0, only.stderr);
  assert.ok(only.stdout.includes('brands: 1'), only.stdout);
  assert.ok(only.stdout.includes('bosun:'), only.stdout);
  assert.strictEqual(only.stdout.includes('fixdiyai:'), false, only.stdout);

  const live = brandEnv();
  let octet = 20;
  const ip = () => {
    octet += 1;
    return `203.0.113.${octet}`;
  };

  const personal = await handleFetch(new Request('https://mcp.alanwoodyard.com/', {
    headers: { host: 'mcp.alanwoodyard.com', accept: 'text/html' },
  }), live.env);
  const personalHtml = await personal.text();
  assert.strictEqual(personal.status, 200);
  assert.ok(personalHtml.includes('Pennant MCP: Live Engineering MCP Node'));
  assert.ok(personalHtml.includes('https://mcp.alanwoodyard.com'));
  assert.strictEqual(renderShowpiece('https://mcp.alanwoodyard.com').includes('Pennant MCP: Live Engineering MCP Node'), true);

  for (const row of HOSTS) {
    const htmlResponse = await handleFetch(new Request(`https://${row.host}/`, {
      headers: { host: row.host, accept: 'text/html' },
    }), live.env);
    const html = await htmlResponse.text();
    assert.strictEqual(htmlResponse.status, 200, html);
    assert.ok(html.includes(row.title), row.host);
    assert.ok(html.includes(`https://${row.host}/mcp`), row.host);
    assertNoPersonal(html, `${row.host} html`);
    assert.strictEqual(html.includes('Pennant MCP: Live Engineering MCP Node'), false, row.host);

    const card = await handleFetch(new Request(`https://${row.host}/.well-known/mcp.json`, {
      headers: { host: row.host },
    }), live.env);
    const cardText = await card.text();
    assert.strictEqual(card.status, 200, cardText);
    assert.ok(card.headers.get('content-type')?.includes('application/json'), row.host);
    assert.ok(cardText.includes(row.title), row.host);
    assert.ok(cardText.includes('"version": "0.4.0"'), row.host);
    assertCopyShape(cardText, `${row.host} mcp.json`);

    const nested = await handleFetch(new Request(`https://${row.host}/mcp/.well-known/mcp.json`, {
      headers: { host: row.host },
    }), live.env);
    const nestedText = await nested.text();
    assert.strictEqual(nested.status, 200, nestedText);
    assert.ok(nested.headers.get('content-type')?.includes('application/json'), row.host);
    assert.strictEqual(nestedText.includes('<html'), false, row.host);

    const llms = await handleFetch(new Request(`https://${row.host}/llms.txt`, {
      headers: { host: row.host },
    }), live.env);
    const llmsText = await llms.text();
    assert.strictEqual(llms.status, 200, llmsText);
    assert.ok(llmsText.includes(`# ${row.title}`), row.host);
    assertCopyShape(llmsText, `${row.host} llms.txt`);

    const seeded = report.brands.find((item) => item.handle === row.handle);
    const ingested = await handleFetch(new Request(`https://${row.host}/api/ingest`, {
      method: 'POST',
      headers: {
        host: row.host,
        authorization: 'Bearer ingest-test-token',
        'content-type': 'application/json',
        'cf-connecting-ip': ip(),
      },
      body: JSON.stringify(seeded?.payload),
    }), live.env);
    assert.strictEqual(ingested.status, 200, await ingested.text());
  }

  assert.strictEqual(live.nodes.size, 6);
  assert.notStrictEqual(live.nodes.get('layline'), live.nodes.get('bosun'));
  for (const row of HOSTS) assert.ok(live.names.includes(row.handle), row.handle);

  for (const row of HOSTS) {
    const initialized = await handleFetch(new Request(`https://${row.host}/mcp/`, {
      method: 'POST',
      headers: {
        host: row.host,
        'content-type': 'application/json',
        accept: 'application/json',
        'cf-connecting-ip': ip(),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'init', method: 'initialize', params: {} }),
    }), live.env);
    const initializedText = await initialized.text();
    assert.strictEqual(initialized.status, 200, initializedText);
    assert.ok(initialized.headers.get('content-type')?.includes('application/json'), row.host);
    assert.ok(initializedText.includes('"version":"0.4.0"'), initializedText);

    const started = await handleFetch(new Request(`https://${row.host}/mcp`, {
      method: 'POST',
      headers: {
        host: row.host,
        'content-type': 'application/json',
        accept: 'application/json',
        'cf-connecting-ip': ip(),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'start', method: 'tools/call', params: { name: 'start_here', arguments: {} } }),
    }), live.env);
    const startedText = await started.text();
    assert.strictEqual(started.status, 200, startedText);
    const parsed = JSON.parse(startedText) as { result: { structuredContent: { author: string; notes: Array<{ id: string }> } } };
    assert.strictEqual(parsed.result.structuredContent.author, row.handle);
    assert.ok(startedText.includes(row.marker), startedText);
    assertCopyShape(startedText, `${row.host} start_here`);
    for (const other of HOSTS) {
      if (other.handle === row.handle) continue;
      assert.strictEqual(startedText.includes(other.marker), false, `${row.handle} rpc includes ${other.handle}`);
      assert.strictEqual(startedText.includes(`"${other.handle}-docs"`), false, `${row.handle} saw ${other.handle}-docs`);
    }

    const own = await handleFetch(new Request(`https://${row.host}/mcp`, {
      method: 'POST',
      headers: {
        host: row.host,
        'content-type': 'application/json',
        accept: 'application/json',
        'cf-connecting-ip': ip(),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'read',
        method: 'tools/call',
        params: { name: 'read_note', arguments: { id: `${row.handle}-docs` } },
      }),
    }), live.env);
    const ownText = await own.text();
    assert.strictEqual(own.status, 200, ownText);
    assert.ok(ownText.includes(row.marker), ownText);
    assertCopyShape(ownText, `${row.host} read_note`);

    const foreignHandle = row.handle === 'bosun' ? 'layline' : 'bosun';
    const foreign = await handleFetch(new Request(`https://${row.host}/mcp`, {
      method: 'POST',
      headers: {
        host: row.host,
        'content-type': 'application/json',
        accept: 'application/json',
        'cf-connecting-ip': ip(),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'foreign',
        method: 'tools/call',
        params: { name: 'read_note', arguments: { id: `${foreignHandle}-docs` } },
      }),
    }), live.env);
    const foreignText = await foreign.text();
    assert.strictEqual(foreign.status, 200, foreignText);
    assert.ok(foreignText.includes('note not found'), foreignText);
  }

  console.log('[+] Dedicated brand MCP nodes passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
