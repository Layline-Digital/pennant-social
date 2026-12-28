/**
 * Checkout fallthrough for the landing host.
 *
 * Cloudflare Worker owns POST /mcp/checkout. Static Pages assets reject POST
 * with 405, so this Function stays mounted and returns 503 JSON when a
 * request reaches Pages instead of that Worker.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

function jsonError(status, error, extraHeaders = {}) {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders,
    },
  });
}

export async function onRequest(context) {
  const method = context.request.method;
  if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') {
    return jsonError(405, 'method not allowed', { Allow: 'GET, HEAD, POST' });
  }
  return jsonError(503, 'checkout_unavailable');
}
