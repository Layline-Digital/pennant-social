/**
 * Isolated list key and HMAC-SHA256 unsubscribe helpers for Pennant Landing.
 *
 * Keeps Pennant Social and Pennant MCP subscriber, drip, and unsubscribe
 * tokens strictly separated even when sharing a storage backend or secret.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

export const LIST_IDS = Object.freeze({
  SOCIAL: 'pennant-social',
  MCP: 'pennant-mcp',
});

const ALLOWED_LIST_IDS = new Set([LIST_IDS.SOCIAL, LIST_IDS.MCP]);
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const HEX_64_PATTERN = /^[0-9a-f]{64}$/i;

export function normalizeEmail(value) {
  if (typeof value !== 'string' || value.length > 254) return '';
  return value.trim().toLowerCase();
}

export function isValidEmail(email) {
  return EMAIL_PATTERN.test(email) && email.length <= 254 && !email.includes('..');
}

export function assertListId(listId) {
  if (!ALLOWED_LIST_IDS.has(listId)) {
    throw new Error(`Unsupported list id: ${String(listId)}`);
  }
  return listId;
}

function bytesToHex(buffer) {
  return Array.from(new Uint8Array(buffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function hexToBytes(hex) {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export function listSubscriberKey(listId, email) {
  const id = assertListId(listId);
  const normalized = normalizeEmail(email);
  return `list:${id}:subscriber:${normalized}`;
}

export async function listDripKey(listId, email) {
  const id = assertListId(listId);
  const normalized = normalizeEmail(email);
  const data = new TextEncoder().encode(normalized);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return `drip:${id}:${bytesToHex(digest)}`;
}

export function listDripPrefix(listId) {
  const id = assertListId(listId);
  return `drip:${id}:`;
}

export function listUnsubscribeSecret(env) {
  if (!env || typeof env !== 'object') return '';
  return env.UNSUBSCRIBE_SECRET || env.PENNANT_UNSUBSCRIBE_SECRET || '';
}

export async function signListUnsubscribe(listId, email, secret) {
  const id = assertListId(listId);
  const normalized = normalizeEmail(email);
  if (!secret || !normalized) return '';
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const payload = encoder.encode(`${id}:${normalized}`);
  const signature = await crypto.subtle.sign('HMAC', key, payload);
  return bytesToHex(signature);
}

export async function verifyListUnsubscribe(listId, email, sig, secret) {
  if (!secret || typeof sig !== 'string' || !HEX_64_PATTERN.test(sig)) return false;
  const expected = await signListUnsubscribe(listId, email, secret);
  if (!expected) return false;
  return constantTimeEqual(hexToBytes(expected), hexToBytes(sig.toLowerCase()));
}

export async function buildUnsubscribeUrl(origin, listId, email, secret) {
  const id = assertListId(listId);
  const normalized = normalizeEmail(email);
  const base = String(origin || 'https://pennant.laylinedigital.com').replace(/\/+$/, '');
  const params = new URLSearchParams({
    list: id,
    email: normalized,
  });
  if (secret) {
    const sig = await signListUnsubscribe(id, normalized, secret);
    if (sig) params.set('sig', sig);
  }
  return `${base}/api/unsubscribe?${params.toString()}`;
}
