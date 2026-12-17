/**
 * Public source importers for Pennant MCP.
 *
 * Public HTTPS only. Audio and video responses are refused.
 * A source pauses after 3 failures. Copies of Markdown are filtered here.
 * Source files are never written. Search, teasers, and ingestion do not call a model.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import zlib from 'node:zlib';
import {
  GuardrailError,
  IMPORT_FAILS_BEFORE_PAUSE,
  IMPORT_MAX_BYTES,
  IMPORT_TIMEOUT_MS,
  assertPublicHttpsUrl,
  buildTeaser,
  isAudioOrVideo,
  isPrivateOrLocalAddress,
  sha256Hex,
  splitFrontmatter,
} from './guardrails.ts';

export type ImportKind =
  | 'rss'
  | 'atom'
  | 'jsonfeed'
  | 'substack'
  | 'ghost'
  | 'wordpress'
  | 'medium'
  | 'podcast'
  | 'bluesky'
  | 'mastodon'
  | 'nostr'
  | 'twitter'
  | 'linkedin'
  | 'github'
  | 'markdown'
  | 'obsidian'
  | 'evernote'
  | 'notion'
  | 'youtube';

export interface DraftNote {
  id: string;
  title: string;
  body: string;
  tags: string;
  visibility: 'public' | 'supporter';
  summary: string;
  source: string;
  updatedAt: string;
}

export interface ImportSourceState {
  id: string;
  kind: ImportKind;
  url: string;
  etag: string | null;
  contentHash?: string | null;
  failures: number;
  paused: boolean;
  delayHours?: number;
}

export interface ImportReport {
  kind: string;
  status: 'imported' | 'unchanged' | 'skipped' | 'paused' | 'fallback' | 'error';
  count: number;
  skipped: boolean;
  paused: boolean;
  reason: string;
}

export interface TranscriptCue {
  start: string;
  end: string;
  text: string;
}

export interface FetchPublicResult {
  status: number;
  etag: string | null;
  contentType: string | null;
  body: Uint8Array;
}

export interface FetchPublicOptions {
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  resolveHost?: (hostname: string) => Promise<string[]>;
}

function safeIso(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return undefined;
  return new Date(ms).toISOString();
}

function slug(value: string): string {
  const cleaned = value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return cleaned.slice(0, 80) || 'note';
}

function decodeXml(value: string): string {
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function stripTags(value: string): string {
  return decodeXml(value.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function blocks(xml: string, tag: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, 'gi');
  let match: RegExpExecArray | null;
  while ((match = re.exec(xml))) out.push(match[1]);
  return out;
}

function tagText(block: string, tag: string): string {
  const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, 'i');
  const match = re.exec(block);
  return match ? decodeXml(match[1]).trim() : '';
}

function attr(block: string, tag: string, name: string): string {
  const re = new RegExp(`<${tag}\\b[^>]*\\b${name}\\s*=\\s*["']([^"']+)["'][^>]*>`, 'i');
  const match = re.exec(block);
  return match ? decodeXml(match[1]) : '';
}

export function clampDelayHours(value: number | undefined): number {
  const n = Number.isFinite(value) ? Number(value) : 36;
  if (n < 24) return 24;
  if (n > 48) return 48;
  return n;
}

export function githubVisible(publishedAt: string, nowMs: number, delayHours: number | undefined): boolean {
  const published = Date.parse(publishedAt);
  if (Number.isNaN(published)) return false;
  const delay = clampDelayHours(delayHours);
  return nowMs >= published + delay * 60 * 60 * 1000;
}

export function blueskyFeedUrl(handle: string): string {
  const actor = handle.trim().replace(/^@/, '');
  if (!/^[A-Za-z0-9._-]{1,80}$/.test(actor)) {
    throw new GuardrailError(400, 'fetch', 'public HTTPS URL required');
  }
  return `https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed?actor=${encodeURIComponent(actor)}`;
}

export function conditionalHeaders(etag: string | null | undefined): Record<string, string> {
  return etag ? { 'If-None-Match': etag } : {};
}

const BECH32_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';

function bech32Polymod(values: number[]): number {
  const generators = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const value of values) {
    const top = chk >> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ value;
    for (let i = 0; i < 5; i += 1) {
      if ((top >> i) & 1) chk ^= generators[i];
    }
  }
  return chk;
}

function bech32HrpExpand(hrp: string): number[] {
  const out: number[] = [];
  for (const char of hrp) out.push(char.charCodeAt(0) >> 5);
  out.push(0);
  for (const char of hrp) out.push(char.charCodeAt(0) & 31);
  return out;
}

function convertBits(data: number[], from: number, to: number): number[] | null {
  let acc = 0;
  let bits = 0;
  const maxv = (1 << to) - 1;
  const out: number[] = [];
  for (const value of data) {
    acc = (acc << from) | value;
    bits += from;
    while (bits >= to) {
      bits -= to;
      out.push((acc >> bits) & maxv);
    }
  }
  if (bits >= from || ((acc << (to - bits)) & maxv)) return null;
  return out;
}

export function npubToHex(pubkey: string): string {
  const value = pubkey.trim().toLowerCase();
  if (/^[0-9a-f]{64}$/.test(value)) return value;
  const sep = value.lastIndexOf('1');
  if (!value.startsWith('npub1') || sep < 1) {
    throw new GuardrailError(400, 'fetch', 'nostr pubkey required');
  }
  const hrp = value.slice(0, sep);
  const data: number[] = [];
  for (const char of value.slice(sep + 1)) {
    const index = BECH32_CHARSET.indexOf(char);
    if (index < 0) throw new GuardrailError(400, 'fetch', 'nostr pubkey required');
    data.push(index);
  }
  if (data.length < 7 || bech32Polymod(bech32HrpExpand(hrp).concat(data)) !== 1) {
    throw new GuardrailError(400, 'fetch', 'nostr pubkey required');
  }
  const bytes = convertBits(data.slice(0, -6), 5, 8);
  if (!bytes || bytes.length !== 32) throw new GuardrailError(400, 'fetch', 'nostr pubkey required');
  return bytes.map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function nostrEventsUrl(pubkey: string): string {
  const hex = npubToHex(pubkey);
  return `https://api.nostr.band/v0/events?authors=${hex}&kinds=1,30023`;
}

function withFeedPath(input: string, suffix: string): string {
  const url = assertPublicHttpsUrl(input.trim());
  const path = url.pathname.replace(/\/$/, '');
  if (new RegExp(`${suffix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i').test(path)) return url.toString();
  return `${url.origin}${path}${suffix}`;
}

export function substackFeedUrl(input: string): string {
  const url = assertPublicHttpsUrl(input.trim());
  if (/\/feed\/?$/i.test(url.pathname)) return url.toString();
  return withFeedPath(url.toString(), '/feed');
}

export function ghostFeedUrl(input: string): string {
  const url = assertPublicHttpsUrl(input.trim());
  if (/\/(rss|feed)\/?$/i.test(url.pathname)) return url.toString();
  return withFeedPath(url.toString(), '/rss/');
}

export function mediumFeedUrl(input: string): string {
  const url = assertPublicHttpsUrl(input.trim());
  if (url.pathname.includes('/feed')) return url.toString();
  return withFeedPath(url.toString(), '/feed');
}

export function wordpressPostsUrl(input: string): string {
  const url = assertPublicHttpsUrl(input.trim());
  if (url.pathname.includes('/wp-json/wp/v2/posts')) return url.toString();
  if (/\/(feed|rss|atom)\/?$/i.test(url.pathname) || url.pathname.endsWith('.xml')) return url.toString();
  return withFeedPath(url.toString(), '/wp-json/wp/v2/posts');
}

export function mastodonFeedUrl(input: string): string {
  const url = assertPublicHttpsUrl(input.trim());
  const path = url.pathname;
  if (path.endsWith('.rss') || path.endsWith('.atom') || path.includes('/api/')) return url.toString();
  url.pathname = path.endsWith('/') ? `${path.slice(0, -1)}.rss` : `${path}.rss`;
  return url.toString();
}

export function youtubeVideoId(input: string): string | null {
  try {
    const url = new URL(input.trim());
    const host = url.hostname.toLowerCase();
    if (host === 'youtu.be') {
      const id = url.pathname.split('/').filter(Boolean)[0] || '';
      return /^[A-Za-z0-9_-]{6,20}$/.test(id) ? id : null;
    }
    if (host === 'youtube.com' || host.endsWith('.youtube.com') || host.endsWith('.youtube-nocookie.com')) {
      const watch = url.searchParams.get('v') || '';
      if (/^[A-Za-z0-9_-]{6,20}$/.test(watch)) return watch;
      const parts = url.pathname.split('/').filter(Boolean);
      const marker = parts.findIndex((part) => part === 'embed' || part === 'shorts' || part === 'live');
      const id = marker >= 0 ? parts[marker + 1] || '' : '';
      return /^[A-Za-z0-9_-]{6,20}$/.test(id) ? id : null;
    }
  } catch {
    return null;
  }
  return null;
}

export function youtubeTimedTextUrl(input: string): string {
  const id = youtubeVideoId(input);
  if (!id) throw new GuardrailError(400, 'fetch', 'public HTTPS URL required');
  return `https://www.youtube.com/api/timedtext?v=${encodeURIComponent(id)}&lang=en`;
}

function feedSource(hint: string, source: string): string {
  const hinted = source.toLowerCase();
  if (hinted === 'substack' || hinted === 'ghost' || hinted === 'wordpress' || hinted === 'medium' || hinted === 'mastodon') {
    return hinted;
  }
  if (/ghost/i.test(hint)) return 'ghost';
  if (/substack\.com/i.test(hint)) return 'substack';
  if (/wordpress|wp-json|\/wp-content\//i.test(hint)) return 'wordpress';
  if (/medium\.com/i.test(hint)) return 'medium';
  return source;
}

function isMediaPath(input: string): boolean {
  try {
    return /\.(mp3|m4a|aac|ogg|opus|wav|flac|mp4|m4v|mov|webm|mkv|avi)$/i.test(new URL(input).pathname);
  } catch {
    return false;
  }
}

function importReport(kind: string, status: ImportReport['status'], count: number, reason: string, paused = false): ImportReport {
  return {
    kind,
    status,
    count,
    skipped: status !== 'imported',
    paused,
    reason,
  };
}

function assertArchiveSize(bytes: Uint8Array): void {
  if (bytes.byteLength > IMPORT_MAX_BYTES) {
    throw new GuardrailError(413, 'fetch', 'response exceeds 5 MB');
  }
}

async function assertResolvedPublic(url: URL, resolveHost?: (hostname: string) => Promise<string[]>): Promise<void> {
  if (url.hostname.includes(':') || /^\d+\.\d+\.\d+\.\d+$/.test(url.hostname)) return;
  if (!resolveHost) return;
  const addresses = await resolveHost(url.hostname);
  if (addresses.some((address) => isPrivateOrLocalAddress(address))) {
    throw new GuardrailError(400, 'fetch', 'public HTTPS URL required');
  }
}

export async function fetchPublic(input: string, options: FetchPublicOptions = {}): Promise<FetchPublicResult> {
  const url = assertPublicHttpsUrl(input);
  await assertResolvedPublic(url, options.resolveHost);
  const timeoutMs = options.timeoutMs ?? IMPORT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    const response = await fetchImpl(url.toString(), {
      method: 'GET',
      redirect: 'manual',
      headers: options.headers,
      signal: controller.signal,
    });
    const contentType = response.headers.get('content-type');
    if (response.status === 304) {
      return { status: 304, etag: response.headers.get('etag'), contentType, body: new Uint8Array() };
    }
    if (response.status >= 300 && response.status < 400) {
      throw new GuardrailError(400, 'fetch', 'public HTTPS URL required');
    }
    if (isAudioOrVideo(contentType)) {
      throw new GuardrailError(415, 'fetch', 'audio and video responses are refused');
    }
    const reader = response.body?.getReader();
    if (!reader) {
      const buffered = new Uint8Array(await response.arrayBuffer());
      if (buffered.byteLength > IMPORT_MAX_BYTES) {
        throw new GuardrailError(413, 'fetch', 'response exceeds 5 MB');
      }
      return { status: response.status, etag: response.headers.get('etag'), contentType, body: buffered };
    }
    const chunks: Uint8Array[] = [];
    let received = 0;
    while (true) {
      const step = await reader.read();
      if (step.done) break;
      received += step.value.byteLength;
      if (received > IMPORT_MAX_BYTES) {
        await reader.cancel();
        throw new GuardrailError(413, 'fetch', 'response exceeds 5 MB');
      }
      chunks.push(step.value);
    }
    const body = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { status: response.status, etag: response.headers.get('etag'), contentType, body };
  } catch (error) {
    if (error instanceof GuardrailError) throw error;
    if (error instanceof Error && error.name === 'AbortError') {
      throw new GuardrailError(408, 'fetch', 'fetch timed out after 5s');
    }
    throw new GuardrailError(502, 'fetch', 'fetch failed');
  } finally {
    clearTimeout(timer);
  }
}

function noteFrom(input: { id: string; title: string; body: string; tags: string; source: string; updatedAt?: string; summary?: string; visibility?: 'public' | 'supporter' }): DraftNote {
  return {
    id: slug(input.id),
    title: input.title.trim() || 'Untitled',
    body: input.body.trim(),
    tags: input.tags,
    visibility: input.visibility === 'supporter' ? 'supporter' : 'public',
    summary: input.summary || '',
    source: input.source,
    updatedAt: input.updatedAt || new Date(0).toISOString(),
  };
}

export function parseFeed(xml: string, source: string): DraftNote[] {
  const kind = feedSource(xml, source);
  const chunks = blocks(xml, 'item').concat(blocks(xml, 'entry'));
  return chunks.map((block, index) => {
    const title = stripTags(tagText(block, 'title')) || `Item ${index + 1}`;
    const link = tagText(block, 'link') || attr(block, 'link', 'href');
    const body = tagText(block, 'content:encoded') || tagText(block, 'content') || tagText(block, 'description') || tagText(block, 'summary');
    const when = tagText(block, 'updated') || tagText(block, 'published') || tagText(block, 'pubDate') || tagText(block, 'dc:date');
    return noteFrom({
      id: `${kind}-${title}`,
      title,
      body: stripTags(body) || link,
      tags: kind,
      source: kind,
      updatedAt: safeIso(when),
    });
  }).filter((note) => note.body.length > 0);
}

export interface PodcastTranscriptRef {
  url: string;
  title: string;
  type: string;
}

export function parsePodcast(xml: string): { notes: DraftNote[]; transcripts: PodcastTranscriptRef[]; skippedEnclosures: string[] } {
  const transcripts: PodcastTranscriptRef[] = [];
  const skippedEnclosures: string[] = [];
  const notes = blocks(xml, 'item').map((block) => {
    const title = stripTags(tagText(block, 'title')) || 'Episode';
    const transcriptUrl = attr(block, 'podcast:transcript', 'url');
    const transcriptType = attr(block, 'podcast:transcript', 'type');
    if (transcriptUrl) transcripts.push({ url: transcriptUrl, title, type: transcriptType });
    const enclosureUrl = attr(block, 'enclosure', 'url');
    if (enclosureUrl) skippedEnclosures.push(enclosureUrl);
    const stamped = [...block.matchAll(/\b(\d{2}:\d{2}:\d{2})\b[^\n<]*/g)].map((match) => match[0].trim());
    const description = stripTags(tagText(block, 'description'));
    const body = [description, ...stamped].filter(Boolean).join('\n');
    return noteFrom({
      id: `podcast-${title}`,
      title,
      body,
      tags: 'podcast',
      source: 'podcast',
      updatedAt: safeIso(tagText(block, 'pubDate')),
    });
  });
  return { notes, transcripts, skippedEnclosures };
}

