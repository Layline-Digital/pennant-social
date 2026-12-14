/**
 * Wave 1 importers for Pennant MCP.
 *
 * Public HTTPS only. Audio and video responses are refused.
 * A source pauses after 3 failures. Copies of Markdown are filtered here.
 * Source files are never written.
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
  splitFrontmatter,
} from './guardrails.ts';

export type ImportKind = 'rss' | 'atom' | 'podcast' | 'bluesky' | 'markdown' | 'github' | 'mastodon' | 'nostr';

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
  failures: number;
  paused: boolean;
  delayHours?: number;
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
    if (response.status >= 300 && response.status < 400) {
      throw new GuardrailError(400, 'fetch', 'public HTTPS URL required');
    }
    const contentType = response.headers.get('content-type');
    if (isAudioOrVideo(contentType)) {
      throw new GuardrailError(415, 'fetch', 'audio and video responses are refused');
    }
    if (response.status === 304) {
      return { status: 304, etag: response.headers.get('etag'), contentType, body: new Uint8Array() };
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
  const ghost = /ghost/i.test(xml);
  const substack = /substack\.com/i.test(xml);
  const kind = ghost ? 'ghost' : substack ? 'substack' : source;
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

export function parsePodcast(xml: string): { notes: DraftNote[]; transcripts: { url: string; title: string }[] } {
  const transcripts: { url: string; title: string }[] = [];
  const notes = blocks(xml, 'item').map((block) => {
    const title = stripTags(tagText(block, 'title')) || 'Episode';
    const transcriptUrl = attr(block, 'podcast:transcript', 'url');
    if (transcriptUrl) transcripts.push({ url: transcriptUrl, title });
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
  return { notes, transcripts };
}

export function parseTranscriptTimestamps(text: string): string[] {
  return text.split(/\r?\n/).map((line) => line.trim()).filter((line) => /^\d{2}:\d{2}:\d{2}\b/.test(line));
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
  const parsed = JSON.parse(jsonText) as { kind?: number; content?: string; created_at?: number; pubkey?: string; tags?: string[][] }[];
  return (Array.isArray(parsed) ? parsed : []).flatMap((event) => {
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

export function stripPrivateWikilinks(markdown: string, privateTargets: Set<string>): string {
  return markdown.replace(/\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|([^\]]+))?\]\]/g, (full, target: string, alias?: string) => {
    const key = target.trim().toLowerCase();
    if (!privateTargets.has(key)) return full;
    return alias ? alias.trim() : '';
  });
}

function zipEntries(bytes: Uint8Array): { name: string; data: Uint8Array }[] {
  const view = Buffer.from(bytes);
  const entries: { name: string; data: Uint8Array }[] = [];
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
    else if (method === 8) data = zlib.inflateRawSync(slice);
    else throw new GuardrailError(400, 'fetch', 'zip method is not supported');
    if (!name.endsWith('/') && !name.startsWith('__MACOSX/')) {
      entries.push({ name, data: new Uint8Array(data) });
    }
    offset = dataStart + compressed;
  }
  return entries;
}

export function ingestMarkdownZip(bytes: Uint8Array): { notes: DraftNote[]; sourceBytes: Uint8Array } {
  const entries = zipEntries(bytes);
  const docs = entries.filter((entry) => /\.(md|markdown|txt)$/i.test(entry.name));
  const privateTargets = new Set<string>();
  const parsed = docs.map((entry) => {
    const text = Buffer.from(entry.data).toString('utf8');
    const split = splitFrontmatter(text);
    const base = entry.name.split('/').pop() || entry.name;
    const stem = base.replace(/\.(md|markdown|txt)$/i, '');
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
    const body = stripPrivateWikilinks(item.split.body, privateTargets);
    const teaser = buildTeaser({ summary: item.split.meta.summary, body });
    notes.push(noteFrom({
      id: item.stem,
      title: item.split.meta.title || item.stem,
      body,
      tags: item.split.meta.tags || 'markdown',
      source: 'markdown',
      summary: item.split.meta.summary || teaser.teaser,
      visibility,
    }));
  }
  return { notes, sourceBytes: bytes };
}

export function parseImportBody(kind: ImportKind, body: Uint8Array, extra: { handle?: string; nowMs: number; delayHours?: number }): DraftNote[] {
  const text = Buffer.from(body).toString('utf8');
  if (kind === 'rss' || kind === 'atom') return parseFeed(text, kind);
  if (kind === 'podcast') return parsePodcast(text).notes;
  if (kind === 'bluesky') return parseBlueskyFeed(text, extra.handle || 'handle');
  if (kind === 'mastodon') return parseMastodon(text);
  if (kind === 'nostr') return parseNostr(text);
  if (kind === 'github') {
    const parsed = parseGithub(text, extra.nowMs, extra.delayHours);
    if (parsed.notes.length > 0 || parsed.held > 0) return parsed.notes;
    return notesFromGithubContents(text, extra.nowMs);
  }
  if (kind === 'markdown') return ingestMarkdownZip(body).notes;
  return [];
}

export async function runImport(state: ImportSourceState, options: FetchPublicOptions & { nowMs: number; handle?: string }): Promise<{ state: ImportSourceState; notes: DraftNote[]; skipped: boolean }> {
  if (state.paused) {
    return { state, notes: [], skipped: true };
  }
  try {
    const result = await fetchPublic(state.url, {
      ...options,
      headers: { ...conditionalHeaders(state.etag), ...options.headers },
    });
    if (result.status === 304) {
      return {
        state: { ...state, etag: result.etag || state.etag, failures: 0, paused: false },
        notes: [],
        skipped: true,
      };
    }
    let notes = parseImportBody(state.kind, result.body, {
      handle: options.handle,
      nowMs: options.nowMs,
      delayHours: state.delayHours,
    });
    if (state.kind === 'podcast') {
      const found = parsePodcast(Buffer.from(result.body).toString('utf8'));
      for (const transcript of found.transcripts) {
        const fetched = await fetchPublic(transcript.url, options);
        const lines = parseTranscriptTimestamps(Buffer.from(fetched.body).toString('utf8'));
        notes = notes.map((note) => note.title === transcript.title ? { ...note, body: [note.body, ...lines].filter(Boolean).join('\n') } : note);
      }
    }
    return {
      state: { ...state, etag: result.etag, failures: 0, paused: false },
      notes,
      skipped: false,
    };
  } catch (error) {
    const failures = state.failures + 1;
    const paused = failures >= IMPORT_FAILS_BEFORE_PAUSE;
    if (error instanceof GuardrailError || error instanceof Error) {
      return { state: { ...state, failures, paused }, notes: [], skipped: true };
    }
    return { state: { ...state, failures, paused }, notes: [], skipped: true };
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
}

export async function runOnboardSources(
  sources: OnboardSourceInput[],
  options: { nowMs: number; handle?: string; fetchImpl?: typeof fetch },
): Promise<{ notes: DraftNote[]; ran: string[] }> {
  if (!Array.isArray(sources) || sources.length < 2) {
    throw new GuardrailError(400, 'ingest', 'two sources required');
  }
  const notes: DraftNote[] = [];
  const ran: string[] = [];
  for (const source of sources.slice(0, 4)) {
    const batch = await importOnboardSource(source, options);
    if (!batch) continue;
    ran.push(batch.kind);
    for (const note of batch.notes) notes.push(note);
  }
  if (ran.length < 2) throw new GuardrailError(400, 'ingest', 'two sources required');
  return { notes, ran };
}

async function importOnboardSource(
  source: OnboardSourceInput,
  options: { nowMs: number; handle?: string; fetchImpl?: typeof fetch },
): Promise<{ kind: string; notes: DraftNote[] } | null> {
  const kind = String(source.kind || '');
  try {
    if (kind === 'markdown') {
      const raw = String(source.zipBase64 || '');
      if (!raw) return null;
      const bytes = Buffer.from(raw, 'base64');
      if (bytes.byteLength === 0 || bytes.byteLength > IMPORT_MAX_BYTES) return null;
      return { kind, notes: ingestMarkdownZip(bytes).notes };
    }
    let url = String(source.url || '').trim();
    let importKind: ImportKind = 'rss';
    const headers: Record<string, string> = {};
    if (kind === 'bluesky') {
      url = blueskyFeedUrl(String(source.handle || source.url || ''));
      importKind = 'bluesky';
    } else if (kind === 'github') {
      url = githubReadmeUrl(url);
      importKind = 'github';
      headers.accept = 'application/vnd.github+json';
      headers['user-agent'] = 'pennant-mcp';
    } else if (kind === 'rss' || kind === 'atom') {
      importKind = kind;
    } else {
      return null;
    }
    const state: ImportSourceState = {
      id: `${importKind}-onboard`,
      kind: importKind,
      url,
      etag: null,
      failures: 0,
      paused: false,
    };
    const result = await runImport(state, {
      nowMs: options.nowMs,
      fetchImpl: options.fetchImpl,
      handle: options.handle,
      headers,
    });
    if (result.notes.length === 0 && result.state.failures > 0) return null;
    return { kind: importKind, notes: result.notes };
  } catch {
    return null;
  }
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
