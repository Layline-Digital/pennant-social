/**
 * Serve application/json on pennant.laylinedigital.com/.well-known/mcp.json.
 *
 * Pages may skip dotted Function directories. Root middleware is the
 * guaranteed handler so this path cannot fall through to index.html.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import { mcpCardResponse } from '../mcp-card.js';

export async function onRequest(context) {
  return mcpCardResponse(context.request.method);
}
