/**
 * Pennant Social annual seat checkout.
 *
 * GET /buy?tier=pennant-studio and GET /buy?tier=pennant-agency start
 * Stripe Checkout. When Pages Stripe secrets are unset, this route
 * proxies POST https://pennant.laylinedigital.com/mcp/checkout and
 * redirects to the hosted payment page. Direct Pages Stripe creation
 * stays available when STRIPE_SECRET_KEY and the matching price env
 * var are present. This route does not serve Pennant MCP SKUs.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

const STUDIO_TIER = 'pennant-studio';
const AGENCY_TIER = 'pennant-agency';
const SUCCESS_URL = 'https://pennant.laylinedigital.com/releases/?session_id={CHECKOUT_SESSION_ID}';
const CANCEL_URL = 'https://pennant.laylinedigital.com/';
const MCP_CHECKOUT_URL = 'https://pennant.laylinedigital.com/mcp/checkout';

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

function fail(request, status, error, message) {
  if (wantsJson(request)) return json(status, { error, message });
  return html(status, message);
}

function canonicalTier(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (raw === STUDIO_TIER || raw === 'studio') return STUDIO_TIER;
  if (raw === AGENCY_TIER || raw === 'agency') return AGENCY_TIER;
  return '';
}

function priceForTier(env, tier) {
  if (tier === STUDIO_TIER) return String(env.STRIPE_PRICE_PENNANT_STUDIO || '').trim();
  if (tier === AGENCY_TIER) return String(env.STRIPE_PRICE_PENNANT_AGENCY || '').trim();
  return '';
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

async function createCheckoutSession(env, tier, priceId) {
  const secret = String(env.STRIPE_SECRET_KEY || '').trim();
  const params = new URLSearchParams();
  params.set('mode', 'subscription');
  params.set('success_url', SUCCESS_URL);
  params.set('cancel_url', CANCEL_URL);
  params.set('line_items[0][price]', priceId);
  params.set('line_items[0][quantity]', '1');
  params.set('integration_identifier', integrationIdentifier(tier));
  params.set('metadata[tier]', tier);
  params.set('metadata[product]', 'pennant-social');
  params.set('subscription_data[metadata][tier]', tier);
  params.set('subscription_data[metadata][product]', 'pennant-social');

  const response = await fetchFrom(env)('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${secret}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: params.toString(),
  });
  const payload = await response.json().catch(() => null);
  const url = payload && typeof payload.url === 'string' ? payload.url : '';
  if (!response.ok || !url.startsWith('https://')) {
    return { ok: false, url: '' };
  }
  return { ok: true, url };
}

async function proxyMcpCheckout(env, tier) {
  const response = await fetchFrom(env)(MCP_CHECKOUT_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      sku: tier,
      success_url: SUCCESS_URL,
      cancel_url: CANCEL_URL,
    }),
  });
  const payload = await response.json().catch(() => null);
  const url = payload && typeof payload.url === 'string' ? payload.url : '';
  if (!response.ok || !url.startsWith('https://')) {
    return { ok: false, url: '' };
  }
  return { ok: true, url };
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
    return fail(request, 400, 'unknown_tier', 'Studio and Agency are the Pennant Social annual seats.');
  }

  const env = context.env || {};
  const secret = String(env.STRIPE_SECRET_KEY || '').trim();
  const priceId = priceForTier(env, tier);
  const usePagesStripe = Boolean(secret && priceId);

  try {
    const session = usePagesStripe
      ? await createCheckoutSession(env, tier, priceId)
      : await proxyMcpCheckout(env, tier);
    if (!session.ok) {
      return fail(request, 502, 'checkout_unavailable', 'Stripe Checkout could not start.');
    }
    return Response.redirect(session.url, 303);
  } catch {
    return fail(request, 502, 'checkout_unavailable', 'Stripe Checkout could not start.');
  }
}
