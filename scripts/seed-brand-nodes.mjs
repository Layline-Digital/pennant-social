/**
 * Seeder for the six company and product MCP nodes.
 * Each payload carries only that brand's public notes.
 * The personal node stays on scripts/seed-tenant-zero.mjs.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';

const UPDATED_AT = '2026-12-17T00:00:00.000Z';

export const BRAND_HANDLES = ['layline', 'pennant', 'bosun', 'outrigger', 'fixdiyai', 'ap-multitool'];

export const BRAND_ENDPOINTS = {
  layline: 'https://mcp.laylinedigital.com',
  pennant: 'https://pennant.pennant.laylinedigital.com',
  bosun: 'https://mcp.bosunpkm.com',
  outrigger: 'https://outrigger.pennant.laylinedigital.com',
  fixdiyai: 'https://mcp.fixdiyai.com',
  'ap-multitool': 'https://mcp.accessparalegalservices.com',
};

const FORBIDDEN = [
  ['Alan', ' ', 'Woodyard'].join(''),
  ['Wood', 'yard'].join(''),
  ['M', 'eridian'].join(''),
  ['alan', 'woodyard', '.', 'photo'].join(''),
  ['see', 'what', 'sticks', '.', 'store'].join(''),
  ['pages', '.', 'dev'].join(''),
  '$1,500',
  '\u2014',
];

const LAYLINE_DEMOS = [
  'https://laylinedigital.com/demos/hoist-demo.mp4',
  'https://laylinedigital.com/demos/pennant-demo.mp4',
  'https://laylinedigital.com/demos/bosun-demo.mp4',
  'https://laylinedigital.com/demos/outrigger-demo.mp4',
  'https://laylinedigital.com/demos/fleet-demo.mp4',
];

export function forbiddenBrandTerms() {
  return FORBIDDEN.slice();
}

export function textHasForbiddenBrandTerm(text) {
  const lower = String(text).toLowerCase();
  return FORBIDDEN.some((term) => lower.includes(term.toLowerCase()));
}

function note(handle, slug, title, body, tags) {
  return {
    id: `${handle}-${slug}`,
    title,
    body,
    tags,
    visibility: 'public',
    summary: body.replace(/\s+/g, ' ').trim().slice(0, 280),
    source: 'seed',
    updatedAt: UPDATED_AT,
  };
}

function brandNotes(handle) {
  if (handle === 'layline') {
    return [
      note(handle, 'docs', 'Layline Digital overview', [
        '# Layline Digital',
        '',
        'Layline Digital builds and hosts the studio products published from this node.',
        '',
        'Home: https://laylinedigital.com',
        'Demo: https://laylinedigital.com/demos/hoist-demo.mp4',
      ].join('\n'), 'docs'),
      note(handle, 'catalog', 'Layline product catalog', [
        '# Product catalog',
        '',
        'The public catalog lists Pennant Social, Bosun PKM, Outrigger, FixDIYAi.com, and AP-Multitool.',
        '',
        'Catalog home: https://laylinedigital.com',
      ].join('\n'), 'docs'),
      note(handle, 'demos', 'Layline Studio demos', [
        '# Studio demos',
        '',
        ...LAYLINE_DEMOS.map((url) => `- ${url}`),
      ].join('\n'), 'docs'),
      note(handle, 'architecture', 'Layline node isolation', [
        '# Node isolation',
        '',
        'Each company product keeps a separate MCP node and a separate Durable Object. This node answers only for Layline Digital.',
      ].join('\n'), 'architecture'),
      note(handle, 'tools', 'Layline MCP tools', [
        '# MCP tools',
        '',
        'This node serves start_here, search, read_note, pair, leave_note, check_reply, and boost_creator over Streamable HTTP JSON-RPC.',
      ].join('\n'), 'tools'),
      note(handle, 'pricing', 'Layline checkout links', [
        '# Checkout',
        '',
        'Product pages and demo links start at https://laylinedigital.com',
      ].join('\n'), 'pricing'),
    ];
  }
  if (handle === 'pennant') {
    return [
      note(handle, 'docs', 'Pennant Social and Pennant MCP', [
        '# Pennant Social',
        '',
        'Pennant Social is the local broadcast deck. Pennant MCP hosts the public notes for one tenant.',
        '',
        'Onboarding: https://pennant.laylinedigital.com/mcp/',
      ].join('\n'), 'docs'),
      note(handle, 'architecture', 'Pennant MCP architecture', [
        '# Pennant MCP architecture',
        '',
        'Each tenant keeps notes in its own Durable Object SQLite database. Search uses FTS5.',
      ].join('\n'), 'architecture'),
      note(handle, 'tools', 'Pennant MCP tools', [
        '# Pennant MCP tools',
        '',
        'Call start_here, search, and read_note on this node. Onboarding asks for two public sources before the node is claimed.',
      ].join('\n'), 'tools'),
      note(handle, 'pricing', 'Pennant MCP plans', [
        '# Pennant MCP plans',
        '',
        'MCP Solo is $9/mo or $89/yr. MCP Network is $24/mo or $229/yr. There is no free hosted node.',
        '',
        'Plans and checkout: https://pennant.laylinedigital.com/mcp/',
      ].join('\n'), 'pricing'),
    ];
  }
  if (handle === 'bosun') {
    return [
      note(handle, 'docs', 'Bosun PKM overview', [
        '# Bosun PKM',
        '',
        'Bosun PKM is a local-first notebook. The public reading room is https://galley.bosunpkm.com/',
      ].join('\n'), 'docs'),
      note(handle, 'architecture', 'Bosun PKM architecture', [
        '# Bosun PKM architecture',
        '',
        'Each note is a Markdown file on the local disk. The note id is a UUIDv7. The file is the record. This node does not replace the local vault.',
      ].join('\n'), 'architecture'),
      note(handle, 'tools', 'Bosun PKM tools', [
        '# Bosun tools',
        '',
        'The galley publishes Markdown notes. This MCP node serves start_here, search, and read_note for those public notes.',
        '',
        'Galley: https://galley.bosunpkm.com/',
      ].join('\n'), 'tools'),
      note(handle, 'pricing', 'Bosun galley link', [
        '# Bosun galley',
        '',
        'Read the public notes at https://galley.bosunpkm.com/',
      ].join('\n'), 'pricing'),
    ];
  }
  if (handle === 'outrigger') {
    return [
      note(handle, 'docs', 'Outrigger v0.2.0 and v0.3.0', [
        '# Outrigger',
        '',
        'Outrigger v0.2.0 ships a Python CLI and a GitHub Action. Outrigger v0.3.0 adds a stdio MCP proxy.',
        'An out-of-scope path returns JSON-RPC -32602 and is not forwarded.',
        '',
        'Docs: https://laylinedigital.com/outrigger',
      ].join('\n'), 'docs'),
      note(handle, 'architecture', 'Outrigger JSON-RPC -32602 path gate', [
        '# Outrigger path gate',
        '',
        'The stdio MCP proxy checks tool paths before it forwards a call. An out-of-scope path returns JSON-RPC -32602 and is not forwarded.',
        '',
        'The v0.2.0 CLI and GitHub Action compare git diff paths with a task manifest and fail closed when a path leaves that manifest.',
      ].join('\n'), 'architecture'),
      note(handle, 'tools', 'Outrigger CLI, Action, and proxy', [
        '# Outrigger tools',
        '',
        'v0.2.0 tools: Python CLI and GitHub Action.',
        'v0.3.0 tool: stdio MCP proxy with a JSON-RPC -32602 path gate.',
      ].join('\n'), 'tools'),
      note(handle, 'pricing', 'Outrigger docs link', [
        '# Outrigger docs',
        '',
        'Release notes stay at https://laylinedigital.com/outrigger',
      ].join('\n'), 'pricing'),
    ];
  }
  if (handle === 'fixdiyai') {
    return [
      note(handle, 'docs', 'FixDIYAi.com overview', [
        '# FixDIYAi.com',
        '',
        'FixDIYAi.com takes a diagnostic for a repair and sends the job to checkout.',
        '',
        'Site: https://fixdiyai.com',
        'Diagnostic: https://fixdiyai.com/diagnostic/',
      ].join('\n'), 'docs'),
      note(handle, 'architecture', 'FixDIYAi.com diagnostic intake', [
        '# FixDIYAi.com intake',
        '',
        'Start with the diagnostic form. The pay step comes after the diagnostic. This node does not quote a single fixed refit price.',
        '',
        'Diagnostic: https://fixdiyai.com/diagnostic/',
      ].join('\n'), 'architecture'),
      note(handle, 'tools', 'FixDIYAi.com intake tools', [
        '# FixDIYAi.com tools',
        '',
        'Use the diagnostic form to describe the repair. This MCP node serves start_here, search, and read_note for the public intake notes.',
      ].join('\n'), 'tools'),
      note(handle, 'pricing', 'FixDIYAi.com pay link', [
        '# FixDIYAi.com checkout',
        '',
        'Diagnostic: https://fixdiyai.com/diagnostic/',
        'Pay: https://fixdiyai.com/pay',
      ].join('\n'), 'pricing'),
    ];
  }
  if (handle === 'ap-multitool') {
    return [
      note(handle, 'docs', 'AP-Multitool v1.0.1 overview', [
        '# AP-Multitool',
        '',
        'AP-Multitool v1.0.1 is a local legal production desk.',
        '',
        'Product: https://software.accessparalegalservices.com/',
      ].join('\n'), 'docs'),
      note(handle, 'architecture', 'AP-Multitool Ed25519 license check', [
        '# AP-Multitool license check',
        '',
        'License checks use Ed25519 on the workstation. Production files stay on that machine.',
      ].join('\n'), 'architecture'),
      note(handle, 'tools', 'AP-Multitool production desk', [
        '# AP-Multitool production desk',
        '',
        'The desk strips metadata, applies redaction, stamps Bates numbers, and builds exhibit binders. The v1.0.1 license check is Ed25519.',
      ].join('\n'), 'tools'),
      note(handle, 'pricing', 'AP-Multitool checkout', [
        '# AP-Multitool checkout',
        '',
        'Product details and checkout: https://software.accessparalegalservices.com/',
      ].join('\n'), 'pricing'),
    ];
  }
  throw new Error(`unknown brand: ${handle}`);
}

export function brandPayload(handle) {
  if (!BRAND_HANDLES.includes(handle)) throw new Error(`unknown brand: ${handle}`);
  return {
    source: 'pennant-hoist',
    handle,
    plan: 'mcp-solo',
    notes: brandNotes(handle),
  };
}

export function forbiddenBrandHits(payloads) {
  const hits = [];
  for (const payload of payloads) {
    const serialized = JSON.stringify(payload);
    for (const term of FORBIDDEN) {
      if (serialized.toLowerCase().includes(term.toLowerCase())) hits.push(term);
    }
  }
  return hits;
}

export function assertBrandPayloadsSafe(payloads) {
  const hits = forbiddenBrandHits(payloads);
  if (hits.length) {
    throw new Error(`brand payload failed isolation check: ${hits.join(', ')}`);
  }
}

export function planBrandSeed(brand = 'all') {
  if (brand !== 'all' && !BRAND_HANDLES.includes(brand)) {
    throw new Error(`unknown brand: ${brand}`);
  }
  const handles = brand === 'all' ? BRAND_HANDLES.slice() : [brand];
  const brands = handles.map((handle) => {
    const payload = brandPayload(handle);
    return {
      handle,
      endpoint: BRAND_ENDPOINTS[handle],
      notes: payload.notes.length,
      payload,
    };
  });
  const payloads = brands.map((item) => item.payload);
  return {
    brands,
    payloads,
    forbiddenHits: forbiddenBrandHits(payloads).length,
  };
}

export function formatDryRun(report, mode = 'skipped') {
  return [
    `brands: ${report.brands.length}`,
    `forbidden_hits: ${report.forbiddenHits}`,
    `push: ${mode}`,
    ...report.brands.map((item) => `${item.handle}: notes=${item.notes} endpoint=${item.endpoint}`),
  ].join('\n');
}

export function brandArg(argv) {
  const index = argv.indexOf('--brand');
  if (index === -1) return 'all';
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) throw new Error('--brand needs a handle or all');
  return value;
}

async function pushBrand(item) {
  assertBrandPayloadsSafe([item.payload]);
  const token = process.env.PENNANT_MCP_INGEST_TOKEN;
  if (!token) throw new Error('PENNANT_MCP_INGEST_TOKEN is required for --push');
  const response = await fetch(`${item.endpoint}/api/ingest`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(item.payload),
  });
  if (!response.ok) throw new Error(`ingest failed for ${item.handle}: ${response.status}`);
}

async function main() {
  const dryRun = process.argv.includes('--dry-run') || !process.argv.includes('--push');
  const report = planBrandSeed(brandArg(process.argv));
  assertBrandPayloadsSafe(report.payloads);
  if (report.forbiddenHits > 0) {
    console.log(formatDryRun(report, 'skipped'));
    process.exitCode = 1;
    return;
  }
  if (dryRun) {
    console.log(formatDryRun(report, 'skipped'));
    return;
  }
  for (const item of report.brands) await pushBrand(item);
  console.log(formatDryRun(report, 'sent'));
}

const entry = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (import.meta.url === entry) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : 'seed failed');
    process.exitCode = 1;
  });
}
