/**
 * Pennant Hoist - Fleet command contract for stax-command.
 *
 * Quad-protocol payload checks, queue status transitions, dry-run plans,
 * and loopback HTTP handlers for draft, schedule, and blast.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import type Database from 'better-sqlite3';
import {
  appendAttributionFooter,
  blueskyAttributionFacets,
  isPennantAccount,
  matrixAttributionHtml,
  type AttributionProtocol,
} from '../attribution/protocol-badge.ts';
import { countGraphemes } from '../text/grapheme.ts';

export { countGraphemes };

export const QUAD_PROTOCOLS = ['bluesky', 'mastodon', 'nostr', 'matrix'] as const;
export type QuadProtocol = (typeof QUAD_PROTOCOLS)[number];
export type FleetAction = 'draft' | 'schedule' | 'blast' | 'ingest';

export const PROTOCOL_LIMITS: Record<QuadProtocol, { limit: number; unit: 'grapheme' | 'char' }> = {
  bluesky: { limit: 300, unit: 'grapheme' },
  mastodon: { limit: 500, unit: 'char' },
  nostr: { limit: 1000, unit: 'char' },
  matrix: { limit: 4000, unit: 'char' },
};

export const PROTOCOL_ENDPOINTS: Record<QuadProtocol, string> = {
  bluesky: 'com.atproto.repo.createRecord',
  mastodon: '/api/v1/statuses',
  nostr: 'nostr:kind1',
  matrix: 'm.room.message',
};

const PROTOCOL_ALIASES: Record<string, QuadProtocol> = {
  bluesky: 'bluesky',
  bsky: 'bluesky',
  atproto: 'bluesky',
  mastodon: 'mastodon',
  activitypub: 'mastodon',
  nostr: 'nostr',
  matrix: 'matrix',
};

export const QUEUE_TRANSITIONS: Record<string, string[]> = {
  draft: ['pending', 'cancelled'],
  pending: ['staging', 'processing', 'dispatched', 'partial', 'failed', 'synced_edge', 'cancelled'],
  staging: ['processing', 'dispatched', 'partial', 'failed', 'pending'],
  processing: ['dispatched', 'published', 'partial', 'failed', 'pending'],
  partial: ['pending', 'dispatched', 'failed'],
  failed: ['pending', 'cancelled'],
  synced_edge: ['dispatched', 'published', 'failed', 'pending'],
  dispatched: [],
  published: [],
  cancelled: [],
};

export interface FleetFieldError {
  code: string;
  message: string;
  protocol?: QuadProtocol;
}

export interface ProtocolCheck {
  protocol: QuadProtocol;
  accepted: boolean;
  length: number;
  limit: number;
  unit: 'grapheme' | 'char';
  endpoint: string;
}

export interface FleetCommandResult {
  ok: boolean;
  action: FleetAction | 'status' | null;
  dryRun: boolean;
  status: string;
  queueId: number | null;
  profileId?: string;
  scheduledFor?: string | null;
  protocols: ProtocolCheck[];
  errors: FleetFieldError[];
  counts?: Record<string, number>;
  port?: number;
  job?: Record<string, unknown> | null;
}

export interface FleetCommandInput {
  profileId?: unknown;
  account?: unknown;
  message?: unknown;
  targets?: unknown;
  url?: unknown;
  scheduledFor?: unknown;
  dryRun?: unknown;
  contentWarning?: unknown;
  tags?: unknown;
  source?: unknown;
  appendAttributionBadge?: unknown;
}

const FLEET_PATHS: Record<string, FleetAction | 'status'> = {
  '/api/fleet/draft': 'draft',
  '/api/fleet/schedule': 'schedule',
  '/api/fleet/blast': 'blast',
  '/api/fleet/status': 'status',
};

const PROFILE_ID_PATTERN = /^[A-Za-z0-9_.:@-]{1,128}$/;
const MAX_BODY_BYTES = 1024 * 1024;

export function isLoopbackAddress(address?: string | null): boolean {
  if (!address) return false;
  const normalized = address.toLowerCase();
  return normalized === '127.0.0.1' || normalized === '::1' || normalized === '::ffff:127.0.0.1';
}

export function transitionQueueStatus(from: string, to: string): { ok: boolean; from: string; to: string; error?: string } {
  const allowed = QUEUE_TRANSITIONS[from];
  if (!allowed) {
    return { ok: false, from, to, error: `Unknown queue status: ${from}` };
  }
  if (!allowed.includes(to)) {
    return { ok: false, from, to, error: `Illegal queue transition ${from} -> ${to}` };
  }
  return { ok: true, from, to };
}

export function composeFleetText(message: string, url?: string, tags?: string[]): string {
  let full = message.trim();
  if (url && !full.includes(url)) full = `${full}\n\n${url}`;
  if (tags && tags.length > 0) {
    const tagStr = tags.map((tag) => (tag.startsWith('#') ? tag : `#${tag}`)).join(' ');
    full = `${full}\n\n${tagStr}`;
  }
  return full;
}

function defaultTargets(action: FleetAction): QuadProtocol[] {
  if (action === 'ingest') return ['mastodon', 'bluesky', 'nostr'];
  return [...QUAD_PROTOCOLS];
}

export function normalizeProtocols(
  targets: unknown,
  fallback: QuadProtocol[],
): { ok: true; protocols: QuadProtocol[] } | { ok: false; error: string } {
  if (targets === undefined || targets === null || targets === '') {
    return { ok: true, protocols: fallback };
  }

  const rawList = Array.isArray(targets)
    ? targets
    : typeof targets === 'string'
      ? targets.split(',')
      : null;

  if (!rawList) {
    return { ok: false, error: 'targets must be a list of protocol names' };
  }

  const protocols: QuadProtocol[] = [];
  for (const entry of rawList) {
    const key = String(entry || '').trim().toLowerCase();
    if (!key) continue;
    const protocol = PROTOCOL_ALIASES[key];
    if (!protocol) {
      return { ok: false, error: `Unknown protocol: ${key}` };
    }
    if (!protocols.includes(protocol)) protocols.push(protocol);
  }

  if (protocols.length === 0) {
    return { ok: false, error: 'At least one protocol target is required' };
  }

  return { ok: true, protocols };
}

function measure(protocol: QuadProtocol, text: string): number {
  return protocol === 'bluesky' ? countGraphemes(text) : text.length;
}

function badgeRequested(value: unknown): boolean {
  return value === true || value === 'true' || value === 1 || value === '1';
}

function resolveFleetAccount(input: FleetCommandInput): string {
  if (typeof input.profileId === 'string' && input.profileId.trim()) return input.profileId.trim();
  if (typeof input.account === 'string' && input.account.trim()) return input.account.trim();
  return '';
}

function attributionEnabled(input: FleetCommandInput, account: string): boolean {
  return badgeRequested(input.appendAttributionBadge) && isPennantAccount(account);
}

function textForProtocol(protocol: QuadProtocol, text: string, includeBadge: boolean): string {
  if (!includeBadge) return text;
  return appendAttributionFooter(text, protocol as AttributionProtocol);
}

function protocolChecks(protocols: QuadProtocol[], text: string, includeBadge: boolean): ProtocolCheck[] {
  return protocols.map((protocol) => {
    const spec = PROTOCOL_LIMITS[protocol];
    const outbound = textForProtocol(protocol, text, includeBadge);
    const length = measure(protocol, outbound);
    return {
      protocol,
      accepted: length <= spec.limit,
      length,
      limit: spec.limit,
      unit: spec.unit,
      endpoint: PROTOCOL_ENDPOINTS[protocol],
    };
  });
}

function rejected(
  action: FleetAction | null,
  dryRun: boolean,
  errors: FleetFieldError[],
  protocols: ProtocolCheck[] = [],
): FleetCommandResult {
  return {
    ok: false,
    action,
    dryRun,
    status: 'rejected',
    queueId: null,
    protocols,
    errors,
  };
}

export function validateQuadPayload(action: FleetAction, input: FleetCommandInput): {
  ok: boolean;
  dryRun: boolean;
  errors: FleetFieldError[];
  protocols: ProtocolCheck[];
  profileId?: string;
  scheduledFor?: string | null;
  job?: {
    profileId: string;
    message: string;
    url: string;
    targets: QuadProtocol[];
    scheduledFor: string;
    status: 'draft' | 'pending';
    broadcastPayload: Record<string, unknown>;
  };
} {
  const dryRun = input.dryRun === true || input.dryRun === 'true' || input.dryRun === 1 || input.dryRun === '1';
  const errors: FleetFieldError[] = [];
  const profileId = resolveFleetAccount(input);
  const includeBadge = attributionEnabled(input, profileId);
  const message = typeof input.message === 'string' ? input.message : '';

  if (!profileId || !PROFILE_ID_PATTERN.test(profileId)) {
    errors.push({ code: 'missing_profile', message: 'profileId is required and must contain only letters, numbers, and . _ : @ -' });
  }
  if (!message.trim()) {
    errors.push({ code: 'missing_message', message: 'message is required' });
  }

  let url = '';
  if (input.url !== undefined && input.url !== null && input.url !== '') {
    if (typeof input.url !== 'string' || !/^https?:\/\//i.test(input.url)) {
      errors.push({ code: 'bad_url', message: 'url must be an http or https address' });
    } else {
      url = input.url;
    }
  }

  const tags = Array.isArray(input.tags) ? input.tags.map((tag) => String(tag)) : [];
  const contentWarning = typeof input.contentWarning === 'string' ? input.contentWarning : '';
  const normalized = normalizeProtocols(input.targets, defaultTargets(action));
  if (!normalized.ok) {
    errors.push({ code: 'unknown_protocol', message: normalized.error });
  }

  let scheduledFor: string | null = null;
  if (action === 'schedule') {
    if (typeof input.scheduledFor !== 'string' || !input.scheduledFor.trim()) {
      errors.push({ code: 'bad_schedule', message: 'schedule requires scheduledFor as an ISO-8601 timestamp' });
    } else {
      const parsed = new Date(input.scheduledFor);
      if (Number.isNaN(parsed.getTime())) {
        errors.push({ code: 'bad_schedule', message: 'scheduledFor is not a valid timestamp' });
      } else if (parsed.getTime() < Date.now() - 2000) {
        errors.push({ code: 'bad_schedule', message: 'scheduledFor must be in the future' });
      } else {
        scheduledFor = parsed.toISOString();
      }
    }
  } else if (typeof input.scheduledFor === 'string' && input.scheduledFor.trim()) {
    const parsed = new Date(input.scheduledFor);
    if (Number.isNaN(parsed.getTime())) {
      errors.push({ code: 'bad_schedule', message: 'scheduledFor is not a valid timestamp' });
    } else if (action === 'blast' && parsed.getTime() > Date.now() + 2000) {
      errors.push({ code: 'bad_schedule', message: 'blast runs immediately; use schedule for a future time' });
    } else {
      scheduledFor = parsed.toISOString();
    }
  }

  const protocols = normalized.ok ? normalized.protocols : [];
  const text = composeFleetText(message, url, tags);
  const checks = protocols.length > 0 && message.trim() ? protocolChecks(protocols, text, includeBadge) : [];
  for (const check of checks) {
    if (!check.accepted) {
      errors.push({
        code: 'over_limit',
        protocol: check.protocol,
        message: `${check.protocol} allows ${check.limit} ${check.unit === 'grapheme' ? 'graphemes' : 'characters'} and received ${check.length}`,
      });
    }
  }

  if (errors.length > 0 || !normalized.ok) {
    return { ok: false, dryRun, errors, protocols: checks, profileId, scheduledFor };
  }

  const due = scheduledFor || new Date().toISOString();
  const status = action === 'draft' ? 'draft' : 'pending';
  const broadcastPayload = {
    targets: protocols.map((protocol) => {
      const outbound = textForProtocol(protocol, text, includeBadge);
      return {
        profileId,
        protocol,
        text: outbound,
        contentWarning: protocol === 'mastodon' ? contentWarning : undefined,
        facets: protocol === 'bluesky' && includeBadge ? blueskyAttributionFacets(outbound) : undefined,
        formattedBody: protocol === 'matrix' && includeBadge ? matrixAttributionHtml(outbound) : undefined,
      };
    }),
    metadata: {
      source: typeof input.source === 'string' ? input.source : 'stax-command',
      action,
      url,
      tags,
      contentWarning,
      account: profileId,
      appendAttributionBadge: includeBadge,
    },
  };

  return {
    ok: true,
    dryRun,
    errors: [],
    protocols: checks,
    profileId,
    scheduledFor: due,
    job: {
      profileId,
      message: message.trim(),
      url,
      targets: protocols,
      scheduledFor: due,
      status,
      broadcastPayload,
    },
  };
}

export function ensureFleetQueueStatuses(db: Database.Database): void {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'broadcast_queue'").get() as { sql?: string } | undefined;
  if (!row?.sql || !row.sql.includes('CHECK(status IN') || row.sql.includes("'draft'")) return;

  const columns = (db.pragma('table_info(broadcast_queue)') as Array<{ name: string }>).map((column) => column.name);
  const colList = columns.join(', ');
  const updatedSql = row.sql
    .replace(/CHECK\(status IN \(([^)]+)\)\)/, (_match, inner: string) => {
      let next = inner;
      for (const status of ['draft', 'processing', 'published', 'cancelled', 'synced_edge']) {
        if (!next.includes(`'${status}'`)) next += `, '${status}'`;
      }
      return `CHECK(status IN (${next}))`;
    })
    .replace('CREATE TABLE broadcast_queue', 'CREATE TABLE broadcast_queue_fleet_tmp');

  db.exec('PRAGMA foreign_keys = OFF;');
  db.exec(updatedSql);
  db.exec(`INSERT INTO broadcast_queue_fleet_tmp (${colList}) SELECT ${colList} FROM broadcast_queue;`);
  db.exec('DROP TABLE broadcast_queue;');
  db.exec('ALTER TABLE broadcast_queue_fleet_tmp RENAME TO broadcast_queue;');
  db.exec('PRAGMA foreign_keys = ON;');
  try {
    db.exec('CREATE INDEX IF NOT EXISTS idx_broadcast_queue_due ON broadcast_queue(status, scheduled_for);');
  } catch {
    // Older launcher tables may not have scheduled_for until the daemon migration runs.
  }
}

export function insertFleetJob(db: Database.Database, job: NonNullable<ReturnType<typeof validateQuadPayload>['job']>): number {
  ensureFleetQueueStatuses(db);
  const columns = new Set((db.pragma('table_info(broadcast_queue)') as Array<{ name: string }>).map((column) => column.name));
  const payloadJson = JSON.stringify(job.broadcastPayload);
  const targetsCsv = job.targets.join(',');

  if (columns.has('account') && columns.has('message') && columns.has('scheduled_at')) {
    const fields = ['account', 'message', 'targets', 'scheduled_at', 'status'];
    const values: Array<string | number> = [job.profileId, job.message, targetsCsv, job.scheduledFor, job.status];
    if (columns.has('url')) {
      fields.push('url');
      values.push(job.url);
    }
    if (columns.has('image_path')) {
      fields.push('image_path');
      values.push('');
    }
    if (columns.has('scheduled_for')) {
      fields.push('scheduled_for');
      values.push(job.scheduledFor);
    }
    if (columns.has('payload_json')) {
      fields.push('payload_json');
      values.push(payloadJson);
    }
    if (columns.has('attempts')) {
      fields.push('attempts');
      values.push(0);
    }
    const info = db.prepare(
      `INSERT INTO broadcast_queue (${fields.join(', ')}) VALUES (${fields.map(() => '?').join(', ')})`,
    ).run(...values);
    return Number(info.lastInsertRowid);
  }

  const info = db.prepare(
    `INSERT INTO broadcast_queue (status, scheduled_for, payload_json, attempts) VALUES (?, ?, ?, 0)`,
  ).run(job.status, job.scheduledFor, payloadJson);
  return Number(info.lastInsertRowid);
}

export function executeFleetCommand(action: FleetAction, input: FleetCommandInput, db: Database.Database | null): FleetCommandResult {
  const validated = validateQuadPayload(action, input);
  if (!validated.ok || !validated.job) {
    return rejected(action, validated.dryRun, validated.errors, validated.protocols);
  }

  if (validated.dryRun) {
    return {
      ok: true,
      action,
      dryRun: true,
      status: 'dry_run',
      queueId: null,
      profileId: validated.profileId,
      scheduledFor: validated.scheduledFor,
      protocols: validated.protocols,
      job: validated.job as unknown as Record<string, unknown>,
      errors: [],
    };
  }

  if (!db) {
    return rejected(action, false, [{ code: 'database_unavailable', message: 'The schedule database is unavailable.' }], validated.protocols);
  }

  try {
    const queueId = insertFleetJob(db, validated.job);
    return {
      ok: true,
      action,
      dryRun: false,
      status: validated.job.status,
      queueId,
      profileId: validated.profileId,
      scheduledFor: validated.scheduledFor,
      protocols: validated.protocols,
      errors: [],
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return rejected(action, false, [{ code: 'queue_write_failed', message }], validated.protocols);
  }
}

export function queueStatusCounts(db: Database.Database): Record<string, number> {
  const rows = db.prepare('SELECT status, COUNT(*) AS n FROM broadcast_queue GROUP BY status').all() as Array<{ status: string; n: number }>;
  const counts: Record<string, number> = {};
  for (const row of rows) counts[row.status] = Number(row.n);
  return counts;
}

function readRequestBody(req: IncomingMessage): Promise<{ ok: true; raw: string } | { ok: false; error: string; status: number }> {
  return new Promise((resolve) => {
    let raw = '';
    let size = 0;
    let failed = false;
    req.on('data', (chunk: Buffer | string) => {
      if (failed) return;
      size += Buffer.byteLength(chunk);
      if (size > MAX_BODY_BYTES) {
        failed = true;
        resolve({ ok: false, status: 413, error: 'Fleet request exceeds the 1 MiB limit.' });
        return;
      }
      raw += chunk;
    });
    req.on('error', (err) => {
      if (!failed) resolve({ ok: false, status: 400, error: err.message });
    });
    req.on('end', () => {
      if (!failed) resolve({ ok: true, raw });
    });
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

export function parseFleetCliArgs(args: string[]): { ok: true; action: FleetAction; input: FleetCommandInput } | { ok: false; error: string } {
  const action = args[0];
  if (action !== 'draft' && action !== 'schedule' && action !== 'blast') {
    return { ok: false, error: 'Fleet command must be draft, schedule, or blast' };
  }

  const input: FleetCommandInput = { source: 'stax-command' };
  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i];
    const take = (flag: string): string | null => {
      const value = args[i + 1];
      if (!value || value.startsWith('--')) return null;
      i += 1;
      return value;
    };

    if (arg === '--dry-run' || arg === '--dryRun') {
      input.dryRun = true;
    } else if (arg === '--json') {
      continue;
    } else if (arg === '--profile' || arg === '--profileId') {
      const value = take(arg);
      if (!value) return { ok: false, error: `${arg} requires a value` };
      input.profileId = value;
    } else if (arg.startsWith('--profile=')) {
      input.profileId = arg.slice('--profile='.length);
    } else if (arg === '--message' || arg === '-m') {
      const value = take(arg);
      if (!value) return { ok: false, error: `${arg} requires a value` };
      input.message = value;
    } else if (arg.startsWith('--message=')) {
      input.message = arg.slice('--message='.length);
    } else if (arg === '--targets' || arg === '-t') {
      const value = take(arg);
      if (!value) return { ok: false, error: `${arg} requires a value` };
      input.targets = value;
    } else if (arg.startsWith('--targets=')) {
      input.targets = arg.slice('--targets='.length);
    } else if (arg === '--url') {
      const value = take(arg);
      if (!value) return { ok: false, error: '--url requires a value' };
      input.url = value;
    } else if (arg === '--at' || arg === '--scheduled-for') {
      const value = take(arg);
      if (!value) return { ok: false, error: `${arg} requires a value` };
      input.scheduledFor = value;
    } else if (arg === '--content-warning') {
      const value = take(arg);
      if (!value) return { ok: false, error: '--content-warning requires a value' };
      input.contentWarning = value;
    } else {
      return { ok: false, error: `Unknown argument: ${arg}` };
    }
  }

  return { ok: true, action, input };
}

export function runFleetCli(args: string[], db: Database.Database | null): FleetCommandResult {
  const parsed = parseFleetCliArgs(args);
  if (!parsed.ok) {
    return rejected(null, false, [{ code: 'cli_error', message: parsed.error }]);
  }
  return executeFleetCommand(parsed.action, parsed.input, db);
}

export function handleFleetHttp(
  req: IncomingMessage,
  res: ServerResponse,
  db: Database.Database | null,
  pathname: string,
  options: { port?: number } = {},
): boolean {
  const action = FLEET_PATHS[pathname];
  if (!action) return false;

  const remoteAddress = req.socket?.remoteAddress;
  if (!isLoopbackAddress(remoteAddress)) {
    sendJson(res, 403, rejected(action === 'status' ? null : action, false, [{
      code: 'not_loopback',
      message: 'Fleet commands are accepted only from 127.0.0.1',
    }]));
    return true;
  }

  if (action === 'status') {
    if (req.method !== 'GET') {
      sendJson(res, 405, rejected(null, false, [{ code: 'method_not_allowed', message: 'Status requires GET' }]));
      return true;
    }
    if (!db) {
      sendJson(res, 503, rejected(null, false, [{ code: 'database_unavailable', message: 'The schedule database is unavailable.' }]));
      return true;
    }
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const id = url.searchParams.get('id');
    let job: Record<string, unknown> | null = null;
    if (id) {
      const found = db.prepare('SELECT * FROM broadcast_queue WHERE id = ?').get(Number(id)) as Record<string, unknown> | undefined;
      job = found || null;
      if (!job) {
        sendJson(res, 404, {
          ok: false,
          action: 'status',
          dryRun: false,
          status: 'not_found',
          queueId: Number(id),
          protocols: [],
          errors: [{ code: 'not_found', message: 'Job not found' }],
        });
        return true;
      }
    }
    sendJson(res, 200, {
      ok: true,
      action: 'status',
      dryRun: false,
      status: 'online',
      queueId: id ? Number(id) : null,
      port: options.port,
      protocols: QUAD_PROTOCOLS.map((protocol) => ({
        protocol,
        accepted: true,
        length: 0,
        limit: PROTOCOL_LIMITS[protocol].limit,
        unit: PROTOCOL_LIMITS[protocol].unit,
        endpoint: PROTOCOL_ENDPOINTS[protocol],
      })),
      counts: queueStatusCounts(db),
      job,
      errors: [],
    });
    return true;
  }

  if (req.method !== 'POST') {
    sendJson(res, 405, rejected(action, false, [{ code: 'method_not_allowed', message: `${action} requires POST` }]));
    return true;
  }

  const contentType = String(req.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'application/json') {
    sendJson(res, 415, rejected(action, false, [{ code: 'bad_content_type', message: 'Fleet requests must use application/json.' }]));
    return true;
  }

  const requestUrl = new URL(req.url || '/', 'http://127.0.0.1');
  const queryDryRun = requestUrl.searchParams.get('dryRun') === '1' || requestUrl.searchParams.get('dry-run') === '1';

  readRequestBody(req).then((body) => {
    if (!body.ok) {
      sendJson(res, body.status, rejected(action, queryDryRun, [{ code: 'bad_body', message: body.error }]));
      return;
    }
    let payload: FleetCommandInput;
    try {
      payload = body.raw ? JSON.parse(body.raw) as FleetCommandInput : {};
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Invalid JSON payload';
      sendJson(res, 400, rejected(action, queryDryRun, [{ code: 'invalid_json', message }]));
      return;
    }
    if (payload.dryRun === undefined && queryDryRun) payload.dryRun = true;
    if (!payload.source) payload.source = 'stax-command';
    const result = executeFleetCommand(action, payload, db);
    sendJson(res, result.ok ? 200 : 400, result);
  }).catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    sendJson(res, 500, rejected(action, queryDryRun, [{ code: 'fleet_error', message }]));
  });

  return true;
}
