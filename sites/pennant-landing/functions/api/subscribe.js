/**
 * Landing waitlist intake for Pennant Social.
 *
 * Checks the mailbox, drops honeypot posts, limits repeat posts from one
 * address, and stores one normalized record in PENNANT_WAITLIST_KV.
 * A repeat signup for the same mailbox returns alreadySubscribed.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const RATE_WINDOW_MS = 60 * 1000;
const RATE_LIMIT = 5;
const HONEYPOT_FIELDS = ['company', 'website', 'honeypot', 'hp'];
const hitsByClient = new Map();

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

function clientAddress(request) {
  const direct = request.headers.get('CF-Connecting-IP');
  if (direct && direct.trim()) return direct.trim();
  const forwarded = request.headers.get('X-Forwarded-For');
  if (forwarded) {
    const first = forwarded.split(',')[0].trim();
    if (first) return first;
  }
  return 'local';
}

function fieldFilled(value) {
  if (value == null) return false;
  if (typeof value === 'string') return value.trim() !== '';
  return true;
}

function honeypotTripped(body) {
  for (const name of HONEYPOT_FIELDS) {
    if (fieldFilled(body[name])) return true;
  }
  return false;
}

function rateLimited(client, now) {
  const prior = hitsByClient.get(client) || [];
  const fresh = prior.filter((stamp) => now - stamp < RATE_WINDOW_MS);
  if (fresh.length >= RATE_LIMIT) {
    hitsByClient.set(client, fresh);
    return true;
  }
  fresh.push(now);
  hitsByClient.set(client, fresh);
  return false;
}

function normalizeEmail(value) {
  if (typeof value !== 'string' || value.length > 254) return '';
  return value.trim().toLowerCase();
}

export async function onRequestPost(context) {
  const request = context && context.request;
  if (!request) {
    return json(400, { ok: false, error: 'invalid_request' });
  }

  let body;
  try {
    body = await request.json();
  } catch (parseError) {
    return json(400, { ok: false, error: 'invalid_json' });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return json(400, { ok: false, error: 'invalid_json' });
  }

  const now = Date.now();
  if (rateLimited(clientAddress(request), now)) {
    return json(429, { ok: false, error: 'rate_limited' });
  }

  if (honeypotTripped(body)) {
    return json(400, { ok: false, error: 'honeypot' });
  }

  const email = normalizeEmail(body.email);
  if (!EMAIL_PATTERN.test(email) || email.length > 254 || email.includes('..')) {
    return json(400, { ok: false, error: 'invalid_email' });
  }

  const env = context.env || {};
  const kv = env.PENNANT_WAITLIST_KV;
  if (!kv || typeof kv.put !== 'function') {
    return json(503, {
      ok: false,
      error: 'kv_unbound',
      message: 'Waitlist storage is not bound.',
    });
  }

  const record = {
    email,
    subscribedAt: new Date(now).toISOString(),
    source: 'pennant-landing',
  };
  const storageKey = `subscriber:${email}`;

  if (typeof kv.get === 'function') {
    let existing;
    try {
      existing = await kv.get(storageKey);
    } catch (readError) {
      return json(503, {
        ok: false,
        error: 'kv_read_failed',
        message: 'Waitlist storage could not read this address.',
      });
    }
    if (existing) {
      return json(200, { ok: true, email, alreadySubscribed: true });
    }
  }

  try {
    await kv.put(storageKey, JSON.stringify(record));
  } catch (writeError) {
    return json(503, {
      ok: false,
      error: 'kv_write_failed',
      message: 'Waitlist storage could not save this address.',
    });
  }

  return json(200, { ok: true, email });
}
