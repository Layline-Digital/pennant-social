/**
 * SQLite Durable Object for one Pennant MCP tenant.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import crypto from 'node:crypto';
import {
  GuardrailError,
  assertCapacity,
  assertDailyWrites,
  assertLimitedSql,
  buildTeaser,
  decideLeaveNote,
  hashesMatch,
  noteContentHash,
  sha256Hex,
  splitFrontmatter,
  supportUrl,
  utcDay,
  type McpPlan,
  type NoteVisibility,
} from './guardrails.ts';
import { verifyL402, verifySupporterToken } from './ed25519.ts';
import { fetchPublic, notesFromHoistPush, runImport, runOnboardSources, type HoistPush, type ImportSourceState, type OnboardSourceInput } from './importers.ts';
import type { BackupRow } from './reaper.ts';
import {
  renderSkillMd,
} from './html-showpiece.ts';
import {
  MCP_APP_CITATION_URI,
  MCP_APP_CSP_META,
  MCP_APP_MIME_TYPE,
  formatCitationPlainText,
  renderMcpAppCardHtml,
  sanitizeHttpsUrl,
  withCitationUiMeta,
  type CitationData,
} from './mcp-app-card.ts';
import {
  boostCreator,
  filterByTag,
  guardrailDemoText,
  publicCard,
  publicTeaser,
  publicTitle,
  roleFit,
  toolsForHandle,
  vibeCodeCheck,
  type PublicCard,
} from './tenant-zero-tools.ts';

export interface SqlStatement {
  all(...args: unknown[]): Record<string, unknown>[];
  run(...args: unknown[]): unknown;
}

export interface SqlDatabase {
  prepare(sql: string): SqlStatement;
  exec?(sql: string): void;
}

export interface SqlStorage {
  exec(query: string, ...bindings: unknown[]): Iterable<Record<string, unknown>>;
}

export interface DoStorage {
  sql: SqlStorage;
  deleteAll(): Promise<void>;
}

export interface DoCtx {
  storage: DoStorage;
  blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T>;
}

export interface TenantEnv {
  SUPPORTER_PUBKEY?: string;
  MACAROON_SECRET?: string;
  TURNSTILE_SECRET?: string;
  INGEST_BEARER?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export function createSqlStorage(db: SqlDatabase): SqlStorage {
  return {
    exec(query: string, ...bindings: unknown[]) {
      assertLimitedSql(query);
      if (bindings.length === 0 && /^(create|drop|pragma|begin|commit|rollback)\b/i.test(query.trim()) && db.exec) {
        db.exec(query);
        return [];
      }
      const stmt = db.prepare(query);
      if (/^(select|with)\b/i.test(query.trim())) return stmt.all(...bindings);
      stmt.run(...bindings);
      return [];
    },
  };
}

type RowsCursor = {
  toArray?: () => unknown;
  [Symbol.iterator]?: () => Iterator<Record<string, unknown>>;
};

function rowsOf(sql: SqlStorage, query: string, ...bindings: unknown[]): Record<string, unknown>[] {
  return readRows(sql.exec(query, ...bindings) as RowsCursor | null);
}

function readRows(cursor: RowsCursor | null): Record<string, unknown>[] {
  if (cursor != null && typeof cursor.toArray === 'function') {
    const rows = cursor.toArray();
    if (Array.isArray(rows)) return rows.slice();
    if (rows != null && typeof (rows as Iterable<Record<string, unknown>>)[Symbol.iterator] === 'function') {
      return Array.from(rows as Iterable<Record<string, unknown>>);
    }
    throw new TypeError('SQL cursor toArray() did not return rows');
  }
  if (cursor != null && typeof cursor[Symbol.iterator] === 'function') {
    return Array.from(cursor as Iterable<Record<string, unknown>>);
  }
  throw new TypeError('SQL cursor is not iterable and has no toArray()');
}

function utf8ByteLength(value: string): number {
  const text = String(value);
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code < 0xd800 || code >= 0xe000) {
      bytes += 3;
    } else if (index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (code < 0xdc00 && next >= 0xdc00 && next < 0xe000) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function migrate(sql: SqlStorage): void {
  const statements = [
    `CREATE TABLE IF NOT EXISTS notes (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      tags TEXT NOT NULL DEFAULT '',
      headings TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL DEFAULT '',
      teaser TEXT NOT NULL DEFAULT '',
      visibility TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      source TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    )`,
    `CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
      title, tags, headings, teaser, body,
      content='notes', content_rowid='rowid',
      tokenize='porter unicode61'
    )`,
    `CREATE TABLE IF NOT EXISTS queue (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      payload TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS sync_state (
      source_id TEXT PRIMARY KEY,
      etag TEXT,
      last_hash TEXT,
      failures INTEGER NOT NULL DEFAULT 0,
      paused INTEGER NOT NULL DEFAULT 0,
      last_sync_at TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS sync_status (
      source_id TEXT PRIMARY KEY,
      status TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS rate_counters (
      bucket TEXT PRIMARY KEY,
      count INTEGER NOT NULL,
      window_start TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS inbox_notes (
      id TEXT PRIMARY KEY,
      author TEXT NOT NULL,
      body TEXT NOT NULL,
      paid INTEGER NOT NULL DEFAULT 0,
      amount_cents INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      alerted INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE TABLE IF NOT EXISTS capability_grants (
      nonce TEXT PRIMARY KEY,
      vault_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      issuer TEXT NOT NULL,
      issued_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      revoked INTEGER NOT NULL DEFAULT 0,
      target TEXT NOT NULL DEFAULT 'local',
      created_at TEXT NOT NULL
    )`,
    `CREATE TRIGGER IF NOT EXISTS notes_ai AFTER INSERT ON notes BEGIN
      INSERT INTO notes_fts(rowid, title, tags, headings, teaser, body)
      VALUES (new.rowid, new.title, new.tags, new.headings, new.teaser, new.body);
    END`,
    `CREATE TRIGGER IF NOT EXISTS notes_ad AFTER DELETE ON notes BEGIN
      INSERT INTO notes_fts(notes_fts, rowid, title, tags, headings, teaser, body)
      VALUES ('delete', old.rowid, old.title, old.tags, old.headings, old.teaser, old.body);
    END`,
    `CREATE TRIGGER IF NOT EXISTS notes_au AFTER UPDATE ON notes BEGIN
      INSERT INTO notes_fts(notes_fts, rowid, title, tags, headings, teaser, body)
      VALUES ('delete', old.rowid, old.title, old.tags, old.headings, old.teaser, old.body);
      INSERT INTO notes_fts(rowid, title, tags, headings, teaser, body)
      VALUES (new.rowid, new.title, new.tags, new.headings, new.teaser, new.body);
    END`,
  ];
  for (const statement of statements) sql.exec(statement);
}

interface InboxNote {
  id: string;
  author: string;
  body: string;
  paid: number;
  amount_cents: number;
  created_at: string;
  alerted: number;
}

interface NoteRow {
  id: string;
  title: string;
  body: string;
  tags: string;
  headings: string;
  summary: string;
  teaser: string;
  visibility: NoteVisibility;
  content_hash: string;
  bytes: number;
  source: string;
  updated_at: string;
}

function asNote(row: Record<string, unknown>): NoteRow {
  return {
    id: String(row.id),
    title: String(row.title),
    body: String(row.body),
    tags: String(row.tags || ''),
    headings: String(row.headings || ''),
    summary: String(row.summary || ''),
    teaser: String(row.teaser || ''),
    visibility: row.visibility === 'supporter' ? 'supporter' : 'public',
    content_hash: String(row.content_hash || ''),
    bytes: Number(row.bytes || 0),
    source: String(row.source || ''),
    updated_at: String(row.updated_at || ''),
  };
}

function cardOf(note: NoteRow): PublicCard {
  return publicCard(note);
}

function sameText(left: string, right: string): boolean {
  return left.replace(/\s+/g, ' ').trim() === right.replace(/\s+/g, ' ').trim();
}

function clearTeaser(note: NoteRow): string {
  const summary = publicTeaser(note.summary);
  if (summary && !sameText(summary, note.body)) return summary;
  const lead = publicTeaser((note.teaser.split('\n\n')[0] || '').trim());
  if (lead && !sameText(lead, note.body)) return lead;
  return 'This note is for supporters.';
}

function headingOutline(note: NoteRow): string[] {
  return note.headings.split('\n').map((line) => line.trim()).filter((line) => line.length > 0);
}

const MCP_PROTOCOL_VERSION = '2026-07-28';
const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2026-07-28', '2025-06-18', '2025-03-26']);

export const CAPABILITY_GRANT_SCOPES = ['vault:write', 'private-vault:write'] as const;
export type CapabilityGrantScope = (typeof CAPABILITY_GRANT_SCOPES)[number];
export const CAPABILITY_GRANT_TARGETS = ['local', 'tailnet'] as const;
export type CapabilityGrantTarget = (typeof CAPABILITY_GRANT_TARGETS)[number];

export interface CapabilityGrant {
  scope: string;
  vaultId: string;
  issuer: string;
  issuedAt: string;
  expiresAt: string;
  revoked: boolean;
  nonce: string;
  target?: string;
  protocol?: string;
  signature?: string;
}

export const CAPABILITY_GRANT_SCHEMA = {
  type: 'object',
  required: ['scope', 'vaultId', 'issuer', 'issuedAt', 'expiresAt', 'revoked', 'nonce'],
  additionalProperties: false,
  properties: {
    scope: { type: 'string', enum: [...CAPABILITY_GRANT_SCOPES] },
    vaultId: { type: 'string', minLength: 1 },
    issuer: { type: 'string', minLength: 1 },
    issuedAt: { type: 'string', format: 'date-time' },
    expiresAt: { type: 'string', format: 'date-time' },
    revoked: { type: 'boolean' },
    nonce: { type: 'string', minLength: 1 },
    target: { type: 'string', enum: [...CAPABILITY_GRANT_TARGETS] },
    protocol: { type: 'string', minLength: 1 },
    signature: { type: 'string', minLength: 1 },
  },
} as const;

export type CapabilityGrantErrorCode =
  | 'INVALID_GRANT_SCHEMA'
  | 'GRANT_EXPIRED'
  | 'GRANT_NOT_YET_VALID'
  | 'GRANT_REVOKED'
  | 'GRANT_OUT_OF_SCOPE'
  | 'HOSTED_WRITE_TARGET'
  | 'INVALID_GRANT_SIGNATURE';

export class HostedWriteIsolationError extends Error {
  readonly type = 'HostedWriteIsolationError';
  readonly code = 'HOSTED_WRITE_ISOLATION';
  readonly rpcCode = -32602;
  readonly status = 403;
  readonly requiredProtocol = 'outrigger-protocol v0.3.0';
  readonly requiredRouter = 'harbormaster';
  readonly containment = '-32602 path containment';
  readonly details?: Record<string, unknown>;

  constructor(details?: Record<string, unknown>, message?: string) {
    super(
      message ||
        'Hosted Pennant MCP v1 is read-only for private vaults: route private-vault write calls through local/tailnet outrigger-protocol v0.3.0 + harbormaster (-32602 path containment).',
    );
    this.name = 'HostedWriteIsolationError';
    this.details = details;
  }

  toRpcError(id: unknown): Record<string, unknown> {
    return {
      jsonrpc: '2.0',
      id,
      error: {
        code: this.rpcCode,
        message: this.message,
        data: {
          type: this.type,
          code: this.code,
          rpcCode: this.rpcCode,
          requiredProtocol: this.requiredProtocol,
          requiredRouter: this.requiredRouter,
          containment: this.containment,
          ...(this.details || {}),
        },
      },
    };
  }

  toHttpBody(): Record<string, unknown> {
    return {
      ok: false,
      type: this.type,
      code: this.code,
      rpcCode: this.rpcCode,
      error: this.message,
      requiredProtocol: this.requiredProtocol,
      requiredRouter: this.requiredRouter,
      containment: this.containment,
      ...(this.details ? { details: this.details } : {}),
    };
  }
}

export class CapabilityGrantError extends Error {
  readonly type = 'CapabilityGrantError';
  readonly code: CapabilityGrantErrorCode;
  readonly rpcCode = -32602;
  readonly status = 403;

  constructor(code: CapabilityGrantErrorCode, message: string) {
    super(message);
    this.name = 'CapabilityGrantError';
    this.code = code;
  }
}

const PRIVATE_VAULT_WRITE_TOOLS = new Set([
  'write_note',
  'create_note',
  'update_note',
  'delete_note',
  'append_note',
  'patch_note',
  'upsert_note',
  'vault_write',
  'write_vault',
  'private_write',
  'write_file',
  'put_note',
  'save_note',
  'move_note',
  'rename_note',
]);

const PRIVATE_VAULT_WRITE_METHODS = new Set([
  'vault/write',
  'private_vault/write',
  'notes/write',
  'vault/create',
  'vault/update',
  'vault/delete',
]);

export function isPrivateVaultWriteArgs(args?: Record<string, unknown>): boolean {
  if (!args || typeof args !== 'object') return false;
  if (args.privateVault === true || args.private_vault === true) return true;
  if (args.target === 'private-vault' || args.writeTarget === 'private-vault' || args.write_target === 'private-vault') return true;
  if (typeof args.vaultId === 'string' && args.vaultId.trim() !== '') return true;
  if (typeof args.vault_id === 'string' && args.vault_id.trim() !== '') return true;
  if (typeof args.vaultPath === 'string' && args.vaultPath.trim() !== '') return true;
  if (typeof args.vault_path === 'string' && args.vault_path.trim() !== '') return true;
  if (args.scope === 'vault:write' || args.scope === 'private-vault:write') return true;
  if (args.capabilityGrant !== undefined || args.grant !== undefined) return true;
  return false;
}

export function isPrivateVaultWriteCall(toolName: string, args?: Record<string, unknown>): boolean {
  const normalized = toolName.trim().toLowerCase();
  if (PRIVATE_VAULT_WRITE_TOOLS.has(normalized)) return true;
  return isPrivateVaultWriteArgs(args);
}

export function assertHostedWriteIsolation(input: {
  method?: string;
  toolName?: string;
  args?: Record<string, unknown>;
  path?: string;
}): void {
  if (input.path && (input.path === '/api/vault/write' || input.path === '/api/private-vault/write' || input.path === '/vault/write')) {
    throw new HostedWriteIsolationError({ path: input.path });
  }
  if (input.method && PRIVATE_VAULT_WRITE_METHODS.has(input.method.trim().toLowerCase())) {
    throw new HostedWriteIsolationError({ method: input.method });
  }
  if (input.toolName && isPrivateVaultWriteCall(input.toolName, input.args)) {
    throw new HostedWriteIsolationError({ tool: input.toolName });
  }
}

export function isHostedWriteTarget(input: { target?: string; vaultId?: string }): boolean {
  if (input.target !== undefined) {
    const normalizedTarget = input.target.trim().toLowerCase();
    if (normalizedTarget !== 'local' && normalizedTarget !== 'tailnet') {
      return true;
    }
  }
  if (input.vaultId !== undefined) {
    const normalizedVault = input.vaultId.trim().toLowerCase();
    if (
      normalizedVault === 'hosted' ||
      normalizedVault === 'hosted-mcp' ||
      normalizedVault === 'hosted-do' ||
      normalizedVault === 'pennant-hosted' ||
      normalizedVault.startsWith('hosted:') ||
      normalizedVault.startsWith('do:') ||
      normalizedVault.startsWith('https://') ||
      normalizedVault.startsWith('http://') ||
      normalizedVault.startsWith('pennant://')
    ) {
      return true;
    }
  }
  return false;
}

export function canonicalCapabilityGrant(grant: Omit<CapabilityGrant, 'signature'>): string {
  return [
    'pennant-capability-grant-v1',
    grant.scope.trim(),
    grant.vaultId.trim(),
    grant.issuer.trim(),
    grant.issuedAt.trim(),
    grant.expiresAt.trim(),
    grant.revoked ? '1' : '0',
    grant.nonce.trim(),
    (grant.target || 'local').trim().toLowerCase(),
    (grant.protocol || 'outrigger-protocol/0.3.0').trim(),
  ].join('\n');
}

export function signCapabilityGrant(grant: Omit<CapabilityGrant, 'signature'>, secret: string): string {
  return crypto.createHmac('sha256', secret).update(canonicalCapabilityGrant(grant), 'utf8').digest('hex');
}

export function verifyCapabilityGrantSignature(grant: CapabilityGrant, secret: string): boolean {
  if (typeof grant.signature !== 'string' || !/^[0-9a-fA-F]{64}$/.test(grant.signature.trim())) {
    return false;
  }
  const expected = signCapabilityGrant(grant, secret);
  const left = Buffer.from(expected, 'hex');
  const right = Buffer.from(grant.signature.trim(), 'hex');
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

export function parseCapabilityGrant(raw: unknown): CapabilityGrant {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CapabilityGrantError('INVALID_GRANT_SCHEMA', 'capability grant must be an object');
  }
  const record = raw as Record<string, unknown>;
  const reqString = (field: string): string => {
    const value = record[field];
    if (typeof value !== 'string' || value.trim() === '') {
      throw new CapabilityGrantError('INVALID_GRANT_SCHEMA', `capability grant requires non-empty ${field}`);
    }
    return value.trim();
  };
  if (typeof record.revoked !== 'boolean') {
    throw new CapabilityGrantError('INVALID_GRANT_SCHEMA', 'capability grant requires boolean revoked flag');
  }
  const grant: CapabilityGrant = {
    scope: reqString('scope'),
    vaultId: reqString('vaultId'),
    issuer: reqString('issuer'),
    issuedAt: reqString('issuedAt'),
    expiresAt: reqString('expiresAt'),
    revoked: record.revoked,
    nonce: reqString('nonce'),
  };
  if (record.target !== undefined) {
    if (typeof record.target !== 'string' || record.target.trim() === '') {
      throw new CapabilityGrantError('INVALID_GRANT_SCHEMA', 'capability grant target must be a non-empty string');
    }
    grant.target = record.target.trim();
  }
  if (record.protocol !== undefined) {
    if (typeof record.protocol !== 'string' || record.protocol.trim() === '') {
      throw new CapabilityGrantError('INVALID_GRANT_SCHEMA', 'capability grant protocol must be a non-empty string');
    }
    grant.protocol = record.protocol.trim();
  }
  if (record.signature !== undefined) {
    if (typeof record.signature !== 'string' || record.signature.trim() === '') {
      throw new CapabilityGrantError('INVALID_GRANT_SCHEMA', 'capability grant signature must be a non-empty string');
    }
    grant.signature = record.signature.trim();
  }
  return grant;
}

export interface VerifyCapabilityGrantOptions {
  nowMs?: number;
  allowedScopes?: readonly string[];
  expectedVaultId?: string;
  expectedIssuer?: string;
  revokedNonces?: ReadonlySet<string>;
  secret?: string;
}

export function verifyCapabilityGrant(raw: unknown, options: VerifyCapabilityGrantOptions = {}): CapabilityGrant {
  const grant = parseCapabilityGrant(raw);
  if (isHostedWriteTarget({ target: grant.target, vaultId: grant.vaultId })) {
    throw new CapabilityGrantError(
      'HOSTED_WRITE_TARGET',
      'capability grant cannot target hosted Pennant MCP; bind private-write handoffs to local/tailnet outrigger-protocol v0.3.0 + harbormaster (-32602 path containment)',
    );
  }
  if (grant.revoked || options.revokedNonces?.has(grant.nonce)) {
    throw new CapabilityGrantError('GRANT_REVOKED', 'capability grant has been revoked');
  }
  const issuedMs = Date.parse(grant.issuedAt);
  const expiresMs = Date.parse(grant.expiresAt);
  if (Number.isNaN(issuedMs) || Number.isNaN(expiresMs) || expiresMs <= issuedMs) {
    throw new CapabilityGrantError('INVALID_GRANT_SCHEMA', 'capability grant timestamps are invalid');
  }
  const nowMs = options.nowMs ?? Date.now();
  if (nowMs > expiresMs) {
    throw new CapabilityGrantError('GRANT_EXPIRED', 'capability grant has expired');
  }
  if (nowMs < issuedMs) {
    throw new CapabilityGrantError('GRANT_NOT_YET_VALID', 'capability grant is not yet valid');
  }
  const allowedScopes = options.allowedScopes ?? CAPABILITY_GRANT_SCOPES;
  if (!allowedScopes.includes(grant.scope)) {
    throw new CapabilityGrantError('GRANT_OUT_OF_SCOPE', `capability grant scope "${grant.scope}" is out of scope`);
  }
  if (options.expectedVaultId && grant.vaultId !== options.expectedVaultId) {
    throw new CapabilityGrantError('GRANT_OUT_OF_SCOPE', 'capability grant vaultId does not match expected vault');
  }
  if (options.expectedIssuer && grant.issuer !== options.expectedIssuer) {
    throw new CapabilityGrantError('GRANT_OUT_OF_SCOPE', 'capability grant issuer does not match expected issuer');
  }
  if (options.secret && !verifyCapabilityGrantSignature(grant, options.secret)) {
    throw new CapabilityGrantError('INVALID_GRANT_SIGNATURE', 'capability grant signature verification failed');
  }
  return grant;
}

function publicOrigin(request: Request, handle: string): string {
  const host = (request.headers.get('host') || '').split(',')[0].trim().toLowerCase();
  if (host && /^[a-z0-9.-]+(?::\d+)?$/.test(host) && host !== 'tenant.internal') {
    return `https://${host}`;
  }
  if (handle === 'alanwoodyard') return 'https://mcp.alanwoodyard.com';
  return `https://${handle || 'pennant'}.pennant.laylinedigital.com`;
}

function supporterMaterial(args?: Record<string, unknown>): string {
  if (!args) return '';
  if (typeof args.pair === 'string') return args.pair.trim();
  if (typeof args.key === 'string') return args.key.trim();
  return '';
}

export class TenantNodeDO {
  private readonly ctx: DoCtx;
  private readonly env: TenantEnv;
  private readonly ready: Promise<void>;

  constructor(ctx: DoCtx, env: TenantEnv) {
    this.ctx = ctx;
    this.env = env;
    this.ready = ctx.blockConcurrencyWhile(async () => {
      migrate(ctx.storage.sql);
    });
  }

  private sql(): SqlStorage {
    return this.ctx.storage.sql;
  }

  private now(): number {
    return this.env.now ? this.env.now() : Date.now();
  }

  private counter(bucket: string): number {
    const found = rowsOf(this.sql(), 'SELECT count AS n FROM rate_counters WHERE bucket = ? LIMIT 20', bucket);
    return found.length ? Number(found[0].n) : 0;
  }

  private setCounter(bucket: string, count: number, windowStart: string): void {
    this.sql().exec('DELETE FROM rate_counters WHERE bucket = ?', bucket);
    this.sql().exec('INSERT INTO rate_counters (bucket, count, window_start) VALUES (?, ?, ?)', bucket, count, windowStart);
  }

  private stateValue(sourceId: string): string {
    const found = rowsOf(this.sql(), 'SELECT etag FROM sync_state WHERE source_id = ? LIMIT 20', sourceId);
    return found.length ? String(found[0].etag || '') : '';
  }

  private upsertState(sourceId: string, etag: string, extra?: { failures?: number; paused?: number; lastHash?: string; lastSyncAt?: string; status?: 'ok' | 'unchanged' | 'paused' }): void {
    this.sql().exec('DELETE FROM sync_state WHERE source_id = ?', sourceId);
    this.sql().exec(
      'INSERT INTO sync_state (source_id, etag, last_hash, failures, paused, last_sync_at) VALUES (?, ?, ?, ?, ?, ?)',
      sourceId,
      etag,
      extra?.lastHash || '',
      extra?.failures || 0,
      extra?.paused || 0,
      extra?.lastSyncAt || '',
    );
    if (extra?.status) {
      this.sql().exec('DELETE FROM sync_status WHERE source_id = ?', sourceId);
      this.sql().exec('INSERT INTO sync_status (source_id, status) VALUES (?, ?)', sourceId, extra.status);
    }
  }

  sourceStatuses(): Array<{ id: string; last_sync_at: string; paused: boolean; failures: number; status: 'ok' | 'unchanged' | 'paused' }> {
    const states = rowsOf(
      this.sql(),
      `SELECT source_id, failures, paused, last_sync_at
       FROM sync_state
       WHERE source_id NOT IN ('__plan__', '__sync__', '__digest__')
       ORDER BY source_id ASC
       LIMIT 20`,
    );
    const statuses = rowsOf(
      this.sql(),
      'SELECT source_id, status FROM sync_status LIMIT 20',
    );
    const statusMap = new Map<string, string>();
    for (const row of statuses) {
      statusMap.set(String(row.source_id), String(row.status || ''));
    }
    return states.map((row) => {
      const id = String(row.source_id);
      const paused = Number(row.paused) === 1;
      const recorded = statusMap.get(id);
      const status: 'ok' | 'unchanged' | 'paused' = paused
        ? 'paused'
        : recorded === 'unchanged'
          ? 'unchanged'
          : 'ok';
      return {
        id,
        last_sync_at: String(row.last_sync_at || ''),
        paused,
        failures: Number(row.failures || 0),
        status,
      };
    });
  }

  plan(): McpPlan {
    return this.stateValue('__plan__') === 'mcp-network' ? 'mcp-network' : 'mcp-solo';
  }

  setPlan(plan: McpPlan): void {
    this.upsertState('__plan__', plan);
  }

  syncDisabled(): boolean {
    const found = rowsOf(this.sql(), 'SELECT paused FROM sync_state WHERE source_id = ? LIMIT 20', '__sync__');
    return found.length > 0 && Number(found[0].paused) === 1;
  }

  disableSync(): void {
    this.upsertState('__sync__', 'disabled', { paused: 1, lastSyncAt: new Date(this.now()).toISOString() });
  }

  usage(): { bytes: number; chunks: number } {
    return { bytes: this.counter('quota:bytes'), chunks: this.counter('quota:chunks') };
  }

  writesToday(): number {
    return this.counter(`writes:${utcDay(this.now())}`);
  }

  verifyHandoffGrant(
    rawGrant: unknown,
    options: Omit<VerifyCapabilityGrantOptions, 'nowMs' | 'revokedNonces'> = {},
  ): CapabilityGrant {
    const grant = verifyCapabilityGrant(rawGrant, {
      ...options,
      nowMs: this.now(),
    });
    const rows = rowsOf(
      this.sql(),
      'SELECT revoked FROM capability_grants WHERE nonce = ? LIMIT 20',
      grant.nonce,
    );
    if (rows.length > 0 && Number(rows[0].revoked) === 1) {
      throw new CapabilityGrantError('GRANT_REVOKED', 'capability grant has been revoked');
    }
    return grant;
  }

  revokeHandoffGrant(grant: CapabilityGrant): void {
    const nowIso = new Date(this.now()).toISOString();
    this.sql().exec('DELETE FROM capability_grants WHERE nonce = ?', grant.nonce);
    this.sql().exec(
      `INSERT INTO capability_grants (nonce, vault_id, scope, issuer, issued_at, expires_at, revoked, target, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      grant.nonce,
      grant.vaultId,
      grant.scope,
      grant.issuer,
      grant.issuedAt,
      grant.expiresAt,
      grant.target || 'local',
      nowIso,
    );
  }

  writeNote(input: {
    id: string;
    title: string;
    body: string;
    tags: string;
    visibility: NoteVisibility;
    summary?: string;
    source: string;
    updatedAt: string;
  }): { skipped: boolean; id: string } {
    const teaserBody = splitFrontmatter(input.body).body.trim() || input.body;
    const teaser = buildTeaser({ summary: input.summary, body: teaserBody });
    const visibility: NoteVisibility = input.visibility === 'supporter' ? 'supporter' : 'public';
    const tags = input.tags || '';
    const hash = noteContentHash({ title: input.title, body: input.body, visibility, tags });
    const bytes = utf8ByteLength([input.title, input.body, tags, teaser.teaser, teaser.headings].join('\n'));
    const id = input.id.toLowerCase().replace(/[^a-z0-9._:-]+/g, '-').replace(/^-|-$/g, '').slice(0, 120) || 'note';
    const existing = rowsOf(this.sql(), 'SELECT content_hash, bytes, source FROM notes WHERE id = ? LIMIT 20', id);
    if (existing.length && hashesMatch(String(existing[0].content_hash), hash) && String(existing[0].source || '') === input.source) {
      return { skipped: true, id };
    }
    const plan = this.plan();
    const usage = this.usage();
    const oldBytes = existing.length ? Number(existing[0].bytes) : 0;
    assertCapacity({
      plan,
      bytes: usage.bytes - oldBytes,
      chunks: usage.chunks,
      addBytes: bytes,
      addChunks: existing.length ? 0 : 1,
    });
    assertDailyWrites(plan, this.writesToday());
    const fields = [input.title, input.body, tags, teaser.headings, input.summary || '', teaser.teaser, visibility, hash, bytes, input.source, input.updatedAt, id];
    if (existing.length) {
      this.sql().exec(
        `UPDATE notes SET title = ?, body = ?, tags = ?, headings = ?, summary = ?, teaser = ?, visibility = ?, content_hash = ?, bytes = ?, source = ?, updated_at = ? WHERE id = ?`,
        ...fields,
      );
    } else {
      this.sql().exec(
        `INSERT INTO notes (title, body, tags, headings, summary, teaser, visibility, content_hash, bytes, source, updated_at, id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ...fields,
      );
    }
    this.setCounter('quota:bytes', usage.bytes - oldBytes + bytes, input.updatedAt);
    this.setCounter('quota:chunks', usage.chunks + (existing.length ? 0 : 1), input.updatedAt);
    const day = utcDay(this.now());
    this.setCounter(`writes:${day}`, this.writesToday() + 1, input.updatedAt);
    return { skipped: false, id };
  }

  search(query: string): PublicCard[] {
    const cleaned = query.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').trim();
    if (!cleaned) return [];
    try {
      const found = rowsOf(
        this.sql(),
        `SELECT n.id, n.title, n.tags, n.headings, n.teaser, n.visibility
         FROM notes n
         WHERE n.rowid IN (SELECT rowid FROM notes_fts WHERE notes_fts MATCH ? LIMIT 20)
         LIMIT 20`,
        cleaned,
      );
      return found.map((row) => cardOf(asNote(row)));
    } catch {
      return [];
    }
  }

  listInbox(): InboxNote[] {
    const found = rowsOf(
      this.sql(),
      'SELECT id, author, body, paid, amount_cents, created_at, alerted FROM inbox_notes ORDER BY created_at ASC LIMIT 20',
    );
    return found.map((row) => ({
      id: String(row.id),
      author: String(row.author),
      body: String(row.body),
      paid: Number(row.paid),
      amount_cents: Number(row.amount_cents),
      created_at: String(row.created_at),
      alerted: Number(row.alerted),
    }));
  }

  listCards(): PublicCard[] {
    const found = rowsOf(
      this.sql(),
      `SELECT id, title, tags, headings, teaser, visibility
       FROM notes
       ORDER BY CASE WHEN source = 'seed' THEN 0 WHEN visibility = 'public' THEN 1 ELSE 2 END, updated_at DESC
       LIMIT 20`,
    );
    return found.map((row) => cardOf(asNote(row)));
  }

  readRow(id: string): NoteRow | null {
    const found = rowsOf(
      this.sql(),
      'SELECT id, title, body, tags, headings, summary, teaser, visibility, content_hash, bytes, source, updated_at FROM notes WHERE id = ? LIMIT 20',
      id,
    );
    return found.length ? asNote(found[0]) : null;
  }

  exportSince(sinceIso: string): BackupRow[] {
    const out: BackupRow[] = [];
    let offset = 0;
    while (out.length < 100000) {
      const page = rowsOf(
        this.sql(),
        'SELECT id, title, body, updated_at FROM notes WHERE updated_at >= ? ORDER BY updated_at LIMIT 20 OFFSET ?',
        sinceIso,
        offset,
      );
      for (const row of page) {
        out.push({
          id: String(row.id),
          title: String(row.title),
          body: String(row.body),
          updatedAt: String(row.updated_at),
        });
      }
      if (page.length < 20) break;
      offset += 20;
    }
    return out;
  }

  private async turnstileOk(token: unknown): Promise<boolean> {
    if (typeof token !== 'string' || token.length < 10 || token.length > 2048) return false;
    if (!this.env.TURNSTILE_SECRET) return false;
    const fetchImpl = this.env.fetchImpl ?? fetch;
    const body = new URLSearchParams({ secret: this.env.TURNSTILE_SECRET, response: token });
    const response = await fetchImpl('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body });
    if (!response.ok) return false;
    const parsed = await response.json() as { success?: boolean };
    return parsed.success === true;
  }

  private pairingOk(code: unknown): boolean {
    if (typeof code !== 'string' || !/^[A-F0-9]{8}$/i.test(code.trim())) return false;
    return this.counter(`pair:${sha256Hex(code.trim().toUpperCase())}`) === 1;
  }

  async fetch(request: Request): Promise<Response> {
    await this.ready;
    const url = new URL(request.url);
    const handle = (request.headers.get('x-pennant-handle') || '').toLowerCase();
    try {
      if (request.method === 'GET' && url.pathname === '/internal/usage') {
        return Response.json({ ...this.usage(), writesToday: this.writesToday(), plan: this.plan(), syncDisabled: this.syncDisabled() });
      }
      if (request.method === 'GET' && url.pathname === '/internal/status') {
        return Response.json({ ok: true, sources: this.sourceStatuses() });
      }
      if (request.method === 'GET' && url.pathname === '/internal/export') {
        const since = url.searchParams.get('since') || new Date(0).toISOString();
        const bytes = JSON.stringify(this.exportSince(since));
        return new Response(bytes, { headers: { 'content-type': 'application/json' } });
      }
      if (request.method === 'POST' && url.pathname === '/internal/disable-sync') {
        this.disableSync();
        return Response.json({ ok: true, paused: this.syncDisabled() });
      }
      if (request.method === 'POST' && url.pathname === '/internal/delete-all') {
        await this.ctx.storage.deleteAll();
        return Response.json({ ok: true });
      }
      if (request.method === 'POST' && url.pathname === '/internal/sync') {
        if (this.syncDisabled()) return Response.json({ ok: true, skipped: true, reason: 'sync disabled' });
        const sources = await request.json() as ImportSourceState[];
        const notes = [];
        const next = [];
        const reports = [];
        for (const source of sources.slice(0, 20)) {
          const result = await runImport(source, { nowMs: this.now(), fetchImpl: this.env.fetchImpl, handle });
          const syncStatus: 'ok' | 'unchanged' | 'paused' = result.state.paused
            ? 'paused'
            : result.report.status === 'unchanged'
              ? 'unchanged'
              : 'ok';
          this.upsertState(result.state.id || source.id, result.state.etag || '', {
            failures: result.state.failures,
            paused: result.state.paused ? 1 : 0,
            lastHash: result.state.contentHash || '',
            lastSyncAt: new Date(this.now()).toISOString(),
            status: syncStatus,
          });
          next.push(result.state);
          reports.push(result.report);
          for (const note of result.notes) {
            notes.push(this.writeNote(note));
          }
        }
        return Response.json({ ok: true, notes, sources: next, reports });
      }
      if (request.method === 'POST' && url.pathname === '/internal/onboard') {
        const body = await request.json() as { sources?: OnboardSourceInput[] };
        const imported = await runOnboardSources(body.sources || [], {
          nowMs: this.now(),
          handle,
          fetchImpl: this.env.fetchImpl,
        });
        const written = imported.notes.map((note) => this.writeNote(note));
        return Response.json({ ok: true, written, ran: imported.ran, sources: imported.sources, states: imported.states });
      }
      if (request.method === 'GET' && url.pathname === '/v1/inbox') {
        const presented = bearer(request.headers.get('authorization'));
        if (!timingToken(presented, this.env.INGEST_BEARER)) {
          return Response.json({ ok: false, error: 'bearer required' }, { status: 401 });
        }
        return Response.json({ ok: true, handle, notes: this.listInbox() });
      }
      if (request.method === 'POST' && (url.pathname === '/api/vault/write' || url.pathname === '/api/private-vault/write' || url.pathname === '/vault/write')) {
        throw new HostedWriteIsolationError({ path: url.pathname });
      }
      if (request.method === 'POST' && (url.pathname === '/api/ingest' || url.pathname === '/ingest')) {
        const presented = bearer(request.headers.get('authorization'));
        if (!timingToken(presented, this.env.INGEST_BEARER)) {
          return Response.json({ ok: false, error: 'bearer required' }, { status: 401 });
        }
        const push = await request.json() as Partial<HoistPush> & {
          plan?: McpPlan;
          url?: string;
          note?: string;
          markdown?: string;
          content?: string;
          title?: string;
          tags?: string;
          vaultId?: string;
          vault_id?: string;
          vaultPath?: string;
          vault_path?: string;
          privateVault?: boolean;
          private_vault?: boolean;
          target?: string;
          writeTarget?: string;
          write_target?: string;
          scope?: string;
          capabilityGrant?: unknown;
          grant?: unknown;
        };
        if (isPrivateVaultWriteArgs(push as Record<string, unknown>)) {
          throw new HostedWriteIsolationError({ path: url.pathname });
        }
        if (push.plan === 'mcp-network' || push.plan === 'mcp-solo') this.setPlan(push.plan);
        const nowIso = new Date(this.now()).toISOString();
        if (push.source === 'pennant-hoist' || Array.isArray(push.notes)) {
          const written = notesFromHoistPush(push as HoistPush, nowIso).map((note) => this.writeNote(note));
          return Response.json({ ok: true, written, chunkCount: written.length, status: 'indexed' });
        }
        const written: Array<{ skipped: boolean; id: string }> = [];
        const rawUrl = typeof push.url === 'string' ? push.url.trim() : '';
        const rawNote = typeof push.note === 'string'
          ? push.note.trim()
          : typeof push.markdown === 'string'
            ? push.markdown.trim()
            : typeof push.content === 'string'
              ? push.content.trim()
              : '';
        if (rawUrl) {
          const fetched = await fetchPublic(rawUrl, { fetchImpl: this.env.fetchImpl });
          const text = new TextDecoder().decode(fetched.body);
          const htmlTitle = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(text)?.[1]?.replace(/\s+/g, ' ').trim();
          const cleaned = text
            .replace(/<script[\s\S]*?<\/script>/gi, ' ')
            .replace(/<style[\s\S]*?<\/style>/gi, ' ')
            .replace(/<[^>]+>/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
          if (cleaned) {
            written.push(this.writeNote({
              id: `intake-${sha256Hex(rawUrl).slice(0, 16)}`,
              title: (typeof push.title === 'string' && push.title.trim()) || htmlTitle || rawUrl,
              body: rawNote ? `${rawNote}\n\n${cleaned}` : cleaned,
              tags: typeof push.tags === 'string' ? push.tags : 'intake,url',
              visibility: 'public',
              source: rawUrl,
              updatedAt: nowIso,
            }));
          }
        } else if (rawNote) {
          const title = (typeof push.title === 'string' && push.title.trim()) || rawNote.split('\n')[0].replace(/^#+\s*/, '').slice(0, 80) || 'Mobile Note';
          written.push(this.writeNote({
            id: `intake-${sha256Hex(`${title}\n${rawNote}`).slice(0, 16)}`,
            title,
            body: rawNote,
            tags: typeof push.tags === 'string' ? push.tags : 'intake,note',
            visibility: 'public',
            source: 'mobile-intake',
            updatedAt: nowIso,
          }));
        } else {
          return Response.json({ ok: false, error: 'url or note required' }, { status: 400 });
        }
        return Response.json({
          ok: true,
          written,
          chunkCount: written.length,
          status: 'indexed',
          source: rawUrl || 'mobile-intake',
        });
      }
      if (request.method === 'POST' && (url.pathname === '/' || url.pathname === '/mcp' || url.pathname === '/mcp/')) {
        const headerVersion = (request.headers.get('mcp-protocol-version') || '').trim();
        if (headerVersion && !SUPPORTED_PROTOCOL_VERSIONS.has(headerVersion)) {
          return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Unsupported MCP-Protocol-Version' } }, { status: 400 });
        }
        const payload = await request.json();
        const result = await this.rpc(payload, request, handle || 'tenant');
        const headers = new Headers({
          'content-type': 'application/json; charset=utf-8',
          'mcp-protocol-version': result.protocolVersion || headerVersion || MCP_PROTOCOL_VERSION,
        });
        if (result.sessionId) headers.set('mcp-session-id', result.sessionId);
        if (result.authenticate) headers.set('WWW-Authenticate', result.authenticate);
        if (result.empty) return new Response(null, { status: result.status, headers });
        return new Response(JSON.stringify(result.body), { status: result.status, headers });
      }
      return Response.json({ ok: false, error: 'not found' }, { status: 404 });
    } catch (error) {
      if (error instanceof HostedWriteIsolationError) {
        return Response.json(error.toHttpBody(), { status: error.status });
      }
      if (error instanceof CapabilityGrantError) {
        return Response.json({ ok: false, type: error.type, code: error.code, rpcCode: error.rpcCode, error: error.message }, { status: error.status });
      }
      if (error instanceof GuardrailError) {
        const body: Record<string, unknown> = { ok: false, error: error.message, code: error.code };
        if (error.details !== undefined) body.sources = error.details;
        return Response.json(body, { status: error.status });
      }
      const detail = error instanceof Error ? error.message : String(error);
      return Response.json({ ok: false, error: 'request failed', detail }, { status: 400 });
    }
  }

  private async rpc(payload: unknown, request: Request, handle: string): Promise<{ status: number; body: unknown; authenticate?: string; empty?: boolean; protocolVersion?: string; sessionId?: string }> {
    if (Array.isArray(payload)) {
      const results = [];
      for (const item of payload.slice(0, 20)) results.push((await this.rpc(item, request, handle)).body);
      return { status: 200, body: results };
    }
    if (!payload || typeof payload !== 'object') {
      return { status: 400, body: { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } } };
    }
    const message = payload as { jsonrpc?: string; id?: unknown; method?: string; params?: Record<string, unknown> };
    const id = message.id ?? null;
    if (message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return { status: 400, body: { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request' } } };
    }
    if (message.method.startsWith('notifications/')) return { status: 202, body: null, empty: true };
    if (PRIVATE_VAULT_WRITE_METHODS.has(message.method.trim().toLowerCase())) {
      return { status: 200, body: new HostedWriteIsolationError({ method: message.method }).toRpcError(id) };
    }
    if (message.method === 'initialize') {
      const requested = typeof message.params?.protocolVersion === 'string' ? message.params.protocolVersion.trim() : '';
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : MCP_PROTOCOL_VERSION;
      return {
        status: 200,
        protocolVersion,
        sessionId: crypto.randomUUID(),
        body: {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: { tools: { listChanged: false }, resources: {} },
            serverInfo: { name: 'pennant-mcp', version: '0.4.0', vendor: 'Layline Digital' },
          },
        },
      };
    }
    if (message.method === 'tools/list') {
      return { status: 200, body: { jsonrpc: '2.0', id, result: { tools: withCitationUiMeta(toolsForHandle(handle)) } } };
    }
    if (message.method === 'resources/list') {
      const resources = [
        {
          uri: `pennant://${handle}/SKILL.md`,
          name: 'SKILL.md',
          description: 'Progressive-disclosure skill pack metadata and instructions.',
          mimeType: 'text/markdown',
        },
        {
          uri: MCP_APP_CITATION_URI,
          name: 'Citation Card',
          description: 'Static SEP-1865 citation card with plain-text fallback.',
          mimeType: MCP_APP_MIME_TYPE,
          _meta: { ui: { csp: MCP_APP_CSP_META, prefersBorder: true } },
        },
        {
          uri: `ui://pennant/${handle}/citation-card`,
          name: 'Citation Card',
          description: 'Static SEP-1865 citation card with plain-text fallback.',
          mimeType: MCP_APP_MIME_TYPE,
          _meta: { ui: { csp: MCP_APP_CSP_META, prefersBorder: true } },
        },
        ...this.listCards().map((card) => ({
          uri: `pennant://${handle}/notes/${card.id}`,
          name: card.title,
          mimeType: 'text/markdown',
        })),
      ];
      return { status: 200, body: { jsonrpc: '2.0', id, result: { resources } } };
    }
    if (message.method === 'resources/read') {
      const uri = String(message.params?.uri || '');
      const origin = publicOrigin(request, handle);
      if (uri === `pennant://${handle}/SKILL.md` || uri === 'pennant://SKILL.md' || uri.endsWith('/SKILL.md')) {
        return {
          status: 200,
          body: {
            jsonrpc: '2.0',
            id,
            result: {
              contents: [
                {
                  uri,
                  mimeType: 'text/markdown',
                  text: renderSkillMd(origin, handle),
                },
              ],
            },
          },
        };
      }
      if (uri === `ui://pennant/${handle}/citation-card` || uri === MCP_APP_CITATION_URI) {
        const fallback = formatCitationPlainText({
          title: 'Pennant MCP Citation',
          source: `pennant://${handle}/notes`,
          offset: 'line 1',
          sha256: '0000000000000000000000000000000000000000000000000000000000000000',
          excerpt: 'Select a note or search result to inspect its cited excerpt, source path, offset, and SHA-256 hash.',
          url: sanitizeHttpsUrl(`${origin}/mcp`),
        });
        return {
          status: 200,
          body: {
            jsonrpc: '2.0',
            id,
            result: {
              contents: [
                {
                  uri,
                  mimeType: MCP_APP_MIME_TYPE,
                  text: renderMcpAppCardHtml(origin, handle),
                  _meta: { ui: { csp: MCP_APP_CSP_META, prefersBorder: true } },
                },
                {
                  uri: `${uri}#fallback`,
                  mimeType: 'text/plain',
                  text: fallback,
                },
              ],
            },
          },
        };
      }
      const noteId = uri.split('/').pop() || '';
      return this.readResult(id, handle, noteId, request);
    }
    if (message.method === 'tools/call') {
      const params = message.params || {};
      const name = String(params.name || '');
      const args = (params.arguments && typeof params.arguments === 'object' ? params.arguments : {}) as Record<string, unknown>;
      if (isPrivateVaultWriteCall(name, args)) {
        return { status: 200, body: new HostedWriteIsolationError({ tool: name }).toRpcError(id) };
      }
      if (name === 'read_note') return this.readResult(id, handle, String(args.id || ''), request, args);
      const called = await this.callTool(name, args, handle, request);
      if (called.authenticate) {
        return { status: 200, body: rpcResult(id, called.value), authenticate: called.authenticate };
      }
      return { status: 200, body: rpcResult(id, called.value, called.isError) };
    }
    return { status: 200, body: { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } } };
  }

  private async readResult(id: unknown, handle: string, noteId: string, request: Request, args?: Record<string, unknown>): Promise<{ status: number; body: unknown; authenticate?: string }> {
    const note = this.readRow(noteId);
    if (!note) {
      return { status: 200, body: rpcResult(id, { error: 'note not found' }, true) };
    }
    const origin = publicOrigin(request, handle);
    const source = note.source && note.source !== 'seed' ? note.source : `pennant://${handle}/notes/${note.id}`;
    const offset = 'line 1';
    const sha256 = note.content_hash;
    const excerpt = clearTeaser(note);
    if (note.visibility === 'public' || await this.canReadSupporter(request, handle, note.id, args)) {
      const url = sanitizeHttpsUrl(note.source) || sanitizeHttpsUrl(`${origin}/mcp`);
      const citationText = formatCitationPlainText({
        id: note.id,
        title: publicTitle(note.title),
        source,
        offset,
        sha256,
        excerpt,
        url,
      });
      return {
        status: 200,
        body: rpcResult(id, {
          id: note.id,
          title: publicTitle(note.title),
          visibility: note.visibility,
          body: note.body,
          source,
          offset,
          sha256,
          excerpt,
          ...(url ? { url } : {}),
          citationText,
        }),
      };
    }
    const secret = this.env.MACAROON_SECRET || '';
    const challenge = secret
      ? (await import('./ed25519.ts')).issueL402({ secret, handle, noteId: note.id, amountCents: 100, purpose: 'read' })
      : null;
    const support = sanitizeHttpsUrl(supportUrl(handle));
    const citationText = formatCitationPlainText({
      id: note.id,
      title: publicTitle(note.title),
      source,
      offset,
      sha256,
      excerpt,
      url: support,
    });
    const value = {
      id: note.id,
      title: publicTitle(note.title),
      visibility: note.visibility,
      teaser: excerpt,
      outline: headingOutline(note),
      supportUrl: supportUrl(handle),
      locked: true,
      source,
      offset,
      sha256,
      excerpt,
      ...(support ? { url: support } : {}),
      citationText,
      ...(challenge ? { l402: challenge.header } : {}),
    };
    return {
      status: 200,
      body: rpcResult(id, value),
      authenticate: challenge?.header,
    };
  }

  private async canReadSupporter(request: Request, handle: string, noteId: string, args?: Record<string, unknown>): Promise<boolean> {
    const header = request.headers.get('authorization') || '';
    if (header.toLowerCase().startsWith('l402 ') && this.env.MACAROON_SECRET) {
      if (verifyL402(header, this.env.MACAROON_SECRET, handle, noteId, 'read')) return true;
    }
    if (await this.supporterTokenOk(bearer(header), handle, noteId)) return true;
    const paired = supporterMaterial(args);
    if (paired.startsWith('v1.') && await this.supporterTokenOk(paired, handle, noteId)) return true;
    return false;
  }

  private async supporterTokenOk(token: string | null, handle: string, noteId?: string): Promise<boolean> {
    if (!token || !token.startsWith('v1.') || !this.env.SUPPORTER_PUBKEY) return false;
    return verifySupporterToken({
      token,
      publicKey: this.env.SUPPORTER_PUBKEY,
      handle,
      noteId,
      nowMs: this.now(),
    });
  }

  private searchCitations(cards: PublicCard[], handle: string, origin: string): { citations: CitationData[]; citationText: string } {
    const citations: CitationData[] = cards.map((card) => {
      const row = this.readRow(card.id);
      const source = row?.source && row.source !== 'seed' ? row.source : `pennant://${handle}/notes/${card.id}`;
      const url = sanitizeHttpsUrl(row?.source) || sanitizeHttpsUrl(`${origin}/mcp`);
      return {
        id: card.id,
        title: card.title,
        source,
        offset: 'line 1',
        sha256: row?.content_hash || '',
        excerpt: card.teaser,
        ...(url ? { url } : {}),
      };
    });
    const citationText = citations.length > 0
      ? citations.map((citation) => formatCitationPlainText(citation)).join('\n\n')
      : 'No matching notes.';
    return { citations, citationText };
  }

  private async callTool(name: string, args: Record<string, unknown>, handle: string, request: Request): Promise<{ value: unknown; isError?: boolean; authenticate?: string }> {
    const cards = this.listCards();
    if (name === 'start_here') return { value: { author: handle === 'alanwoodyard' ? 'Alan Woodyard' : handle, notes: cards } };
    if (name === 'search') {
      const matched = this.search(String(args.query || ''));
      const origin = publicOrigin(request, handle);
      const { citations, citationText } = this.searchCitations(matched, handle, origin);
      return { value: { notes: matched, citations, citationText } };
    }
    if (name === 'check_role_fit') return { value: roleFit(String(args.role || ''), cards) };
    if (name === 'guardrail_demo') return { value: { text: guardrailDemoText() } };
    if (name === 'decisions') return { value: { notes: filterByTag(cards, 'adr') } };
    if (name === 'war_stories') return { value: { notes: filterByTag(cards, 'war_stories') } };
    if (name === 'workflow_recipes') return { value: { notes: filterByTag(cards, 'workflow') } };
    if (name === 'whats_shipping') return { value: { notes: cards.filter((card) => /\b(github|shipping)\b/.test(card.tags)).slice(0, 20) } };
    if (name === 'you_make_the_call') {
      const prompt = cards.find((card) => card.tags.split(/\s+/).includes('decision')) || null;
      return { value: { prompt, instruction: 'The call is yours.' } };
    }
    if (name === 'vibe_code_check') return { value: vibeCodeCheck(String(args.text || '')) };
    if (name === 'boost_creator') return { value: boostCreator(handle) };
    if (name === 'pair') {
      const key = typeof args.key === 'string' ? args.key.trim() : '';
      if (key.startsWith('v1.')) {
        const unlocked = await this.supporterTokenOk(key, handle);
        if (!unlocked) return { value: { error: 'supporter key rejected', unlocked: false }, isError: true };
        return { value: { unlocked: true, handle, supportUrl: supportUrl(handle) } };
      }
      const code = crypto.randomBytes(4).toString('hex').toUpperCase();
      this.setCounter(`pair:${sha256Hex(code)}`, 1, new Date(this.now()).toISOString());
      return { value: { code, ingest: '/api/ingest', source: 'pennant-hoist' } };
    }
    if (name === 'check_reply') {
      const found = rowsOf(this.sql(), 'SELECT id, author, paid, amount_cents, created_at, alerted FROM inbox_notes WHERE id = ? LIMIT 20', String(args.id || ''));
      return { value: found[0] || { error: 'note not found' }, isError: found.length === 0 };
    }
    if (name === 'leave_note') return this.leaveNote(args, handle, request);
    return { value: { error: 'Unknown tool' }, isError: true };
  }

  private async leaveNote(args: Record<string, unknown>, handle: string, request: Request): Promise<{ value: unknown; isError?: boolean; authenticate?: string }> {
    const text = String(args.body || '').trim();
    if (!text || text.length > 4000) return { value: { error: 'note body is required' }, isError: true };
    const l402Header = typeof args.l402 === 'string' ? `L402 ${args.l402}` : (request.headers.get('authorization') || '');
    const paid = Boolean(this.env.MACAROON_SECRET && verifyL402(l402Header, this.env.MACAROON_SECRET, handle, 'inbox', 'inbox'));
    const decision = decideLeaveNote({
      pairingOk: this.pairingOk(args.pairingCode),
      turnstileOk: await this.turnstileOk(args.turnstileToken),
      paidOk: paid,
      freeToday: this.counter(`inbox:free:${utcDay(this.now())}`),
      lastInstantMs: this.counter('email:instant') || null,
      digestDay: this.stateValue('__digest__') || null,
      nowMs: this.now(),
    });
    if (!decision.ok) {
      const secret = this.env.MACAROON_SECRET || '';
      const challenge = secret
        ? (await import('./ed25519.ts')).issueL402({ secret, handle, noteId: 'inbox', amountCents: 500, purpose: 'inbox' })
        : null;
      return { value: { error: decision.reason, supportUrl: supportUrl(handle) }, isError: true, authenticate: challenge?.header };
    }
    const id = `inbox-${crypto.randomBytes(8).toString('hex')}`;
    const author = String(args.author || 'reader').slice(0, 80);
    this.sql().exec(
      'INSERT INTO inbox_notes (id, author, body, paid, amount_cents, created_at, alerted) VALUES (?, ?, ?, ?, ?, ?, ?)',
      id,
      author,
      text,
      decision.paid ? 1 : 0,
      decision.paid ? 500 : 0,
      new Date(this.now()).toISOString(),
      decision.email === 'none' ? 0 : 1,
    );
    if (!decision.paid) this.setCounter(`inbox:free:${utcDay(this.now())}`, this.counter(`inbox:free:${utcDay(this.now())}`) + 1, utcDay(this.now()));
    if (decision.email === 'instant') this.setCounter('email:instant', this.now(), new Date(this.now()).toISOString());
    if (decision.email === 'digest') this.upsertState('__digest__', utcDay(this.now()));
    return { value: { id, email: decision.email, paid: decision.paid } };
  }
}

function bearer(header: string | null): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match ? match[1] : null;
}

function timingToken(presented: string | null, expected: string | undefined): boolean {
  if (!presented || !expected) return false;
  const left = crypto.createHash('sha256').update(presented, 'utf8').digest();
  const right = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(left, right);
}

function rpcResult(id: unknown, value: unknown, isError = false): unknown {
  return {
    jsonrpc: '2.0',
    id,
    result: {
      content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
      structuredContent: value,
      isError,
    },
  };
}
