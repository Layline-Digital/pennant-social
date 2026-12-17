/**
 * Profit-protection rules for Pennant hosted MCP nodes.
 *
 * Search, teasers, and ingestion stay on this worker. No server-side model call.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import crypto from 'node:crypto';

export const LIMIT_MAX = 20;
export const SOLO_BYTES = 250 * 1024 * 1024;
export const NETWORK_BYTES = 1024 * 1024 * 1024;
export const SOLO_CHUNKS = 25000;
export const NETWORK_CHUNKS = 100000;
export const SOLO_WRITES_PER_DAY = 5000;
export const SOLO_UNAUTH_CALLS_PER_MONTH = 50000;
export const POSTS_PER_MINUTE = 60;
export const CACHE_SECONDS = 120;
export const FREE_NOTES_PER_DAY = 3;
export const PRIORITY_INBOX_CENTS = 500;
export const IMPORT_MAX_BYTES = 5 * 1024 * 1024;
export const IMPORT_TIMEOUT_MS = 5000;
export const IMPORT_FAILS_BEFORE_PAUSE = 3;
export const TEASER_CHARS = 280;
export const GRACE_MS = 7 * 24 * 60 * 60 * 1000;

export type McpPlan = 'mcp-solo' | 'mcp-network';
export type NoteVisibility = 'public' | 'supporter';

export class GuardrailError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const LLM_HOSTS = [
  'api.openai.com',
  'api.anthropic.com',
  'generativelanguage.googleapis.com',
  'api.groq.com',
  'openrouter.ai',
  'api.mistral.ai',
  'api.x.ai',
];

export function sha256Hex(value: string | Buffer): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function noteContentHash(note: { title: string; body: string; visibility: string; tags: string }): string {
  return sha256Hex([note.title, note.visibility, note.tags, note.body].join('\n'));
}

export function planCaps(plan: McpPlan): { bytes: number; chunks: number; writesPerDay: number | null } {
  if (plan === 'mcp-network') {
    return { bytes: NETWORK_BYTES, chunks: NETWORK_CHUNKS, writesPerDay: null };
  }
  return { bytes: SOLO_BYTES, chunks: SOLO_CHUNKS, writesPerDay: SOLO_WRITES_PER_DAY };
}

export function assertCapacity(input: {
  plan: McpPlan;
  bytes: number;
  chunks: number;
  addBytes: number;
  addChunks: number;
}): void {
  const caps = planCaps(input.plan);
  const nextBytes = input.bytes + input.addBytes;
  const nextChunks = input.chunks + input.addChunks;
  if (nextBytes > caps.bytes || nextChunks > caps.chunks) {
    const label = input.plan === 'mcp-solo' ? '250 MB or 25000 chunks' : '1 GB or 100000 chunks';
    throw new GuardrailError(413, 'quota', `quota exceeded for ${input.plan}: ${label}`);
  }
}

export function assertDailyWrites(plan: McpPlan, writesToday: number): void {
  const cap = planCaps(plan).writesPerDay;
  if (cap !== null && writesToday >= cap) {
    throw new GuardrailError(413, 'quota', `quota exceeded for ${plan}: ${cap} row writes per day`);
  }
}

export function hashesMatch(existing: string | null | undefined, next: string): boolean {
  return Boolean(existing) && existing === next;
}

export function assertLimitedSql(sql: string): void {
  const stripped = sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ').trim();
  const body = stripped.endsWith(';') ? stripped.slice(0, -1).trim() : stripped;
  if (/^(select|with)\b/i.test(body)) {
    if (body.includes(';')) {
      throw new GuardrailError(400, 'sql', 'SQL query requires LIMIT 20');
    }
    const limits = [...body.matchAll(/\blimit\s+(\d+)\b/gi)].map((match) => Number(match[1]));
    if (limits.length === 0) {
      throw new GuardrailError(400, 'sql', 'SQL query requires LIMIT 20');
    }
    if (limits.some((value) => value > LIMIT_MAX)) {
      throw new GuardrailError(400, 'sql', 'SQL LIMIT exceeds 20');
    }
    return;
  }
  if (body.includes(';') && !/^create\s+trigger\b/i.test(body)) {
    throw new GuardrailError(400, 'sql', 'SQL query requires LIMIT 20');
  }
}

export function isLlmHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase();
  return LLM_HOSTS.some((item) => host === item || host.endsWith(`.${item}`));
}

export function parseIpv4(address: string): number[] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address);
  if (!match) return null;
  const parts = match.slice(1).map((part) => Number(part));
  if (parts.some((part) => part > 255)) return null;
  return parts;
}

export function isPrivateOrLocalAddress(address: string): boolean {
  const raw = address.trim().toLowerCase().replace(/^\[|\]$/g, '');
  const mapped = raw.startsWith('::ffff:') ? raw.slice(7) : raw;
  const v4 = parseIpv4(mapped);
  if (v4) {
    const [a, b] = v4;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    return false;
  }
  if (raw === '::1' || raw === '::') return true;
  if (raw.startsWith('fe80:')) return true;
  if (raw.startsWith('fc') || raw.startsWith('fd')) return true;
  return false;
}

const LOCAL_HOSTS = new Set(['localhost', 'localhost.localdomain', 'metadata.google.internal']);

export function assertPublicHttpsUrl(input: string): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new GuardrailError(400, 'fetch', 'public HTTPS URL required');
  }
  if (url.protocol !== 'https:') {
    throw new GuardrailError(400, 'fetch', 'public HTTPS URL required');
  }
  if (url.username || url.password) {
    throw new GuardrailError(400, 'fetch', 'public HTTPS URL required');
  }
  const host = url.hostname.toLowerCase();
  if (LOCAL_HOSTS.has(host) || host.endsWith('.local') || host.endsWith('.localhost')) {
    throw new GuardrailError(400, 'fetch', 'public HTTPS URL required');
  }
  if (isLlmHost(host)) {
    throw new GuardrailError(400, 'fetch', 'server-side model calls are not used');
  }
  if (isPrivateOrLocalAddress(host)) {
    throw new GuardrailError(400, 'fetch', 'public HTTPS URL required');
  }
  return url;
}

export function isAudioOrVideo(contentType: string | null | undefined): boolean {
  const value = (contentType || '').split(';')[0].trim().toLowerCase();
  return value.startsWith('audio/') || value.startsWith('video/');
}

export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function utcMonth(ms: number): string {
  return new Date(ms).toISOString().slice(0, 7);
}

export function minuteBucket(ms: number): string {
  return String(Math.floor(ms / 60000));
}

export interface LeaveNoteDecision {
  ok: boolean;
  paid: boolean;
  reason?: string;
  email: 'immediate' | 'instant' | 'digest' | 'none';
}

export function decideLeaveNote(input: {
  pairingOk: boolean;
  turnstileOk: boolean;
  paidOk: boolean;
  freeToday: number;
  lastInstantMs: number | null;
  digestDay: string | null;
  nowMs: number;
}): LeaveNoteDecision {
  if (input.paidOk) {
    return { ok: true, paid: true, email: 'immediate' };
  }
  if (!input.pairingOk && !input.turnstileOk) {
    return { ok: false, paid: false, email: 'none', reason: 'pairing code or Turnstile token required' };
  }
  if (input.freeToday >= FREE_NOTES_PER_DAY) {
    return { ok: false, paid: false, email: 'none', reason: 'free notes are capped at 3 per day' };
  }
  const day = utcDay(input.nowMs);
  if (input.lastInstantMs === null || input.nowMs - input.lastInstantMs >= 60 * 60 * 1000) {
    return { ok: true, paid: false, email: 'instant' };
  }
  if (input.digestDay !== day) {
    return { ok: true, paid: false, email: 'digest' };
  }
  return { ok: true, paid: false, email: 'none' };
}

export function splitFrontmatter(markdown: string): { meta: Record<string, string>; body: string } {
  const text = markdown.replace(/^\uFEFF/, '');
  if (!text.startsWith('---\n') && !text.startsWith('---\r\n')) {
    return { meta: {}, body: text };
  }
  const newline = text.startsWith('---\r\n') ? 5 : 4;
  const rest = text.slice(newline);
  const end = rest.search(/\r?\n---\r?\n/);
  if (end < 0) return { meta: {}, body: text };
  const raw = rest.slice(0, end);
  const body = rest.slice(end).replace(/^\r?\n---\r?\n/, '');
  const meta: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    meta[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
  }
  return { meta, body };
}

export function markdownHeadings(markdown: string): string[] {
  return markdown
    .split(/\r?\n/)
    .map((line) => /^(#{1,6})\s+(.+?)\s*$/.exec(line))
    .filter((match): match is RegExpExecArray => Boolean(match))
    .map((match) => `${match[1]} ${match[2].trim()}`);
}

export function firstChars(value: string, count = TEASER_CHARS): string {
  return Array.from(value.replace(/\s+/g, ' ').trim()).slice(0, count).join('');
}

export function buildTeaser(input: { summary?: string; body: string }): { teaser: string; headings: string; outline: string[] } {
  const outline = markdownHeadings(input.body);
  const lead = firstChars((input.summary || '').trim() || input.body);
  const tree = outline.join('\n');
  const teaser = tree ? `${lead}\n\n${tree}` : lead;
  return { teaser, headings: tree, outline };
}

export function supportUrl(handle: string): string {
  return `https://pennant.laylinedigital.com/support/${encodeURIComponent(handle)}`;
}

export function cacheControl(): string {
  return `public, max-age=${CACHE_SECONDS}`;
}

export function unauthMonthlyCap(plan: McpPlan): number {
  if (plan === 'mcp-network') return SOLO_UNAUTH_CALLS_PER_MONTH * 5;
  return SOLO_UNAUTH_CALLS_PER_MONTH;
}
