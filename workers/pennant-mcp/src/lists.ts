/**
 * Isolated list key and HMAC-SHA256 unsubscribe helpers for Pennant MCP.
 *
 * Keeps Pennant Social and Pennant MCP subscriber, drip, index, and
 * unsubscribe tokens strictly separated even when sharing a KV namespace
 * or signing secret.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import crypto from 'node:crypto';

export const LIST_IDS = Object.freeze({
  SOCIAL: 'pennant-social',
  MCP: 'pennant-mcp',
});

export type ListId = (typeof LIST_IDS)[keyof typeof LIST_IDS];

const ALLOWED_LIST_IDS = new Set<string>([LIST_IDS.SOCIAL, LIST_IDS.MCP]);
const HEX_64_PATTERN = /^[0-9a-f]{64}$/i;

export function assertListId(listId: string): ListId {
  if (!ALLOWED_LIST_IDS.has(listId)) {
    throw new Error(`Unsupported list id: ${String(listId)}`);
  }
  return listId as ListId;
}

export function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}

export function listSubscriberKey(listId: ListId, email: string): string {
  const id = assertListId(listId);
  return `list:${id}:subscriber:${normalizeEmail(email)}`;
}

export function listDripKey(listId: ListId, email: string): string {
  const id = assertListId(listId);
  const digest = crypto.createHash('sha256').update(normalizeEmail(email), 'utf8').digest('hex');
  return `drip:${id}:${digest}`;
}

export function listDripPrefix(listId: ListId): string {
  const id = assertListId(listId);
  return `drip:${id}:`;
}

export function listDripIndexKey(listId: ListId): string {
  const id = assertListId(listId);
  return `drips:index:${id}`;
}

export function signListUnsubscribe(listId: ListId, email: string, secret: string): string {
  const id = assertListId(listId);
  const normalized = normalizeEmail(email);
  return crypto.createHmac('sha256', secret).update(`${id}:${normalized}`, 'utf8').digest('hex');
}

export function verifyListUnsubscribe(listId: ListId, email: string, sig: string, secret: string): boolean {
  if (!secret || !sig || !HEX_64_PATTERN.test(sig)) return false;
  const expected = signListUnsubscribe(listId, email, secret);
  return crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(sig.toLowerCase(), 'hex'));
}

export function buildUnsubscribeUrl(origin: string, listId: ListId, email: string, secret: string): string {
  const id = assertListId(listId);
  const normalized = normalizeEmail(email);
  const base = origin.replace(/\/+$/, '');
  const params = new URLSearchParams({
    list: id,
    email: normalized,
  });
  if (secret) {
    params.set('sig', signListUnsubscribe(id, normalized, secret));
  }
  return `${base}/api/unsubscribe?${params.toString()}`;
}
