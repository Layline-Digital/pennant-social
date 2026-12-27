/**
 * Serve MCP discovery JSON before Pages SPA fallback can return index.html.
 *
 * File-based Functions under a dotted `.well-known` directory are not a
 * reliable Pages route. This middleware owns `/.well-known/mcp.json` and
 * `/mcp/.well-known/mcp.json` for every request that reaches Functions.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import { mcpCardResponse } from './mcp-card.js';

const WELL_KNOWN_MCP_PATHS = new Set([
  '/.well-known/mcp.json',
  '/mcp/.well-known/mcp.json',
]);

function canonicalPath(pathname) {
  if (!pathname) return '/';
  const trimmed = pathname.replace(/\/+$/, '');
  return trimmed || '/';
}

export function isWellKnownMcpPath(pathname) {
  return WELL_KNOWN_MCP_PATHS.has(pathname) || WELL_KNOWN_MCP_PATHS.has(canonicalPath(pathname));
}

export async function onRequest(context) {
  const pathname = new URL(context.request.url).pathname;
  if (isWellKnownMcpPath(pathname)) {
    return mcpCardResponse(context.request.method);
  }
  return context.next();
}
