/**
 * Pennant Social seat checkout.
 *
 * GET /buy?tier=pennant-studio[&interval=month|year] and
 * GET /buy?tier=pennant-agency[&interval=month|year] start Stripe Checkout.
 * When Pages Stripe secrets are unset, this route proxies
 * POST https://pennant.laylinedigital.com/mcp/checkout (falling back to
 * https://bosun-licensing-worker.aewoodyard.workers.dev/mcp/checkout only if
 * the custom-host subrequest fails) and redirects to the hosted payment page.
 * Direct Pages Stripe creation stays available when STRIPE_SECRET_KEY and the
 * matching price env var are present. This route does not serve Pennant MCP SKUs.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

const STUDIO_TIER = 'pennant-studio';
const AGENCY_TIER = 'pennant-agency';
const DEFAULT_INTERVAL = 'year';
const SUCCESS_URL = 'https://pennant.laylinedigital.com/releases/?session_id={CHECKOUT_SESSION_ID}';
const CANCEL_URL = 'https://pennant.laylinedigital.com/';
const MCP_CHECKOUT_URL = 'https://pennant.laylinedigital.com/mcp/checkout';
const MCP_CHECKOUT_FALLBACK_URL = 'https://bosun-licensing-worker.aewoodyard.workers.dev/mcp/checkout';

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

function html(status, message) {
  const safe = String(message || 'Checkout could not start.')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
  return new Response(
    `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8" /><title>Pennant Social checkout</title></head><body><p>${safe}</p><p><a href="/">Return to Pennant Social</a></p><p>Author: Alan Woodyard. Layline Digital.</p></body></html>`,
    {
      status,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    },
  );
}

function wantsJson(request) {
  const accept = String(request.headers.get('accept') || '').toLowerCase();
  return accept.includes('application/json') && !accept.includes('text/html');
}

function fail(request, status, error, message, details) {
  if (wantsJson(request)) {
    const body = details ? { error, message, details } : { error, message };
    return json(status, body);
  }
  return html(status, message);
}

function canonicalTier(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (raw === STUDIO_TIER || raw === 'studio') return STUDIO_TIER;
  if (raw === AGENCY_TIER || raw === 'agency') return AGENCY_TIER;
  return '';
}

function canonicalInterval(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw || raw === 'year' || raw === 'annual') return 'year';
  if (raw === 'month' || raw === 'monthly') return 'month';
  return '';
}

function firstNonEmpty(env, keys) {
  for (const key of keys) {
    const val = String(env[key] || '').trim();
    if (val) return val;
  }
  return '';
}

function priceForTier(env, tier, interval = DEFAULT_INTERVAL) {
  if (interval === 'month') {
    if (tier === STUDIO_TIER) {
      return firstNonEmpty(env, ['STRIPE_PRICE_PENNANT_STUDIO_MONTHLY', 'STRIPE_PRICE_PENNANT_STUDIO_MONTH']);
    }
    if (tier === AGENCY_TIER) {
      return firstNonEmpty(env, ['STRIPE_PRICE_PENNANT_AGENCY_MONTHLY', 'STRIPE_PRICE_PENNANT_AGENCY_MONTH']);
    }
    return '';
  }
  if (tier === STUDIO_TIER) {
    return firstNonEmpty(env, [
      'STRIPE_PRICE_PENNANT_STUDIO_ANNUAL',
      'STRIPE_PRICE_PENNANT_STUDIO_YEAR',
      'STRIPE_PRICE_PENNANT_STUDIO',
    ]);
  }
  if (tier === AGENCY_TIER) {
    return firstNonEmpty(env, [
      'STRIPE_PRICE_PENNANT_AGENCY_ANNUAL',
      'STRIPE_PRICE_PENNANT_AGENCY_YEAR',
      'STRIPE_PRICE_PENNANT_AGENCY',
    ]);
  }
  return '';
}

function sanitizePreview(text) {
  return String(text || '')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk|rk|whsec)_(?:live|test)_[A-Za-z0-9]+/g, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

function logUpstreamError(fields) {
  console.error(JSON.stringify(fields));
}

async function parseCheckoutResponse(response, target) {
  const rawText = await response.text().catch(() => '');
  let payload = null;
  let isJson = false;
  if (rawText) {
    try {
      payload = JSON.parse(rawText);
      isJson = payload !== null && typeof payload === 'object';
    } catch {
      isJson = false;
    }
  }
  const url = payload && typeof payload.url === 'string' ? payload.url : '';
  if (response.ok && url.startsWith('https://')) {
    return { ok: true, url, status: response.status, reason: '' };
  }
  const reason = !isJson
    ? 'non_json_body'
    : !response.ok
      ? (typeof payload.error === 'string' && payload.error ? payload.error : 'upstream_http_error')
      : 'missing_checkout_url';
  logUpstreamError({
    event: 'pennant_buy_upstream_error',
    target,
    status: response.status,
    contentType: String(response.headers.get('content-type') || ''),
    reason,
    bodyPreview: sanitizePreview(rawText),
  });
  return { ok: false, url: '', status: response.status, reason };
}

function integrationIdentifier(tier) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz';
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let suffix = '';
  for (const value of bytes) suffix += alphabet[value % 26];
  const stem = tier === AGENCY_TIER ? 'pennantagency' : 'pennantstudio';
  return `${stem}_${suffix}`;
}

function fetchFrom(env) {
  return typeof env.fetchImpl === 'function' ? env.fetchImpl : fetch;
}

async function createCheckoutSession(env, tier, priceId, interval = DEFAULT_INTERVAL) {
  const secret = String(env.STRIPE_SECRET_KEY || '').trim();
  const params = new URLSearchParams();
  params.set('mode', 'subscription');
  params.set('success_url', SUCCESS_URL);
  params.set('cancel_url', CANCEL_URL);
  params.set('line_items[0][price]', priceId);
  params.set('line_items[0][quantity]', '1');
  params.set('integration_identifier', integrationIdentifier(tier));
  params.set('metadata[tier]', tier);
  params.set('metadata[interval]', interval);
  params.set('metadata[product]', 'pennant-social');
  params.set('subscription_data[metadata][tier]', tier);
  params.set('subscription_data[metadata][interval]', interval);
  params.set('subscription_data[metadata][product]', 'pennant-social');

  const response = await fetchFrom(env)('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${secret}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: params.toString(),
  });
  return parseCheckoutResponse(response, 'https://api.stripe.com/v1/checkout/sessions');
}

async function postMcpCheckout(env, targetUrl, tier, interval) {
  try {
    const response = await fetchFrom(env)(targetUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        sku: tier,
        interval,
        success_url: SUCCESS_URL,
        cancel_url: CANCEL_URL,
      }),
    });
    return await parseCheckoutResponse(response, targetUrl);
  } catch (err) {
    logUpstreamError({
      event: 'pennant_buy_fetch_error',
      target: targetUrl,
      reason: 'fetch_failed',
      message: sanitizePreview(err && err.message ? err.message : String(err || 'unknown error')),
    });
    return { ok: false, url: '', status: 0, reason: 'fetch_failed' };
  }
}

async function proxyMcpCheckout(env, tier, interval = DEFAULT_INTERVAL) {
  const primary = await postMcpCheckout(env, MCP_CHECKOUT_URL, tier, interval);
  if (primary.ok) return primary;
  return postMcpCheckout(env, MCP_CHECKOUT_FALLBACK_URL, tier, interval);
}

export async function onRequest(context) {
  const request = context.request;
  const method = request.method;
  if (method !== 'GET' && method !== 'HEAD') {
    return json(405, { error: 'method not allowed' });
  }
  if (method === 'HEAD') {
    return new Response(null, {
      status: 200,
      headers: {
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }

  const url = new URL(request.url);
  const tier = canonicalTier(url.searchParams.get('tier') || STUDIO_TIER);
  if (!tier) {
    return fail(request, 400, 'unknown_tier', 'Studio and Agency are the Pennant Social seats.');
  }
  const interval = canonicalInterval(url.searchParams.get('interval'));
  if (!interval) {
    return fail(request, 400, 'unknown_interval', 'Billing interval must be month or year.');
  }

  const env = context.env || {};
  const secret = String(env.STRIPE_SECRET_KEY || '').trim();
  const priceId = priceForTier(env, tier, interval);
  const usePagesStripe = Boolean(secret && priceId);

  try {
    const session = usePagesStripe
      ? await createCheckoutSession(env, tier, priceId, interval)
      : await proxyMcpCheckout(env, tier, interval);
    if (!session.ok) {
      return fail(request, 502, 'checkout_unavailable', 'Stripe Checkout could not start.', {
        upstream_status: session.status,
        reason: session.reason,
      });
    }
    return Response.redirect(session.url, 303);
  } catch (err) {
    logUpstreamError({
      event: 'pennant_buy_unhandled_error',
      reason: 'unhandled_exception',
      message: sanitizePreview(err && err.message ? err.message : String(err || 'unknown error')),
    });
    return fail(request, 502, 'checkout_unavailable', 'Stripe Checkout could not start.', {
      upstream_status: 0,
      reason: 'unhandled_exception',
    });
  }
}
