/**
 * Churn reaper for Pennant hosted MCP nodes.
 *
 * After the 7 day grace window, sync stops, the custom hostname is deleted,
 * a 30 day SQLite backup is stored, and the Durable Object storage is cleared.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import crypto from 'node:crypto';
import { GRACE_MS } from './guardrails.ts';

export interface BackupRow {
  id: string;
  title: string;
  body: string;
  updatedAt: string;
}

export interface BillingRecord {
  handle: string;
  status: string;
  canceledAt: number;
  hostnameId: string;
  zoneId?: string;
}

export interface ReapDeps {
  nowMs: number;
  billing: BillingRecord | null;
  token: string;
  zoneId: string;
  fetchImpl: typeof fetch;
  putBackup: (key: string, bytes: Uint8Array) => Promise<void>;
  exportRows: (sinceIso: string) => Promise<BackupRow[]>;
  disableSync: () => Promise<void>;
  deleteAll: () => Promise<void>;
}

const PAGE = 4096;
const USABLE = PAGE;

function varint(value: number): Buffer {
  let n = value;
  const parts: number[] = [];
  parts.push(n & 0x7f);
  n = Math.floor(n / 128);
  while (n > 0) {
    parts.push((n & 0x7f) | 0x80);
    n = Math.floor(n / 128);
  }
  parts.reverse();
  return Buffer.from(parts);
}

function textSerial(text: string): { serial: number; bytes: Buffer } {
  const bytes = Buffer.from(text, 'utf8');
  return { serial: bytes.length * 2 + 13, bytes };
}

function intSerial(n: number): { serial: number; bytes: Buffer } {
  if (n === 0) return { serial: 8, bytes: Buffer.alloc(0) };
  if (n === 1) return { serial: 9, bytes: Buffer.alloc(0) };
  if (n >= 0 && n <= 127) return { serial: 1, bytes: Buffer.from([n]) };
  if (n >= 0 && n <= 32767) {
    const bytes = Buffer.alloc(2);
    bytes.writeUInt16BE(n);
    return { serial: 2, bytes };
  }
  const bytes = Buffer.alloc(4);
  bytes.writeInt32BE(n);
  return { serial: 4, bytes };
}

function record(fields: (string | number)[]): Buffer {
  const encoded = fields.map((field) => (typeof field === 'number' ? intSerial(field) : textSerial(field)));
  const serials = Buffer.concat(encoded.map((item) => varint(item.serial)));
  let headerLen = serials.length + 1;
  let headerSize = varint(headerLen);
  while (headerSize.length + serials.length !== headerLen) {
    headerLen = headerSize.length + serials.length;
    headerSize = varint(headerLen);
  }
  return Buffer.concat([headerSize, serials, Buffer.concat(encoded.map((item) => item.bytes))]);
}

function localSize(payloadLen: number): number {
  const maxLocal = USABLE - 35;
  const minLocal = Math.floor(((USABLE - 12) * 32) / 255) - 23;
  if (payloadLen <= maxLocal) return payloadLen;
  const surplus = minLocal + ((payloadLen - minLocal) % (USABLE - 4));
  return surplus <= maxLocal ? surplus : minLocal;
}

function writeLeaf(cells: Buffer[], pageNo: number): Buffer {
  const page = Buffer.alloc(PAGE);
  const headerAt = pageNo === 1 ? 100 : 0;
  const pointerStart = headerAt + 8;
  let cursor = PAGE;
  const offsets: number[] = [];
  for (let i = cells.length - 1; i >= 0; i -= 1) {
    cursor -= cells[i].length;
    if (cursor < pointerStart + cells.length * 2) throw new Error('sqlite leaf page overflow');
    cells[i].copy(page, cursor);
    offsets[i] = cursor;
  }
  page[headerAt] = 0x0d;
  page.writeUInt16BE(cells.length, headerAt + 3);
  page.writeUInt16BE(cursor === PAGE && cells.length === 0 ? PAGE : cursor, headerAt + 5);
  for (let i = 0; i < offsets.length; i += 1) {
    page.writeUInt16BE(offsets[i], pointerStart + i * 2);
  }
  return page;
}

function writeInterior(cells: Buffer[], rightChild: number): Buffer {
  const page = Buffer.alloc(PAGE);
  let cursor = PAGE;
  const offsets: number[] = [];
  for (let i = cells.length - 1; i >= 0; i -= 1) {
    cursor -= cells[i].length;
    cells[i].copy(page, cursor);
    offsets[i] = cursor;
  }
  page[0] = 0x05;
  page.writeUInt16BE(cells.length, 3);
  page.writeUInt16BE(cursor, 5);
  page.writeUInt32BE(rightChild, 8);
  for (let i = 0; i < offsets.length; i += 1) page.writeUInt16BE(offsets[i], 12 + i * 2);
  return page;
}

function stampSchema(page: Buffer, pageCount: number): Buffer {
  page.write('SQLite format 3\0', 0, 'utf8');
  page.writeUInt16BE(PAGE, 16);
  page[18] = 1;
  page[19] = 1;
  page[21] = 64;
  page[22] = 32;
  page[23] = 32;
  page.writeUInt32BE(1, 24);
  page.writeUInt32BE(pageCount, 28);
  page.writeUInt32BE(1, 40);
  page.writeUInt32BE(4, 44);
  page.writeUInt32BE(1, 56);
  page.writeUInt32BE(3049001, 96);
  return page;
}

interface PreparedRow {
  rowid: number;
  payload: Buffer;
  local: number;
}

export function buildSqliteBackup(rows: BackupRow[]): Uint8Array {
  const prepared: PreparedRow[] = rows.map((row, index) => {
    const payload = record([row.id, row.title, row.body, row.updatedAt]);
    return { rowid: index + 1, payload, local: localSize(payload.length) };
  });
  const groups: PreparedRow[][] = [];
  let current: PreparedRow[] = [];
  let used = 8;
  for (const row of prepared) {
    const cellLen = varint(row.payload.length).length + varint(row.rowid).length + row.local + (row.local < row.payload.length ? 4 : 0);
    const next = used + cellLen + 2;
    if (current.length > 0 && next > PAGE) {
      groups.push(current);
      current = [row];
      used = 8 + cellLen + 2;
    } else {
      current.push(row);
      used = next;
    }
  }
  if (current.length > 0 || groups.length === 0) groups.push(current);

  const leafCount = groups.length;
  const interior = leafCount > 1;
  let nextPage = interior ? 3 : 2;
  const leafPageNumbers = groups.map(() => nextPage++);
  const overflowStart = nextPage;
  const leafCells: Buffer[][] = [];
  const overflowPages: Buffer[] = [];
  let overflowPage = overflowStart;
  for (const group of groups) {
    const cells: Buffer[] = [];
    for (const row of group) {
      const local = row.payload.subarray(0, row.local);
      const parts = [varint(row.payload.length), varint(row.rowid), local];
      if (row.local < row.payload.length) {
        const pointer = Buffer.alloc(4);
        pointer.writeUInt32BE(overflowPage);
        parts.push(pointer);
        let offset = row.local;
        while (offset < row.payload.length) {
          const capacity = USABLE - 4;
          const chunk = row.payload.subarray(offset, offset + capacity);
          offset += chunk.length;
          const page = Buffer.alloc(PAGE);
          const follow = offset < row.payload.length ? overflowPage + 1 : 0;
          page.writeUInt32BE(follow, 0);
          chunk.copy(page, 4);
          overflowPages.push(page);
          overflowPage += 1;
        }
      }
      cells.push(Buffer.concat(parts));
    }
    leafCells.push(cells);
  }

  const pages: Buffer[] = [];
  const sql = 'CREATE TABLE notes(id TEXT, title TEXT, body TEXT, updated_at TEXT)';
  const schemaCell = Buffer.concat([
    varint(record(['table', 'notes', 'notes', 2, sql]).length),
    varint(1),
    record(['table', 'notes', 'notes', 2, sql]),
  ]);
  const pageCount = 1 + (interior ? 1 : 0) + leafCount + overflowPages.length;
  pages.push(stampSchema(writeLeaf([schemaCell], 1), pageCount));
  if (interior) {
    const cells: Buffer[] = [];
    for (let i = 0; i < groups.length - 1; i += 1) {
      const child = leafPageNumbers[i];
      const maxRow = groups[i][groups[i].length - 1]?.rowid ?? 0;
      const key = varint(maxRow);
      const cell = Buffer.alloc(4 + key.length);
      cell.writeUInt32BE(child, 0);
      key.copy(cell, 4);
      cells.push(cell);
    }
    pages.push(writeInterior(cells, leafPageNumbers[leafPageNumbers.length - 1]));
  }
  leafCells.forEach((cells, index) => {
    pages.push(writeLeaf(cells, leafPageNumbers[index]));
  });
  pages.push(...overflowPages);
  return new Uint8Array(Buffer.concat(pages));
}

export function verifyStripeSignature(payload: string, header: string | null, secret: string, nowMs: number): boolean {
  if (!header || !secret) return false;
  const parts = new Map<string, string>();
  for (const piece of header.split(',')) {
    const idx = piece.indexOf('=');
    if (idx > 0) parts.set(piece.slice(0, idx).trim(), piece.slice(idx + 1).trim());
  }
  const stamp = parts.get('t');
  const v1 = parts.get('v1');
  if (!stamp || !v1 || !/^[0-9a-f]+$/i.test(v1)) return false;
  const seconds = Number(stamp);
  if (!Number.isFinite(seconds) || Math.abs(nowMs / 1000 - seconds) > 300) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${stamp}.${payload}`).digest('hex');
  const left = Buffer.from(expected, 'hex');
  const right = Buffer.from(v1, 'hex');
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

export function billingFromStripe(event: { type?: string; data?: { object?: { status?: string; canceled_at?: number; metadata?: Record<string, string> } } }, nowMs: number): BillingRecord | null {
  const type = event.type || '';
  const object = event.data?.object;
  const status = (object?.status || '').toLowerCase();
  const cancel = type === 'customer.subscription.deleted' || (type === 'customer.subscription.updated' && (status === 'unpaid' || status === 'canceled' || status === 'cancelled'));
  if (!cancel) return null;
  const handle = object?.metadata?.handle || '';
  const hostnameId = object?.metadata?.hostname_id || '';
  if (!/^[a-z0-9-]{1,63}$/.test(handle) || !hostnameId) return null;
  let canceledAt = object?.canceled_at ? Number(object.canceled_at) : Math.floor(nowMs / 1000);
  if (canceledAt < 10_000_000_000) canceledAt *= 1000;
  return { handle, status: status || 'canceled', canceledAt, hostnameId };
}

export function graceOpen(canceledAtMs: number, nowMs: number): boolean {
  return nowMs < canceledAtMs + GRACE_MS;
}

export async function deleteCustomHostname(input: { fetchImpl: typeof fetch; token: string; zoneId: string; hostnameId: string }): Promise<void> {
  const url = `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(input.zoneId)}/custom_hostnames/${encodeURIComponent(input.hostnameId)}`;
  const response = await input.fetchImpl(url, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${input.token}` },
  });
  if (!response.ok) {
    throw new Error(`cloudflare custom hostname delete failed: ${response.status}`);
  }
}

export async function executeReap(deps: ReapDeps): Promise<{ reaped: boolean; reason: string; backupKey?: string }> {
  if (!deps.billing) return { reaped: false, reason: 'no billing event' };
  if (graceOpen(deps.billing.canceledAt, deps.nowMs)) {
    return { reaped: false, reason: 'grace window' };
  }
  await deps.disableSync();
  await deleteCustomHostname({
    fetchImpl: deps.fetchImpl,
    token: deps.token,
    zoneId: deps.billing.zoneId || deps.zoneId,
    hostnameId: deps.billing.hostnameId,
  });
  const since = new Date(deps.nowMs - 30 * 24 * 60 * 60 * 1000).toISOString();
  const rows = await deps.exportRows(since);
  const bytes = buildSqliteBackup(rows);
  const day = new Date(deps.nowMs).toISOString().slice(0, 10);
  const backupKey = `backups/${deps.billing.handle}/${day}.sqlite`;
  await deps.putBackup(backupKey, bytes);
  await deps.deleteAll();
  return { reaped: true, reason: 'reaped', backupKey };
}
