/**
 * Checkout entry for the landing host.
 *
 * Static Pages assets reject POST with 405. This Function accepts GET, HEAD,
 * and POST, then sends the buyer to the live Stripe Payment Link.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

export const STRIPE_CHECKOUT = 'https://buy.stripe.com/7sY00jdseffe9Z978C8AE01';

function firstValue(value) {
  if (typeof value !== 'string') return '';
  return value.trim();
}

export function stripeCheckoutLocation(request, extra = {}) {
  const incoming = new URL(request.url);
  const dest = new URL(STRIPE_CHECKOUT);
  const tier = firstValue(extra.tier) || firstValue(incoming.searchParams.get('tier'));
  const interval = firstValue(extra.interval) || firstValue(incoming.searchParams.get('interval'));
  if (tier) dest.searchParams.set('tier', tier);
  if (interval) dest.searchParams.set('interval', interval);
  return dest.toString();
}

async function checkoutParamsFromBody(request) {
  const contentType = (request.headers.get('content-type') || '').toLowerCase();
  try {
    if (contentType.includes('application/json')) {
      const payload = await request.json();
      if (payload && typeof payload === 'object') {
        return {
          tier: firstValue(payload.tier),
          interval: firstValue(payload.interval),
        };
      }
    }
    if (contentType.includes('application/x-www-form-urlencoded') || contentType.includes('multipart/form-data')) {
      const form = await request.formData();
      return {
        tier: firstValue(form.get('tier')),
        interval: firstValue(form.get('interval')),
      };
    }
  } catch (parseError) {
    const message = parseError instanceof Error ? parseError.message : 'unreadable checkout body';
    console.warn(`mcp checkout body ignored: ${message}`);
    return {};
  }
  return {};
}

function redirectToStripe(location, method) {
  const headers = {
    Location: location,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  if (method === 'HEAD') {
    return new Response(null, { status: 302, headers });
  }
  return new Response(null, { status: method === 'POST' ? 303 : 302, headers });
}

export async function onRequest(context) {
  const method = context.request.method;
  if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') {
    return new Response(JSON.stringify({ error: 'method not allowed' }), {
      status: 405,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        Allow: 'GET, HEAD, POST',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }
  const extra = method === 'POST' ? await checkoutParamsFromBody(context.request) : {};
  return redirectToStripe(stripeCheckoutLocation(context.request, extra), method);
}