function secondsToStamp(seconds: number): string {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const hours = Math.floor(ms / 3600000);
  const minutes = Math.floor((ms % 3600000) / 60000);
  const secs = Math.floor((ms % 60000) / 1000);
  const milli = ms % 1000;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(milli).padStart(3, '0')}`;
}

function normalizeStamp(raw: string): string {
  const match = /^(?:(\d{1,2}):)?(\d{2}):(\d{2})(?:[.,](\d{1,3}))?$/.exec(raw.trim());
  if (!match) return raw.trim();
  const hours = (match[1] || '0').padStart(2, '0');
  const milli = (match[4] || '0').padEnd(3, '0').slice(0, 3);
  return `${hours}:${match[2]}:${match[3]}.${milli}`;
}

function stampFromUnknown(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value)) return secondsToStamp(value);
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (/^(?:\d{1,2}:)?\d{2}:\d{2}/.test(trimmed)) return normalizeStamp(trimmed.split(/\s/)[0]);
  const numeric = Number(trimmed);
  if (trimmed && Number.isFinite(numeric)) return secondsToStamp(numeric);
  return '';
}

function parseJsonTranscript(text: string): TranscriptCue[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  const record = parsed && typeof parsed === 'object' ? parsed as { segments?: unknown; cues?: unknown } : null;
  const segments = Array.isArray(parsed)
    ? parsed
    : Array.isArray(record?.segments)
      ? record.segments
      : Array.isArray(record?.cues)
        ? record.cues
        : [];
  const cues: TranscriptCue[] = [];
  for (const item of segments) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const start = stampFromUnknown(row.startTime ?? row.start ?? row.start_time);
    const end = stampFromUnknown(row.endTime ?? row.end ?? row.end_time);
    const body = String(row.body ?? row.text ?? row.caption ?? '').trim();
    if (!start || !body) continue;
    cues.push({ start, end, text: body });
  }
  return cues;
}

function parseTimedTextCues(text: string): TranscriptCue[] {
  const lines = text.replace(/\r/g, '').split('\n');
  const cues: TranscriptCue[] = [];
  const range = /((?:\d{1,2}:)?\d{2}:\d{2}[.,]\d{1,3})\s*-->\s*((?:\d{1,2}:)?\d{2}:\d{2}[.,]\d{1,3})/;
  for (let i = 0; i < lines.length; i += 1) {
    const match = range.exec(lines[i].trim());
    if (!match) continue;
    const textLines: string[] = [];
    i += 1;
    while (i < lines.length && lines[i].trim() && !lines[i].includes('-->')) {
      const line = lines[i].trim();
      if (!/^\d+$/.test(line) && line !== 'WEBVTT' && !line.startsWith('NOTE') && !line.startsWith('STYLE')) {
        textLines.push(line.replace(/<[^>]+>/g, ''));
      }
      i += 1;
    }
    i -= 1;
    const body = textLines.join(' ').trim();
    if (!body) continue;
    cues.push({ start: normalizeStamp(match[1]), end: normalizeStamp(match[2]), text: body });
  }
  return cues;
}

export function parseTranscriptCues(text: string): TranscriptCue[] {
  const trimmed = text.replace(/^\uFEFF/, '').trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const jsonCues = parseJsonTranscript(trimmed);
    if (jsonCues.length) return jsonCues;
  }
  if (trimmed.includes('-->')) return parseTimedTextCues(trimmed);
  return trimmed.split(/\r?\n/).map((line) => line.trim()).flatMap((line) => {
    const match = /^(\d{2}:\d{2}:\d{2})\b\s*(.*)$/.exec(line);
    if (!match) return [];
    return [{ start: match[1], end: '', text: (match[2] || '').trim() }];
  });
}

export function formatTranscriptCue(cue: TranscriptCue): string {
  if (!cue.end) return `${cue.start}${cue.text ? ` ${cue.text}` : ''}`.trim();
  return `${cue.start} --> ${cue.end}${cue.text ? ` ${cue.text}` : ''}`.trim();
}

export function parseTranscriptTimestamps(text: string): string[] {
  return parseTranscriptCues(text).map(formatTranscriptCue);
}

export function chunkTranscriptCues(cues: TranscriptCue[], maxChars = 800): { start: string; end: string; body: string }[] {
  const chunks: { start: string; end: string; body: string }[] = [];
  let current: TranscriptCue[] = [];
  let size = 0;
  const flush = () => {
    if (!current.length) return;
    const start = current[0].start;
    const end = current[current.length - 1].end || current[current.length - 1].start;
    chunks.push({ start, end, body: current.map(formatTranscriptCue).join('\n') });
    current = [];
    size = 0;
  };
  for (const cue of cues) {
    const line = formatTranscriptCue(cue);
    if (size && size + line.length > maxChars) flush();
    current.push(cue);
    size += line.length + 1;
  }
  flush();
  return chunks;
}

function transcriptBlock(text: string): string {
  const cues = parseTranscriptCues(text);
  if (!cues.length) return '';
  if (cues.every((cue) => !cue.end)) return cues.map(formatTranscriptCue).join('\n');
  return chunkTranscriptCues(cues).map((chunk) => `[${chunk.start} --> ${chunk.end}]\n${chunk.body}`).join('\n\n');
}

export function parseBlueskyFeed(jsonText: string, handle: string): DraftNote[] {
  const parsed = JSON.parse(jsonText) as { feed?: { post?: { uri?: string; record?: { text?: string; createdAt?: string } } }[] };
  return (parsed.feed || []).map((item) => {
    const text = item.post?.record?.text || '';
    const created = item.post?.record?.createdAt;
    return noteFrom({
      id: item.post?.uri || text.slice(0, 40),
      title: text.split('\n')[0].slice(0, 80) || `@${handle}`,
      body: text,
      tags: 'bluesky',
      source: 'bluesky',
      updatedAt: created,
    });
  }).filter((note) => note.body.length > 0);
}

export function parseMastodon(jsonText: string): DraftNote[] {
  const parsed = JSON.parse(jsonText) as { id?: string; content?: string; url?: string; created_at?: string }[];
  return (Array.isArray(parsed) ? parsed : []).map((status) => noteFrom({
    id: status.id || status.url || status.content || 'status',
    title: stripTags(status.content || '').slice(0, 80) || 'Status',
    body: [stripTags(status.content || ''), status.url || ''].filter(Boolean).join('\n'),
    tags: 'mastodon',
    source: 'mastodon',
    updatedAt: status.created_at,
  })).filter((note) => note.body.length > 0);
}

export function parseNostr(jsonText: string): DraftNote[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return [];
  }
  const wrapped = parsed && typeof parsed === 'object'
    ? parsed as { events?: unknown; notes?: unknown }
    : null;
  const events = (Array.isArray(parsed)
    ? parsed
    : Array.isArray(wrapped?.events)
      ? wrapped.events
      : Array.isArray(wrapped?.notes)
        ? wrapped.notes
        : []) as { kind?: number; content?: string; created_at?: number; pubkey?: string; tags?: string[][] }[];
  return events.flatMap((event) => {
    if (event.kind !== 1 && event.kind !== 30023) return [];
    const tags = event.tags || [];
    const title = tags.find((tag) => tag[0] === 'title')?.[1] || (event.content || '').split('\n')[0].slice(0, 80) || 'Nostr note';
    const summary = tags.find((tag) => tag[0] === 'summary')?.[1] || '';
    const topics = tags.filter((tag) => tag[0] === 't').map((tag) => tag[1]).join(' ');
    return [noteFrom({
      id: `${event.kind}-${event.pubkey || ''}-${event.created_at || 0}-${title}`,
      title,
      body: event.kind === 30023 ? (event.content || '') : (event.content || ''),
      tags: ['nostr', topics].filter(Boolean).join(' '),
      source: 'nostr',
      summary,
      updatedAt: event.created_at ? new Date(event.created_at * 1000).toISOString() : undefined,
    })];
  }).filter((note) => note.body.length > 0);
}

interface GithubFile {
  path?: string;
  content?: string;
  published_at?: string;
}

interface GithubRelease {
  tag_name?: string;
  name?: string;
  body?: string;
  published_at?: string;
  draft?: boolean;
  prerelease?: boolean;
}

export function parseGithub(jsonText: string, nowMs: number, delayHours?: number): { notes: DraftNote[]; held: number } {
  const parsed = JSON.parse(jsonText) as {
    readme?: string;
    readme_published_at?: string;
    releases?: GithubRelease[];
    files?: GithubFile[];
  };
  const notes: DraftNote[] = [];
  let held = 0;
  const consider = (publishedAt: string | undefined, build: () => DraftNote) => {
    if (!publishedAt || !githubVisible(publishedAt, nowMs, delayHours)) {
      held += 1;
      return;
    }
    notes.push(build());
  };
  if (parsed.readme) {
    consider(parsed.readme_published_at, () => noteFrom({
      id: 'github-readme',
      title: 'README',
      body: parsed.readme || '',
      tags: 'github readme',
      source: 'github',
      updatedAt: parsed.readme_published_at,
    }));
  }
  for (const release of parsed.releases || []) {
    if (release.draft || release.prerelease) continue;
    consider(release.published_at, () => noteFrom({
      id: `github-${release.tag_name || release.name || 'release'}`,
      title: release.name || release.tag_name || 'Release',
      body: release.body || '',
      tags: 'github release',
      source: 'github',
      updatedAt: release.published_at,
    }));
  }
  for (const file of parsed.files || []) {
    const pathName = file.path || '';
    if (!/adr/i.test(pathName) && !pathName.toLowerCase().endsWith('.md')) continue;
    consider(file.published_at, () => noteFrom({
      id: `github-${pathName}`,
      title: pathName.split('/').pop() || 'ADR',
      body: file.content || '',
      tags: /adr/i.test(pathName) ? 'github adr' : 'github',
      source: 'github',
      updatedAt: file.published_at,
    }));
  }
  return { notes: notes.filter((note) => note.body.length > 0), held };
}

interface JsonFeedItem {
  id?: string;
  url?: string;
  title?: string;
  content_text?: string;
  content_html?: string;
  summary?: string;
  date_published?: string;
  date_modified?: string;
  tags?: string[];
}

export function parseJsonFeed(jsonText: string, source: string): DraftNote[] {
  let parsed: { items?: JsonFeedItem[]; feed_url?: string; home_page_url?: string; title?: string };
  try {
    parsed = JSON.parse(jsonText) as { items?: JsonFeedItem[]; feed_url?: string; home_page_url?: string; title?: string };
  } catch {
    return [];
  }
  if (!parsed || !Array.isArray(parsed.items)) return [];
  const label = feedSource(`${parsed.feed_url || ''} ${parsed.home_page_url || ''} ${parsed.title || ''}`, source);
  return parsed.items.map((item, index) => noteFrom({
    id: `${label}-${item.id || item.url || item.title || index + 1}`,
    title: stripTags(item.title || '') || `Item ${index + 1}`,
    body: (item.content_text || stripTags(item.content_html || '') || item.summary || item.url || '').trim(),
    tags: [label, ...(item.tags || [])].filter(Boolean).join(' '),
    source: label,
    summary: item.summary || '',
    updatedAt: safeIso(item.date_modified || item.date_published),
  })).filter((note) => note.body.length > 0);
}

interface WordpressPost {
  id?: number | string;
  date?: string;
  date_gmt?: string;
  modified?: string;
  link?: string;
  title?: { rendered?: string } | string;
  content?: { rendered?: string } | string;
  excerpt?: { rendered?: string } | string;
}

function rendered(value: { rendered?: string } | string | undefined): string {
  if (!value) return '';
  if (typeof value === 'string') return value;
  return value.rendered || '';
}

export function parseWordpressPosts(jsonText: string): DraftNote[] {
  let parsed: WordpressPost[];
  try {
    const value = JSON.parse(jsonText) as WordpressPost[] | { posts?: WordpressPost[] };
    parsed = Array.isArray(value) ? value : Array.isArray(value?.posts) ? value.posts : [];
  } catch {
    return [];
  }
  return parsed.map((post, index) => noteFrom({
    id: `wordpress-${post.id || post.link || index + 1}`,
    title: stripTags(rendered(post.title)) || `Post ${index + 1}`,
    body: stripTags(rendered(post.content)) || stripTags(rendered(post.excerpt)) || post.link || '',
    tags: 'wordpress',
    source: 'wordpress',
    summary: stripTags(rendered(post.excerpt)),
    updatedAt: safeIso(post.modified || post.date_gmt || post.date),
  })).filter((note) => note.body.length > 0);
}

export function parseYoutubeTranscript(text: string, videoId: string): DraftNote[] {
  const trimmed = text.trim();
  const cues: TranscriptCue[] = [];
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as { events?: { tStartMs?: number; dDurationMs?: number; segs?: { utf8?: string }[] }[] };
      for (const event of parsed.events || []) {
        const startMs = Number(event.tStartMs || 0);
        const dur = Number(event.dDurationMs || 0);
        const body = (event.segs || []).map((seg) => seg.utf8 || '').join('').replace(/\n/g, ' ').trim();
        if (!body) continue;
        cues.push({
          start: secondsToStamp(startMs / 1000),
          end: secondsToStamp((startMs + dur) / 1000),
          text: body,
        });
      }
    } catch {
      cues.length = 0;
    }
  }
  if (!cues.length) {
    const re = /<text\b([^>]*)>([\s\S]*?)<\/text>/gi;
    let match: RegExpExecArray | null;
    while ((match = re.exec(text))) {
      const attrs = match[1];
      const start = Number(/start\s*=\s*["']([0-9.]+)["']/i.exec(attrs)?.[1] || '');
      const dur = Number(/dur\s*=\s*["']([0-9.]+)["']/i.exec(attrs)?.[1] || '0');
      if (!Number.isFinite(start)) continue;
      const body = stripTags(match[2]);
      if (!body) continue;
      cues.push({
        start: secondsToStamp(start),
        end: secondsToStamp(start + (Number.isFinite(dur) ? dur : 0)),
        text: body,
      });
    }
  }
  return chunkTranscriptCues(cues).map((chunk, index) => noteFrom({
    id: `youtube-${videoId}-${index + 1}-${chunk.start}`,
    title: `Captions ${chunk.start} to ${chunk.end}`,
    body: chunk.body,
    tags: 'youtube captions',
    source: 'youtube',
    summary: `${chunk.start} --> ${chunk.end}`,
  }));
}

export interface YoutubeCaptionResult {
  notes: DraftNote[];
  fallback: boolean;
  reason: string;
  status: number;
}

export async function fetchYoutubeCaptions(input: string, options: FetchPublicOptions = {}): Promise<YoutubeCaptionResult> {
  const raw = String(input || '').trim();
  if (!raw) {
    return {
      notes: [],
      fallback: true,
      reason: 'captions unavailable. Add a public YouTube https URL. Video is not downloaded.',
      status: 400,
    };
  }
  let url = '';
  try {
    url = youtubeTimedTextUrl(raw);
  } catch (error) {
    const detail = error instanceof GuardrailError ? error.message : 'public HTTPS URL required';
    return { notes: [], fallback: true, reason: `captions unavailable. ${detail}`, status: 400 };
  }
  try {
    const result = await fetchPublic(url, options);
    if (result.status >= 400 || result.body.byteLength === 0) {
      return {
        notes: [],
        fallback: true,
        reason: 'captions unavailable. YouTube did not return a public transcript. Video was not downloaded.',
        status: result.status || 404,
      };
    }
    const notes = parseYoutubeTranscript(Buffer.from(result.body).toString('utf8'), youtubeVideoId(raw) || 'video');
    if (!notes.length) {
      return {
        notes: [],
        fallback: true,
        reason: 'captions unavailable. YouTube did not return a public transcript. Video was not downloaded.',
        status: result.status,
      };
    }
    return {
      notes,
      fallback: false,
      reason: 'Public captions imported. Video was not downloaded.',
      status: result.status,
    };
  } catch (error) {
    const detail = error instanceof GuardrailError ? error.message : 'fetch failed';
    const status = error instanceof GuardrailError ? error.status : 502;
    return { notes: [], fallback: true, reason: `captions unavailable. ${detail}`, status };
  }
}

export function stripPrivateWikilinks(markdown: string, privateTargets: Set<string>): string {
  return markdown.replace(/\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|([^\]]+))?\]\]/g, (full, target: string, alias?: string) => {
    const key = target.trim().toLowerCase();
    if (!privateTargets.has(key)) return full;
    return alias ? alias.trim() : '';
  });
}

function zipEntries(bytes: Uint8Array): { name: string; data: Uint8Array }[] {
  assertArchiveSize(bytes);
  const view = Buffer.from(bytes);
  const entries: { name: string; data: Uint8Array }[] = [];
  let inflated = 0;
  let offset = 0;
  while (offset + 30 <= view.length) {
    const signature = view.readUInt32LE(offset);
    if (signature !== 0x04034b50) break;
    const flags = view.readUInt16LE(offset + 6);
    const method = view.readUInt16LE(offset + 8);
    const compressed = view.readUInt32LE(offset + 18);
    const nameLen = view.readUInt16LE(offset + 26);
    const extraLen = view.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const name = view.subarray(nameStart, nameStart + nameLen).toString('utf8');
    const dataStart = nameStart + nameLen + extraLen;
    if (flags & 0x8) {
      throw new GuardrailError(400, 'fetch', 'zip data descriptor is not supported');
    }
    const slice = view.subarray(dataStart, dataStart + compressed);
    let data: Buffer;
    if (method === 0) data = Buffer.from(slice);
    else if (method === 8) {
      try {
        data = zlib.inflateRawSync(slice);
      } catch {
        throw new GuardrailError(400, 'fetch', 'zip method is not supported');
      }
    } else throw new GuardrailError(400, 'fetch', 'zip method is not supported');
    inflated += data.byteLength;
    if (data.byteLength > IMPORT_MAX_BYTES || inflated > IMPORT_MAX_BYTES) {
      throw new GuardrailError(413, 'fetch', 'response exceeds 5 MB');
    }
    if (!name.endsWith('/') && !name.startsWith('__MACOSX/')) {
      entries.push({ name, data: new Uint8Array(data) });
    }
    offset = dataStart + compressed;
  }
  return entries;
}

export function ingestMarkdownZip(bytes: Uint8Array, sourceLabel = 'markdown'): { notes: DraftNote[]; sourceBytes: Uint8Array } {
  const entries = zipEntries(bytes);
  const pattern = sourceLabel === 'notion' ? /\.(md|markdown|txt|html)$/i : /\.(md|markdown|txt)$/i;
  const docs = entries.filter((entry) => pattern.test(entry.name));
  const privateTargets = new Set<string>();
  const parsed = docs.map((entry) => {
    const text = Buffer.from(entry.data).toString('utf8');
    const split = splitFrontmatter(text);
    const base = entry.name.split('/').pop() || entry.name;
    const stem = base.replace(/\.(md|markdown|txt|html)$/i, '');
    const visibility = (split.meta.visibility || 'public').toLowerCase();
    if (visibility === 'private') {
      privateTargets.add(stem.toLowerCase());
      privateTargets.add(base.toLowerCase());
      privateTargets.add(entry.name.toLowerCase());
    }
    return { entry, split, stem, visibility };
  });
  const notes: DraftNote[] = [];
  for (const item of parsed) {
    if (item.visibility === 'private') continue;
    const visibility = item.visibility === 'supporter' ? 'supporter' : 'public';
    const rawBody = sourceLabel === 'notion' && /\.html?$/i.test(item.entry.name) ? stripTags(item.split.body) : item.split.body;
    const body = stripPrivateWikilinks(rawBody, privateTargets);
    const teaser = buildTeaser({ summary: item.split.meta.summary, body });
    notes.push(noteFrom({
      id: item.stem,
      title: item.split.meta.title || item.stem,
      body,
      tags: item.split.meta.tags || sourceLabel,
      source: sourceLabel,
      summary: item.split.meta.summary || teaser.teaser,
      visibility,
    }));
  }
  return { notes, sourceBytes: bytes };
}

export function ingestObsidianZip(bytes: Uint8Array): { notes: DraftNote[]; sourceBytes: Uint8Array } {
  return ingestMarkdownZip(bytes, 'obsidian');
}

export function ingestNotionZip(bytes: Uint8Array): { notes: DraftNote[]; sourceBytes: Uint8Array } {
  return ingestMarkdownZip(bytes, 'notion');
}

function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  const input = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < input.length; i += 1) {
    const char = input[i];
    if (quoted) {
      if (char === '"') {
        if (input[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else quoted = false;
      } else cell += char;
      continue;
    }
    if (char === '"') {
      quoted = true;
      continue;
    }
    if (char === ',') {
      row.push(cell);
      cell = '';
      continue;
    }
    if (char === '\n' || char === '\r') {
      if (char === '\r' && input[i + 1] === '\n') i += 1;
      row.push(cell);
      cell = '';
      if (row.some((item) => item.trim())) rows.push(row);
      row = [];
      continue;
    }
    cell += char;
  }
  if (cell.length || row.length) {
    row.push(cell);
    if (row.some((item) => item.trim())) rows.push(row);
  }
  if (!rows.length) return [];
  const header = rows[0].map((item) => item.trim().toLowerCase());
  return rows.slice(1).map((cells) => {
    const record: Record<string, string> = {};
    header.forEach((key, index) => {
      record[key] = cells[index] || '';
    });
    return record;
  });
}

function jsonArrayFromScript(text: string): unknown[] {
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start < 0 || end <= start) return [];
  try {
    const parsed = JSON.parse(text.slice(start, end + 1)) as unknown;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function parseTwitterArchive(bytes: Uint8Array): DraftNote[] {
  const notes: DraftNote[] = [];
  for (const entry of zipEntries(bytes)) {
    if (!/(^|\/)tweets?(?:\.|$)/i.test(entry.name)) continue;
    if (/like|follower|mute|block|direct|media/i.test(entry.name)) continue;
    const rows = jsonArrayFromScript(Buffer.from(entry.data).toString('utf8'));
    for (const item of rows) {
      if (!item || typeof item !== 'object') continue;
      const tweet = (item as { tweet?: Record<string, unknown> }).tweet || item as Record<string, unknown>;
      const body = String(tweet.full_text || tweet.text || '').trim();
      if (!body) continue;
      const created = String(tweet.created_at || '');
      notes.push(noteFrom({
        id: `twitter-${tweet.id_str || tweet.id || body.slice(0, 40)}`,
        title: body.split('\n')[0].slice(0, 80) || 'Post',
        body,
        tags: 'twitter',
        source: 'twitter',
        updatedAt: safeIso(created),
      }));
    }
  }
  return notes;
}

export function parseLinkedInArchive(bytes: Uint8Array): DraftNote[] {
  const notes: DraftNote[] = [];
  for (const entry of zipEntries(bytes)) {
    if (!/\.csv$/i.test(entry.name)) continue;
    if (!/share|post|article/i.test(entry.name)) continue;
    const rows = parseCsv(Buffer.from(entry.data).toString('utf8'));
    for (const row of rows) {
      const visibility = (row.visibility || row['share visibility'] || '').toLowerCase();
      if (visibility.includes('private') || visibility.includes('connection')) continue;
      const body = (row.sharecommentary || row.commentary || row.text || row.title || row.sharecommentarytext || '').trim();
      const link = row.sharelink || row.sharedurl || row.url || '';
      const when = row.date || row['shared date'] || row.published || '';
      const text = [body, link].filter(Boolean).join('\n');
      if (!text) continue;
      notes.push(noteFrom({
        id: `linkedin-${when}-${body.slice(0, 40) || link}`,
        title: body.split('\n')[0].slice(0, 80) || 'LinkedIn post',
        body: text,
        tags: 'linkedin',
        source: 'linkedin',
        updatedAt: safeIso(when),
      }));
    }
  }
  return notes;
}

function evernoteTime(value: string): string | undefined {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(value.trim());
  if (!match) return safeIso(value);
  return `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}.000Z`;
}

export function parseEvernote(bytes: Uint8Array): { notes: DraftNote[]; sourceBytes: Uint8Array } {
  assertArchiveSize(bytes);
  const xml = Buffer.from(bytes).toString('utf8');
  const notes = blocks(xml, 'note').flatMap((block) => {
    const tags = blocks(block, 'tag').map((tag) => stripTags(tag));
    if (tags.some((tag) => tag.toLowerCase() === 'private')) return [];
    const title = stripTags(tagText(block, 'title')) || 'Evernote';
    const body = stripTags(tagText(block, 'content'));
    if (!body) return [];
    return [noteFrom({
      id: `evernote-${title}`,
      title,
      body,
      tags: ['evernote', ...tags].join(' '),
      source: 'evernote',
      updatedAt: evernoteTime(tagText(block, 'updated') || tagText(block, 'created')),
    })];
  });
  return { notes, sourceBytes: bytes };
}

const TEXT_KINDS = new Set<ImportKind>(['rss', 'atom', 'jsonfeed', 'substack', 'ghost', 'wordpress', 'medium', 'mastodon']);

export function parseImportBody(kind: ImportKind, body: Uint8Array, extra: { handle?: string; nowMs: number; delayHours?: number; contentType?: string | null; sourceUrl?: string }): DraftNote[] {
  const text = Buffer.from(body).toString('utf8');
  if (kind === 'podcast') return parsePodcast(text).notes;
  if (kind === 'bluesky') return parseBlueskyFeed(text, extra.handle || 'handle');
  if (kind === 'nostr') return parseNostr(text);
  if (kind === 'github') {
    const parsed = parseGithub(text, extra.nowMs, extra.delayHours);
    if (parsed.notes.length > 0 || parsed.held > 0) return parsed.notes;
    return notesFromGithubContents(text, extra.nowMs);
  }
  if (kind === 'markdown' || kind === 'obsidian' || kind === 'notion') return ingestMarkdownZip(body, kind).notes;
  if (kind === 'twitter') return parseTwitterArchive(body);
  if (kind === 'linkedin') return parseLinkedInArchive(body);
  if (kind === 'evernote') return parseEvernote(body).notes;
  if (kind === 'youtube') return parseYoutubeTranscript(text, youtubeVideoId(extra.sourceUrl || '') || 'video');
  if (TEXT_KINDS.has(kind)) return parseNewsletter(kind, text, extra.contentType);
  return [];
}

function parseNewsletter(kind: ImportKind, text: string, contentType?: string | null): DraftNote[] {
  if (kind === 'mastodon' && text.trim().startsWith('<')) return parseFeed(text, 'mastodon');
  if (kind === 'mastodon') return parseMastodon(text);
  const trimmed = text.trim();
  const jsonType = (contentType || '').toLowerCase().includes('json') || trimmed.startsWith('{') || trimmed.startsWith('[');
  if (jsonType) {
    if (trimmed.startsWith('[')) return parseWordpressPosts(text);
    const feed = parseJsonFeed(text, kind);
    if (feed.length) return feed;
    if (kind === 'wordpress') return parseWordpressPosts(text);
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) return feed;
  }
  return parseFeed(text, kind);
}

function failureReason(error: unknown, failures: number, paused: boolean): string {
  const base = error instanceof GuardrailError ? error.message : 'fetch failed';
  if (paused) {
    return `${base}. Paused after ${IMPORT_FAILS_BEFORE_PAUSE} consecutive fetch failures. Use a public HTTPS URL, then run this source again.`;
  }
  if (/audio and video/.test(base)) return `${base}. Transcript text can be imported. Media files are not downloaded.`;
  if (/5 MB/.test(base)) return `${base}. Point this source at a smaller feed or archive.`;
  if (/timed out/.test(base)) return `${base}. Try a smaller public feed.`;
  if (/public HTTPS/.test(base)) return `${base}. Private, loopback, and link-local addresses stay blocked.`;
  return `${base}. Failure ${failures} of ${IMPORT_FAILS_BEFORE_PAUSE}.`;
}

export async function runImport(state: ImportSourceState, options: FetchPublicOptions & { nowMs: number; handle?: string }): Promise<{ state: ImportSourceState; notes: DraftNote[]; skipped: boolean; report: ImportReport }> {
  if (state.paused) {
    return {
      state,
      notes: [],
      skipped: true,
      report: importReport(state.kind, 'paused', 0, `Paused after ${IMPORT_FAILS_BEFORE_PAUSE} consecutive fetch failures. Use a public HTTPS URL, then run this source again.`, true),
    };
  }
  try {
    const result = await fetchPublic(state.url, {
      ...options,
      headers: { ...conditionalHeaders(state.etag), ...options.headers },
    });
    if (result.status === 304 && state.kind !== 'github') {
      return {
        state: { ...state, etag: result.etag || state.etag, failures: 0, paused: false },
        notes: [],
        skipped: true,
        report: importReport(state.kind, 'unchanged', 0, 'Not modified. ETag matched, so no new notes were written.'),
      };
    }
    const contentHash = result.status === 304 ? state.contentHash || null : sha256Hex(Buffer.from(result.body));
    if (state.kind !== 'github' && contentHash && state.contentHash && state.contentHash === contentHash) {
      return {
        state: { ...state, etag: result.etag || state.etag, contentHash, failures: 0, paused: false },
        notes: [],
        skipped: true,
        report: importReport(state.kind, 'unchanged', 0, 'content hash matches. SQLite write skipped.'),
      };
    }
    let notes = result.status === 304 ? [] : parseImportBody(state.kind, result.body, {
      handle: options.handle,
      nowMs: options.nowMs,
      delayHours: state.delayHours,
      contentType: result.contentType,
      sourceUrl: state.url,
    });
    let mediaSkipped = 0;
    if (state.kind === 'podcast' && result.status !== 304) {
      const found = parsePodcast(Buffer.from(result.body).toString('utf8'));
      mediaSkipped += found.skippedEnclosures.length;
      for (const transcript of found.transcripts) {
        if (isAudioOrVideo(transcript.type) || isMediaPath(transcript.url)) {
          mediaSkipped += 1;
          continue;
        }
        try {
          const fetched = await fetchPublic(transcript.url, options);
          const block = transcriptBlock(Buffer.from(fetched.body).toString('utf8'));
          if (!block) continue;
          notes = notes.map((note) => note.title === transcript.title ? { ...note, body: [note.body, block].filter(Boolean).join('\n') } : note);
        } catch (error) {
          if (error instanceof GuardrailError && (error.status === 415 || /audio and video/.test(error.message))) {
            mediaSkipped += 1;
            continue;
          }
          throw error;
        }
      }
    }
    if (state.kind === 'github') {
      const extra = await enrichGithub(state.url, options, state.delayHours);
      notes = notes.concat(extra.notes);
    }
    if (state.kind === 'youtube' && notes.length === 0) {
      return {
        state: { ...state, etag: result.etag, contentHash, failures: 0, paused: false },
        notes: [],
        skipped: true,
        report: {
          kind: 'youtube',
          status: 'fallback',
          count: 0,
          skipped: true,
          paused: false,
          reason: 'captions unavailable. YouTube did not return a public transcript. Video was not downloaded.',
        },
      };
    }
    const mediaNote = mediaSkipped ? ' Audio and video enclosures were not downloaded.' : '';
    const reason = notes.length
      ? `Imported ${notes.length} notes.${mediaNote}`
      : `No public items in this source.${mediaNote}`;
    return {
      state: { ...state, etag: result.etag || state.etag, contentHash, failures: 0, paused: false },
      notes,
      skipped: false,
      report: importReport(state.kind, 'imported', notes.length, reason.trim()),
    };
  } catch (error) {
    if (state.kind === 'youtube') {
      const detail = error instanceof GuardrailError ? error.message : 'fetch failed';
      return {
        state,
        notes: [],
        skipped: true,
        report: {
          kind: 'youtube',
          status: 'fallback',
          count: 0,
          skipped: true,
          paused: false,
          reason: `captions unavailable. ${detail}`,
        },
      };
    }
    const failures = state.failures + 1;
    const paused = failures >= IMPORT_FAILS_BEFORE_PAUSE;
    return {
      state: { ...state, failures, paused },
      notes: [],
      skipped: true,
      report: importReport(state.kind, paused ? 'paused' : 'error', 0, failureReason(error, failures, paused), paused),
    };
  }
}

export interface HoistPush {
  source: string;
  handle?: string;
  notes?: { id?: string; title?: string; body?: string; tags?: string; visibility?: string; summary?: string; updatedAt?: string; source?: string }[];
}

export function githubReadmeUrl(input: string): string {
  const trimmed = input.trim().replace(/\.git$/, '').replace(/\/$/, '');
  const match = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(trimmed);
  if (!match) return input.trim();
  return `https://api.github.com/repos/${match[1]}/${match[2]}/contents/README.md`;
}

