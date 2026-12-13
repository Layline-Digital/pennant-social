/**
 * Read-only seeder for Tenant #0, mcp.alanwoodyard.com.
 * Author metadata is Alan Woodyard. The script never writes the vault.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { GALLEY_URL, STUDIO_DEMOS, tenantZeroSeedNotes } from '../workers/pennant-mcp/src/tenant-zero-tools.ts';

const DEFAULT_VAULT = 'C:\\dev\\vaults\\02-garden\\03 Published';
const FORBIDDEN = [
  ['M', 'eridian'].join(''),
  ['see', 'what', 'sticks', '.', 'store'].join(''),
  ['alan', 'woodyard', '.', 'photo'].join(''),
  ['pages', '.', 'dev'].join(''),
];

export function forbiddenTerms() {
  return FORBIDDEN.slice();
}

export function textHasForbidden(text) {
  const lower = text.toLowerCase();
  return FORBIDDEN.some((term) => lower.includes(term.toLowerCase()));
}

function walkMarkdown(dir, out) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkMarkdown(full, out);
      continue;
    }
    if (!/\.(md|markdown)$/i.test(entry.name)) continue;
    out.push(full);
  }
}

export function planSeed(options = {}) {
  const vaultDir = options.vaultDir || process.env.PENNANT_VAULT || DEFAULT_VAULT;
  const files = [];
  walkMarkdown(vaultDir, files);
  let kept = 0;
  let dropped = 0;
  const vaultNotes = [];
  for (const file of files) {
    const raw = fs.readFileSync(file);
    const text = raw.toString('utf8');
    if (textHasForbidden(text) || textHasForbidden(file)) {
      dropped += 1;
      continue;
    }
    kept += 1;
    vaultNotes.push({
      id: path.basename(file).replace(/\.(md|markdown)$/i, ''),
      title: path.basename(file),
      body: text,
      source: 'vault',
    });
  }
  const seed = tenantZeroSeedNotes();
  const payload = {
    source: 'pennant-hoist',
    handle: 'alanwoodyard',
    author: 'Alan Woodyard',
    plan: 'mcp-solo',
    notes: [...seed, ...vaultNotes],
  };
  const serialized = JSON.stringify(payload);
  const excludedHits = textHasForbidden(serialized) ? 1 : 0;
  return {
    tenant: 'alanwoodyard',
    author: 'Alan Woodyard',
    vaultDir,
    scanned: files.length,
    kept,
    dropped,
    seedNotes: seed.length,
    brands: 7,
    demos: STUDIO_DEMOS.length,
    supporterNotes: seed.filter((note) => note.visibility === 'supporter').length,
    excludedHits,
    galley: GALLEY_URL,
    payload,
  };
}

export function formatDryRun(report) {
  return [
    'tenant: alanwoodyard',
    'author: Alan Woodyard',
    `vault_scanned: ${report.scanned}`,
    `vault_kept: ${report.kept}`,
    `vault_dropped: ${report.dropped}`,
    `seed_notes: ${report.seedNotes}`,
    `brands: ${report.brands}`,
    `demos: ${report.demos}`,
    `supporter_notes: ${report.supporterNotes}`,
    `excluded_hits: ${report.excludedHits}`,
    'push: skipped',
  ].join('\n');
}

async function pushPayload(report) {
  const token = process.env.PENNANT_MCP_INGEST_TOKEN;
  if (!token) {
    throw new Error('PENNANT_MCP_INGEST_TOKEN is required for --push');
  }
  const response = await fetch('https://mcp.alanwoodyard.com/api/ingest', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(report.payload),
  });
  if (!response.ok) {
    throw new Error(`ingest failed: ${response.status}`);
  }
}

async function main() {
  const dryRun = process.argv.includes('--dry-run') || !process.argv.includes('--push');
  const report = planSeed();
  console.log(formatDryRun(report));
  if (report.excludedHits > 0) {
    process.exitCode = 1;
    return;
  }
  if (!dryRun) await pushPayload(report);
}

const entry = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (import.meta.url === entry) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : 'seed failed');
    process.exitCode = 1;
  });
}
