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

import {
  LIST_IDS,
  buildUnsubscribeUrl,
  isValidEmail,
  listDripKey,
  listUnsubscribeSecret,
  normalizeEmail,
} from '../lib/lists.js';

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

const WELCOME_EMAIL_SUBJECT = 'Pennant Social release notes';

function welcomeEmailText(unsubLink) {
  const lines = [
    'You are on the Pennant Social release list.',
    '',
    'Mail from this list is limited to release notes. You will hear when native macOS and Linux builds land, and when new protocol engines deploy.',
    '',
    'Pennant Social is the local command deck for Bluesky, Mastodon, Nostr, and Matrix. Open the web deck from https://pennant.laylinedigital.com/releases/ after you install the desktop app, or run the local daemon at http://127.0.0.1:7420/.',
    '',
    'Pennant MCP is a separate product. MCP onboarding mail is sent only from the MCP waitlist.',
    '',
  ];
  if (unsubLink) {
    lines.push(`Unsubscribe: ${unsubLink}`);
  }
  lines.push('Author: Alan Woodyard');
  lines.push('Layline Digital');
  return lines.join('\n');
}

async function sendWelcomeEmail(env, email, origin) {
  const apiKey = env && env.RESEND_API_KEY;
  if (!apiKey) {
    console.log('[subscribe] RESEND_API_KEY unset; welcome email skipped');
    return false;
  }

  const secret = listUnsubscribeSecret(env);
  const unsubLink = secret ? await buildUnsubscribeUrl(origin, LIST_IDS.SOCIAL, email, secret) : '';
  const payload = {
    from: env.WELCOME_EMAIL_FROM || 'Pennant Social <hello@laylinedigital.com>',
    to: [email],
    subject: WELCOME_EMAIL_SUBJECT,
    text: welcomeEmailText(unsubLink),
  };
  if (unsubLink) {
    payload.headers = {
      'List-Unsubscribe': `<${unsubLink}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    };
  }

  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    if (!response.ok) {
      console.log(`[subscribe] Resend welcome email failed with status ${response.status}`);
      return false;
    }
    return true;
  } catch (sendError) {
    console.log('[subscribe] Resend welcome email failed');
    return false;
  }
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
  if (!isValidEmail(email)) {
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
  const dripRecord = {
    email,
    list: LIST_IDS.SOCIAL,
    subscribedAt: record.subscribedAt,
    day3SentAt: null,
    day8SentAt: null,
    unsubscribed: false,
  };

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
    const dripKey = await listDripKey(LIST_IDS.SOCIAL, email);
    await kv.put(dripKey, JSON.stringify(dripRecord));
  } catch (writeError) {
    return json(503, {
      ok: false,
      error: 'kv_write_failed',
      message: 'Waitlist storage could not save this address.',
    });
  }

  let origin = 'https://pennant.laylinedigital.com';
  try {
    origin = new URL(request.url).origin;
  } catch {
    // Keep canonical landing origin.
  }
  const emailSent = await sendWelcomeEmail(env, email, origin);
  return json(200, { ok: true, email, email_sent: emailSent });
}