function githubRepoApiFromContents(url: string): string | null {
  const match = /^https:\/\/api\.github\.com\/repos\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/contents\/README\.md$/i.exec(url.split('?')[0]);
  if (!match) return null;
  return `https://api.github.com/repos/${match[1]}/${match[2]}`;
}

async function enrichGithub(pageUrl: string, options: FetchPublicOptions & { nowMs: number }, delayHours?: number): Promise<{ notes: DraftNote[] }> {
  const base = githubRepoApiFromContents(pageUrl);
  if (!base) return { notes: [] };
  const headers = {
    accept: 'application/vnd.github+json',
    'user-agent': 'pennant-mcp',
    ...options.headers,
  };
  const notes: DraftNote[] = [];
  try {
    const releases = await fetchPublic(`${base}/releases`, { ...options, headers });
    if (releases.status === 200) {
      const parsed = JSON.parse(Buffer.from(releases.body).toString('utf8')) as unknown;
      if (Array.isArray(parsed)) {
        notes.push(...parseGithub(JSON.stringify({ releases: parsed }), options.nowMs, delayHours).notes);
      }
    }
  } catch {
    // A missing release list leaves the README in place.
  }
  try {
    const repo = await fetchPublic(base, { ...options, headers });
    let published = '';
    if (repo.status === 200) {
      const meta = JSON.parse(Buffer.from(repo.body).toString('utf8')) as { pushed_at?: string };
      published = meta.pushed_at || '';
    }
    const listing = await fetchPublic(`${base}/contents/docs/adr`, { ...options, headers });
    if (listing.status !== 200) return { notes };
    const parsed = JSON.parse(Buffer.from(listing.body).toString('utf8')) as { name?: string; path?: string; type?: string; download_url?: string } | { name?: string; path?: string; type?: string; download_url?: string }[];
    const files = Array.isArray(parsed) ? parsed : parsed?.type === 'file' ? [parsed] : [];
    for (const file of files.slice(0, 8)) {
      if (file.type !== 'file' || !file.download_url || !/\.md$/i.test(file.name || '')) continue;
      if (!published || !githubVisible(published, options.nowMs, delayHours)) continue;
      if (isMediaPath(file.download_url)) continue;
      const raw = await fetchPublic(file.download_url, { ...options, headers: { 'user-agent': 'pennant-mcp' } });
      if (raw.status !== 200) continue;
      const body = Buffer.from(raw.body).toString('utf8').trim();
      if (!body) continue;
      const pathName = file.path || file.name || 'adr.md';
      notes.push(noteFrom({
        id: `github-${pathName}`,
        title: pathName.split('/').pop() || 'ADR',
        body,
        tags: 'github adr',
        source: 'github',
        updatedAt: published,
      }));
    }
  } catch {
    // ADR files are optional. The README and releases still import.
  }
  return { notes };
}

