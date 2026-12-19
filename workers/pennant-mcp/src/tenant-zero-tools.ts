/**
 * Tenant #0 tools and the shipped public corpus for Alan Woodyard.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import { supportUrl, type NoteVisibility } from './guardrails.ts';

export const TENANT_ZERO_HANDLE = 'alanwoodyard';
export const TENANT_ZERO_AUTHOR = 'Alan Woodyard';
export const GALLEY_URL = 'https://galley.bosunpkm.com';

export const STUDIO_DEMOS = [
  'https://laylinedigital.com/demos/hoist-demo.mp4',
  'https://laylinedigital.com/demos/pennant-demo.mp4',
  'https://laylinedigital.com/demos/bosun-demo.mp4',
  'https://laylinedigital.com/demos/outrigger-demo.mp4',
  'https://laylinedigital.com/demos/fleet-demo.mp4',
];

export const BRANDS = [
  { name: 'Alan Woodyard', url: 'https://alanwoodyard.com' },
  { name: 'Layline Digital', url: 'https://laylinedigital.com' },
  { name: 'Bosun PKM', url: GALLEY_URL },
  { name: 'Outrigger', url: 'https://laylinedigital.com/outrigger' },
  { name: 'Pennant Social', url: 'https://pennant.laylinedigital.com' },
  { name: 'AP-Multitool', url: 'https://laylinedigital.com/ap-multitool' },
  { name: 'FixDIYAi.com', url: 'https://fixdiyai.com' },
];

export interface CorpusNote {
  id: string;
  title: string;
  body: string;
  tags: string;
  visibility: NoteVisibility;
  summary: string;
  source: string;
  updatedAt: string;
}

export interface PublicCard {
  id: string;
  title: string;
  tags: string;
  headings: string;
  teaser: string;
  visibility: NoteVisibility;
}

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: { type: 'object'; properties: Record<string, unknown>; additionalProperties: boolean };
}

const GAP = 'not in my shipped public corpus yet';

export const TENANT_ZERO_TOOLS: ToolSpec[] = [
  { name: 'start_here', description: 'Public titles, tags, headings, and teasers.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'search', description: 'Search titles, tags, headings, and teasers.', inputSchema: { type: 'object', properties: { query: { type: 'string' } }, additionalProperties: false } },
  { name: 'read_note', description: 'Read a public note, or a supporter note when the key checks out.', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, additionalProperties: false } },
  { name: 'check_role_fit', description: 'Say whether a role is covered by the shipped public notes.', inputSchema: { type: 'object', properties: { role: { type: 'string' } }, additionalProperties: false } },
  { name: 'guardrail_demo', description: 'Plain-English tour of the six profit-protection rules.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'decisions', description: 'Senior decisions and ADRs from the public corpus.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'you_make_the_call', description: 'A decision prompt with the facts, and the call is yours.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'war_stories', description: 'Field notes from shipped work.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'vibe_code_check', description: 'Deterministic checks for a pasted snippet.', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, additionalProperties: false } },
  { name: 'workflow_recipes', description: 'Bite-sized notes from Building Reliable AI Coding Workflows.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'whats_shipping', description: 'GitHub digest and shipping notes after the delay window.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'pair', description: 'Issue a pairing code for the Hoist push bridge.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'leave_note', description: 'Leave a note for the creator. Free notes need a pairing code or Turnstile token.', inputSchema: { type: 'object', properties: { body: { type: 'string' }, author: { type: 'string' }, pairingCode: { type: 'string' }, turnstileToken: { type: 'string' }, l402: { type: 'string' } }, additionalProperties: false } },
  { name: 'check_reply', description: 'Check one inbox note by id.', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, additionalProperties: false } },
  { name: 'boost_creator', description: 'Lightning and Value-for-Value boost with a 0% platform fee.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
];

export function toolsForHandle(handle: string): ToolSpec[] {
  if (handle === TENANT_ZERO_HANDLE) return TENANT_ZERO_TOOLS;
  const shared = new Set(['start_here', 'search', 'read_note', 'pair', 'leave_note', 'check_reply', 'boost_creator']);
  return TENANT_ZERO_TOOLS.filter((tool) => shared.has(tool.name));
}

export function tenantZeroSeedNotes(): CorpusNote[] {
  const workflow = (id: string, title: string, body: string): CorpusNote => ({
    id,
    title,
    body: `# ${title}\n\n${body}\n\nAuthor: ${TENANT_ZERO_AUTHOR}`,
    tags: 'workflow ai-coding nugget',
    visibility: 'public',
    summary: body,
    source: 'seed',
    updatedAt: '2026-11-01T00:00:00.000Z',
  });
  return [
    workflow('workflow-worktree', 'One task, one worktree', 'Keep the change in one worktree and one branch. A second checkout is for a second task.'),
    workflow('workflow-failing-test', 'Read the failing test first', 'Open the failing assertion before you edit. The test names the behavior you still owe.'),
    workflow('workflow-small-diff', 'Keep the diff small', 'A reviewer should be able to read the patch in one sitting. Split drive-by edits into their own change.'),
    workflow('workflow-name-the-command', 'Name the command and the result', 'Write down the command you ran and the exit you saw. A story without the command is a guess.'),
    workflow('workflow-read-the-file', 'Read the file you are about to change', 'Load the surrounding function before you type. The local pattern is the spec.'),
    {
      id: 'brand-roster',
      title: 'Seven brands on the mast',
      body: [
        '# Seven brands on the mast',
        '',
        ...BRANDS.map((brand) => `- ${brand.name}: ${brand.url}`),
        '',
        `Bosun PKM galley: ${GALLEY_URL}`,
        `Author: ${TENANT_ZERO_AUTHOR}`,
      ].join('\n'),
      tags: 'brands layline bosun pennant',
      visibility: 'public',
      summary: 'Alan Woodyard, Layline Digital, Bosun PKM, Outrigger, Pennant Social, AP-Multitool, and FixDIYAi.com.',
      source: 'seed',
      updatedAt: '2026-11-02T00:00:00.000Z',
    },
    {
      id: 'adr-sqlite-edge',
      title: 'ADR: SQLite on the tenant node',
      body: [
        '# ADR: SQLite on the tenant node',
        '',
        'Status: accepted',
        '',
        'The tenant node keeps notes in Durable Object SQLite. Search is FTS5. A second hosted database is not part of this design.',
        '',
        `Author: ${TENANT_ZERO_AUTHOR}`,
      ].join('\n'),
      tags: 'adr decisions',
      visibility: 'public',
      summary: 'Notes live in Durable Object SQLite with FTS5.',
      source: 'seed',
      updatedAt: '2026-10-15T00:00:00.000Z',
    },
    {
      id: 'war-story-hash-before-write',
      title: 'Hash the body before the write',
      body: [
        '# Hash the body before the write',
        '',
        'A sync job hashed the note, found the same SHA-256, and skipped the row. The daily write cap stayed intact and the node did not churn the same paragraph all afternoon.',
        '',
        `Author: ${TENANT_ZERO_AUTHOR}`,
      ].join('\n'),
      tags: 'war_stories adr',
      visibility: 'public',
      summary: 'Same hash, no write.',
      source: 'seed',
      updatedAt: '2026-10-20T00:00:00.000Z',
    },
    {
      id: 'github-digest',
      title: 'GitHub digest, 36 hour delay',
      body: [
        '# GitHub digest, 36 hour delay',
        '',
        'Public READMEs, releases, and ADRs wait 36 hours before they land in this node. The window is configurable from 24 to 48 hours.',
        '',
        'Shipped: tenant node routes, supporter teasers, and the Hoist push bridge.',
        '',
        `Author: ${TENANT_ZERO_AUTHOR}`,
      ].join('\n'),
      tags: 'github shipping digest',
      visibility: 'public',
      summary: 'A 36 hour delay sits between GitHub and this node.',
      source: 'github',
      updatedAt: '2026-12-10T00:00:00.000Z',
    },
    {
      id: 'social-dispatch-deck',
      title: 'Dispatch: local deck, public notes',
      body: [
        '# Dispatch: local deck, public notes',
        '',
        'Pennant still posts from the local deck. This node only serves notes I already chose to publish.',
        '',
        `Author: ${TENANT_ZERO_AUTHOR}`,
      ].join('\n'),
      tags: 'social dispatch',
      visibility: 'public',
      summary: 'The node serves notes that were already published.',
      source: 'social',
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
    {
      id: 'social-dispatch-bosun',
      title: 'Dispatch: Bosun galley',
      body: [
        '# Dispatch: Bosun galley',
        '',
        `Bosun PKM stays at ${GALLEY_URL}.`,
        '',
        `Author: ${TENANT_ZERO_AUTHOR}`,
      ].join('\n'),
      tags: 'social dispatch bosun',
      visibility: 'public',
      summary: `Bosun PKM is at ${GALLEY_URL}.`,
      source: 'social',
      updatedAt: '2026-12-02T00:00:00.000Z',
    },
    {
      id: 'studio-demos',
      title: 'Layline Studio demos',
      body: ['# Layline Studio demos', '', ...STUDIO_DEMOS.map((url) => `- ${url}`), '', `Author: ${TENANT_ZERO_AUTHOR}`].join('\n'),
      tags: 'video demos layline',
      visibility: 'public',
      summary: 'Five Layline Studio demo links.',
      source: 'seed',
      updatedAt: '2026-11-20T00:00:00.000Z',
    },
    {
      id: 'decision-ship-or-hold',
      title: 'You make the call: ship the teaser',
      body: [
        '# You make the call: ship the teaser',
        '',
        'A supporter note can show a 280 character teaser and the heading tree, or it can stay off the index.',
        '',
        'Option A: index the teaser. Option B: hide the title until the supporter key is present.',
        '',
        'I shipped option A. You can still choose B on your own node.',
        '',
        `Author: ${TENANT_ZERO_AUTHOR}`,
      ].join('\n'),
      tags: 'decision adr',
      visibility: 'public',
      summary: 'Index the teaser, or hide the title. The call is yours.',
      source: 'seed',
      updatedAt: '2026-11-18T00:00:00.000Z',
    },
    {
      id: 'architect-vault',
      title: 'Architect Vault',
      body: [
        '# Architect Vault',
        '',
        '## Map',
        '',
        'VAULT-PAID-BODY',
        '',
        'The paid section lists the vault map for Alan Woodyard.',
        '',
        '## Hours',
        '',
        'Office hours sit with the supporter key.',
      ].join('\n'),
      tags: 'supporter vault',
      visibility: 'supporter',
      summary: 'A supporter note from Alan Woodyard. The public teaser stops here.',
      source: 'seed',
      updatedAt: '2026-12-05T00:00:00.000Z',
    },
  ];
}

export function guardrailDemoText(): string {
  return [
    'Six rules keep a Pennant MCP node from eating the margin.',
    '1. Search, teasers, and ingestion do not call a hosted model. The node hashes, stores, and matches text on its own.',
    '2. Each tenant keeps notes, FTS5, the queue, sync state, rate counters, and the inbox in Durable Object SQLite.',
    '3. Solo stops at 250 MB and 25000 chunks. Network stops at 1 GB and 100000 chunks. A write past the cap returns a quota error.',
    '4. A matching SHA-256 skips the row. Solo allows 5000 row writes per day. Every read query uses LIMIT 20.',
    '5. The edge counts requests before it wakes the Durable Object. Discovery responses cache from 60 to 300 seconds. POST is capped at 60 per minute per IP, and a Solo node allows 50000 unauthenticated MCP calls per month. Past the cap, the edge returns a cached HTTP 429.',
    '6. Importers fetch public HTTPS only. Private, loopback, and link-local addresses are refused. Audio and video types are refused. The body stops at 5 MB. The timer stops at 5 seconds. Three failures pause that source.',
    'Supporter notes return a teaser, the heading outline, and a support URL until an Ed25519 supporter key or an L402 token checks out.',
    'Free inbox notes need a pairing code or a Turnstile token, and they stop at 3 per day. Creator mail is at most one instant note per hour plus one daily digest. A paid inbox note at $5.00 or more alerts immediately.',
    'After a Stripe cancel or unpaid invoice, the node waits 7 days. Then sync stops, the custom hostname is deleted, a 30 day SQLite backup is stored, and the tenant storage is removed.',
  ].join('\n');
}

export function publicTitle(raw: string): string {
  let title = String(raw || '').trim().replace(/\.(?:md|markdown)$/i, '').trim();
  title = title.replace(/\bThe Sovereign Contact Graph\b/gi, 'The Contact Graph');
  title = title.replace(/\bSovereign Contact Graph\b/gi, 'Contact Graph');
  return title || 'Untitled';
}

export function stripLeadingFrontmatter(value: string): string {
  const text = String(value || '').replace(/^\uFEFF/, '');
  const multiline = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (multiline && /(?:^|\n)\s*(?:title|blog|date|tags|draft|visibility)\s*:/i.test(multiline[1])) {
    return text.slice(multiline[0].length);
  }
  const collapsed = /^---\s+([\s\S]*?)\s+---(?:\s+|$)/.exec(text);
  if (collapsed && /\b(?:title|blog|date|tags|draft|visibility)\s*:/i.test(collapsed[1])) {
    return text.slice(collapsed[0].length);
  }
  return text;
}

export function publicTeaser(raw: string, fallback = ''): string {
  const cleaned = stripLeadingFrontmatter(raw).trim();
  return cleaned || String(fallback || '').trim();
}

export function publicCard(note: { id: string; title: string; tags: string; headings: string; teaser: string; visibility: NoteVisibility }): PublicCard {
  const title = publicTitle(note.title);
  return {
    id: note.id,
    title,
    tags: note.tags,
    headings: note.headings,
    teaser: publicTeaser(note.teaser, note.headings || title),
    visibility: note.visibility,
  };
}

function sanitizeTitledRecord(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const record = { ...(value as Record<string, unknown>) };
  if (typeof record.title === 'string') record.title = publicTitle(record.title);
  if (typeof record.teaser === 'string') {
    record.teaser = publicTeaser(record.teaser, typeof record.title === 'string' ? record.title : '');
  }
  return record;
}

export function sanitizeStartHereValue(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const payload = { ...(value as Record<string, unknown>) };
  if (Array.isArray(payload.notes)) payload.notes = payload.notes.map(sanitizeTitledRecord);
  if (payload.prompt) payload.prompt = sanitizeTitledRecord(payload.prompt);
  return payload;
}

export function sanitizeCachedStartHereBody(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as {
      result?: {
        content?: Array<{ type?: string; text?: string }>;
        structuredContent?: unknown;
      };
    };
    if (!parsed || typeof parsed !== 'object' || !parsed.result) return raw;
    if (parsed.result.structuredContent !== undefined) {
      parsed.result.structuredContent = sanitizeStartHereValue(parsed.result.structuredContent);
    }
    if (Array.isArray(parsed.result.content)) {
      parsed.result.content = parsed.result.content.map((part) => {
        if (!part || typeof part.text !== 'string') return part;
        try {
          return { ...part, text: JSON.stringify(sanitizeStartHereValue(JSON.parse(part.text))) };
        } catch {
          return part;
        }
      });
    }
    return JSON.stringify(parsed);
  } catch {
    return raw;
  }
}

export function roleFit(role: string, cards: PublicCard[]): { fit: string; matches: string[] } {
  const needle = role.trim().toLowerCase();
  if (!needle) return { fit: GAP, matches: [] };
  const matches = cards.filter((card) => {
    const hay = `${card.title} ${card.tags} ${card.teaser}`.toLowerCase();
    return needle.split(/\s+/).every((part) => part.length > 1 && hay.includes(part));
  });
  if (matches.length === 0) return { fit: GAP, matches: [] };
  return { fit: 'covered in the shipped public corpus', matches: matches.map((card) => card.title) };
}

export function vibeCodeCheck(text: string): { ok: boolean; findings: string[] } {
  const findings: string[] = [];
  if (/https?:\/\/(?:127\.|10\.|192\.168\.|localhost|169\.254\.)/i.test(text)) {
    findings.push('The snippet points at a private or loopback address.');
  }
  if (/api\.openai\.com|api\.anthropic\.com/i.test(text)) {
    findings.push('The snippet calls a hosted model. This node does not.');
  }
  if (!/\b(test|assert|spec)\b/i.test(text)) {
    findings.push('The snippet does not mention a test.');
  }
  if (/\b(sk-|ghp_|xox[baprs]-)\b/.test(text)) {
    findings.push('The snippet looks like it contains a credential.');
  }
  if (findings.length === 0) findings.push('No deterministic findings.');
  return { ok: findings.length === 1 && findings[0] === 'No deterministic findings.', findings };
}

export function boostCreator(handle: string): { creator: string; platformFeePercent: number; rails: string[]; address: string; supportUrl: string } {
  return {
    creator: handle === TENANT_ZERO_HANDLE ? TENANT_ZERO_AUTHOR : handle,
    platformFeePercent: 0,
    rails: ['lightning', 'v4v'],
    address: 'pennant@laylinedigital.com',
    supportUrl: supportUrl(handle),
  };
}

export function filterByTag(cards: PublicCard[], tag: string): PublicCard[] {
  return cards.filter((card) => card.tags.split(/\s+/).includes(tag)).slice(0, 20);
}

export const ROLE_FIT_GAP = GAP;
