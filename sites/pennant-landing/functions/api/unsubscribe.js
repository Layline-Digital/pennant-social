/**
 * One-click HMAC-SHA256 unsubscribe handler for Pennant Social release notes.
 *
 * Accepts GET links from email footers and RFC 8058 POST requests from mail
 * clients. Signatures are scoped to the pennant-social list id so tokens from
 * Pennant MCP cannot modify Pennant Social records.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import {
  LIST_IDS,
  isValidEmail,
  listDripKey,
  listUnsubscribeSecret,
  normalizeEmail,
  verifyListUnsubscribe,
} from '../lib/lists.js';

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

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function confirmationHtml(email) {
  const safeEmail = escapeHtml(email);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Unsubscribed from Pennant Social</title>
</head>
<body>
  <main>
    <h1>You are unsubscribed</h1>
    <p>${safeEmail} will not receive further release note emails from Pennant Social.</p>
    <p>Layline Digital</p>
  </main>
</body>
</html>`;
}

async function readParams(request) {
  const url = new URL(request.url);
  let email = normalizeEmail(url.searchParams.get('email') || '');
  let sig = (url.searchParams.get('sig') || '').trim();
  let list = (url.searchParams.get('list') || LIST_IDS.SOCIAL).trim();

  if (request.method === 'POST' && (!email || !sig)) {
    const contentType = (request.headers.get('content-type') || '').toLowerCase();
    try {
      if (contentType.includes('application/json')) {
        const body = await request.json();
        if (body && typeof body === 'object' && !Array.isArray(body)) {
          if (!email) email = normalizeEmail(body.email);
          if (!sig && typeof body.sig === 'string') sig = body.sig.trim();
          if (typeof body.list === 'string' && body.list.trim()) list = body.list.trim();
        }
      } else if (contentType.includes('application/x-www-form-urlencoded')) {
        const form = new URLSearchParams(await request.text());
        if (!email) email = normalizeEmail(form.get('email') || '');
        if (!sig) sig = (form.get('sig') || '').trim();
        const formList = (form.get('list') || '').trim();
        if (formList) list = formList;
      }
    } catch {
      // Fall through to validation with whatever query parameters were provided.
    }
  }

  return { email, sig, list };
}

async function handleUnsubscribe(context) {
  const request = context && context.request;
  if (!request) {
    return json(400, { ok: false, error: 'invalid_request' });
  }

  const { email, sig, list } = await readParams(request);
  if (list !== LIST_IDS.SOCIAL) {
    return json(400, { ok: false, error: 'invalid_list' });
  }
  if (!isValidEmail(email)) {
    return json(400, { ok: false, error: 'invalid_email' });
  }

  const env = context.env || {};
  const secret = listUnsubscribeSecret(env);
  if (!(await verifyListUnsubscribe(LIST_IDS.SOCIAL, email, sig, secret))) {
    return json(400, { ok: false, error: 'invalid_signature' });
  }

  const kv = env.PENNANT_WAITLIST_KV;
  if (!kv || typeof kv.put !== 'function') {
    return json(503, {
      ok: false,
      error: 'kv_unbound',
      message: 'Waitlist storage is not bound.',
    });
  }

  const key = await listDripKey(LIST_IDS.SOCIAL, email);
  const nowIso = new Date(Date.now()).toISOString();
  let existing = null;
  if (typeof kv.get === 'function') {
    try {
      const raw = await kv.get(key);
      if (raw) existing = JSON.parse(raw);
    } catch {
      existing = null;
    }
  }

  const record = {
    email,
    list: LIST_IDS.SOCIAL,
    subscribedAt: existing && typeof existing.subscribedAt === 'string' ? existing.subscribedAt : nowIso,
    day3SentAt: existing && typeof existing.day3SentAt === 'string' ? existing.day3SentAt : null,
    day8SentAt: existing && typeof existing.day8SentAt === 'string' ? existing.day8SentAt : null,
    unsubscribed: true,
    unsubscribedAt: nowIso,
  };

  try {
    await kv.put(key, JSON.stringify(record));
  } catch {
    return json(503, {
      ok: false,
      error: 'kv_write_failed',
      message: 'Waitlist storage could not save this change.',
    });
  }

  const accept = (request.headers.get('accept') || '').toLowerCase();
  if (request.method === 'POST' || accept.includes('application/json')) {
    return json(200, { ok: true, email, list: LIST_IDS.SOCIAL, unsubscribed: true });
  }

  return new Response(confirmationHtml(email), {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

export async function onRequestGet(context) {
  return handleUnsubscribe(context);
}

export async function onRequestPost(context) {
  return handleUnsubscribe(context);
}