function notesFromGithubContents(jsonText: string, nowMs: number): DraftNote[] {
  let parsed: { content?: string; encoding?: string; name?: string; path?: string };
  try {
    parsed = JSON.parse(jsonText) as { content?: string; encoding?: string; name?: string; path?: string };
  } catch {
    return [];
  }
  if (parsed.encoding !== 'base64' || typeof parsed.content !== 'string') return [];
  const body = Buffer.from(parsed.content.replace(/\s+/g, ''), 'base64').toString('utf8').trim();
  if (!body) return [];
  const name = parsed.name || parsed.path || 'README.md';
  return [noteFrom({
    id: `github-${name}`,
    title: name,
    body,
    tags: 'github readme',
    source: 'github',
    updatedAt: new Date(nowMs - 49 * 60 * 60 * 1000).toISOString(),
  })];
}

export interface OnboardSourceInput {
  kind?: string;
  handle?: string;
  url?: string;
  zipBase64?: string;
  fileBase64?: string;
  delayHours?: number;
}

const ARCHIVE_KINDS = new Set(['markdown', 'obsidian', 'notion', 'evernote', 'twitter', 'linkedin']);

interface OnboardBatch {
  kind: string;
  notes: DraftNote[];
  report: ImportReport;
  countsAsRun: boolean;
  state: ImportSourceState | null;
}

