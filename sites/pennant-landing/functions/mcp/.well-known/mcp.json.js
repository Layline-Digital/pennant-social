/**
 * Serve application/json on pennant.laylinedigital.com/mcp/.well-known/mcp.json.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import { mcpCardResponse } from '../../mcp-card.js';

export async function onRequest(context) {
  return mcpCardResponse(context.request.method);
}