function countsAsCompleted(result: { state: ImportSourceState; report: ImportReport }): boolean {
  if (result.state.failures > 0 || result.state.paused) return false;
  if (result.report.status === 'error' || result.report.status === 'paused') return false;
  if (/public HTTPS URL required|server-side model calls|exceeds 5 MB|timed out after 5s|audio and video responses are refused/.test(result.report.reason)) {
    return false;
  }
  return true;
}

export async function runOnboardSources(
  sources: OnboardSourceInput[],
  options: { nowMs: number; handle?: string; fetchImpl?: typeof fetch },
): Promise<{ notes: DraftNote[]; ran: string[]; sources: ImportReport[]; states: ImportSourceState[] }> {
  if (!Array.isArray(sources) || sources.length < 2) {
    throw new GuardrailError(400, 'ingest', 'two sources required');
  }
  const notes: DraftNote[] = [];
  const ran: string[] = [];
  const reports: ImportReport[] = [];
  const states: ImportSourceState[] = [];
  for (const source of sources.slice(0, 4)) {
    const batch = await importOnboardSource(source, options);
    reports.push(batch.report);
    if (batch.state?.url) states.push(batch.state);
    if (!batch.countsAsRun) continue;
    ran.push(batch.kind);
    for (const note of batch.notes) notes.push(note);
  }
  if (ran.length < 2) {
    const summary = reports.map((item) => `${item.kind}: ${item.status}, ${item.count} notes. ${item.reason}`.trim()).join(' ');
    throw new GuardrailError(400, 'ingest', `two sources required. ${summary}`.trim(), reports);
  }
  return { notes, ran, sources: reports, states };
}

function archiveBytes(source: OnboardSourceInput): Uint8Array | null {
  const raw = String(source.zipBase64 || source.fileBase64 || '');
  if (!raw) return null;
  const bytes = Buffer.from(raw, 'base64');
  if (bytes.byteLength === 0) return null;
  return bytes;
}

async function importOnboardSource(
  source: OnboardSourceInput,
  options: { nowMs: number; handle?: string; fetchImpl?: typeof fetch },
): Promise<OnboardBatch> {
  const kind = String(source.kind || '');
  if (ARCHIVE_KINDS.has(kind)) {
    const bytes = archiveBytes(source);
    if (!bytes) {
      return {
        kind,
        notes: [],
        countsAsRun: false,
        state: null,
        report: importReport(kind, 'error', 0, 'Add a .zip or .enex file. The archive cap is 5 MB.'),
      };
    }
    if (bytes.byteLength > IMPORT_MAX_BYTES) {
      return {
        kind,
        notes: [],
        countsAsRun: false,
        state: null,
        report: importReport(kind, 'error', 0, 'response exceeds 5 MB. Use a smaller .zip or .enex.'),
      };
    }
    try {
      const notes = parseImportBody(kind as ImportKind, bytes, { nowMs: options.nowMs });
      return {
        kind,
        notes,
        countsAsRun: true,
        state: null,
        report: importReport(kind, 'imported', notes.length, notes.length ? `Imported ${notes.length} notes.` : 'No public notes in this archive. Private pages stay out of the copy.'),
      };
    } catch (error) {
      const reason = error instanceof GuardrailError ? error.message : 'The archive could not be read.';
      return { kind, notes: [], countsAsRun: false, state: null, report: importReport(kind, 'error', 0, reason) };
    }
  }
  try {
    const resolved = resolveOnboardUrl(kind, source);
    if (!resolved) {
      return {
        kind: kind || 'unknown',
        notes: [],
        countsAsRun: false,
        state: null,
        report: importReport(kind || 'unknown', 'error', 0, 'Unknown source kind. Choose a listed importer.'),
      };
    }
    const state: ImportSourceState = {
      id: `${resolved.importKind}-${sha256Hex(resolved.url).slice(0, 12)}`,
      kind: resolved.importKind,
      url: resolved.url,
      etag: null,
      failures: 0,
      paused: false,
      delayHours: resolved.importKind === 'github' ? clampDelayHours(source.delayHours) : undefined,
    };
    const result = await runImport(state, {
      nowMs: options.nowMs,
      fetchImpl: options.fetchImpl,
      handle: kind === 'bluesky' ? String(source.handle || options.handle || '') : options.handle,
      headers: resolved.headers,
    });
    return {
      kind,
      notes: result.notes,
      countsAsRun: countsAsCompleted(result),
      state: result.state,
      report: { ...result.report, kind },
    };
  } catch (error) {
    const reason = error instanceof GuardrailError ? failureReason(error, 1, false) : 'The source could not be read. Check the public https URL or file.';
    return { kind: kind || 'unknown', notes: [], countsAsRun: false, state: null, report: importReport(kind || 'unknown', 'error', 0, reason) };
  }
}

function resolveOnboardUrl(kind: string, source: OnboardSourceInput): { url: string; importKind: ImportKind; headers: Record<string, string> } | null {
  const headers: Record<string, string> = {};
  if (kind === 'bluesky') return { url: blueskyFeedUrl(String(source.handle || source.url || '')), importKind: 'bluesky', headers };
  if (kind === 'nostr') return { url: nostrEventsUrl(String(source.handle || source.url || '')), importKind: 'nostr', headers };
  if (kind === 'github') {
    return {
      url: githubReadmeUrl(String(source.url || '')),
      importKind: 'github',
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'pennant-mcp' },
    };
  }
  if (kind === 'mastodon') return { url: mastodonFeedUrl(String(source.url || '')), importKind: 'mastodon', headers };
  if (kind === 'wordpress') return { url: wordpressPostsUrl(String(source.url || '')), importKind: 'wordpress', headers };
  if (kind === 'medium') return { url: mediumFeedUrl(String(source.url || '')), importKind: 'medium', headers };
  if (kind === 'substack') return { url: substackFeedUrl(String(source.url || '')), importKind: 'substack', headers };
  if (kind === 'ghost') return { url: ghostFeedUrl(String(source.url || '')), importKind: 'ghost', headers };
  if (kind === 'youtube') return { url: youtubeTimedTextUrl(String(source.url || '')), importKind: 'youtube', headers };
  if (kind === 'rss' || kind === 'atom' || kind === 'jsonfeed' || kind === 'podcast') {
    return { url: String(source.url || '').trim(), importKind: kind, headers };
  }
  return null;
}

export function notesFromHoistPush(push: HoistPush, nowIso: string): DraftNote[] {
  if (push.source !== 'pennant-hoist') {
    throw new GuardrailError(400, 'ingest', 'Pennant Hoist push required');
  }
  return (push.notes || []).map((note, index) => noteFrom({
    id: note.id || note.title || `hoist-${index + 1}`,
    title: note.title || 'Untitled',
    body: note.body || '',
    tags: note.tags || 'hoist',
    source: note.source === 'seed' ? 'seed' : 'pennant-hoist',
    summary: note.summary,
    visibility: note.visibility === 'supporter' ? 'supporter' : 'public',
    updatedAt: note.updatedAt || nowIso,
  })).filter((note) => note.body.length > 0);
}
