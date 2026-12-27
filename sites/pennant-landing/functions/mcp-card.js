/**
 * Pennant MCP discovery card for the landing host.
 *
 * The marketing origin is static Pages. Streamable HTTP JSON-RPC lives on
 * mcp.laylinedigital.com. This card never returns HTML. Root middleware
 * serves it on /.well-known/mcp.json even when Pages would otherwise
 * SPA-fallback that path to index.html.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

export const MCP_CARD = {
  $schema: 'https://registry.modelcontextprotocol.io/schemas/server-card.json',
  name: 'com.laylinedigital/pennant-mcp',
  title: 'Pennant MCP',
  description: 'Hosted MCP nodes from Layline Digital. Agents call mcp.laylinedigital.com over Streamable HTTP JSON-RPC.',
  version: '0.3.0',
  websiteUrl: 'https://pennant.laylinedigital.com/mcp/',
  transport: { type: 'streamable-http', url: 'https://mcp.laylinedigital.com/mcp' },
  remotes: [{ type: 'streamable-http', url: 'https://mcp.laylinedigital.com/mcp' }],
  capabilities: { tools: true, resources: true },
  registry: 'registry.modelcontextprotocol.io',
  discovery: 'https://mcp.laylinedigital.com/.well-known/mcp.json',
};

export function mcpCardResponse(method) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'public, max-age=300',
    'X-Content-Type-Options': 'nosniff',
    'Access-Control-Allow-Origin': '*',
  };
  if (method === 'HEAD') {
    return new Response(null, { status: 200, headers });
  }
  if (method !== 'GET') {
    return new Response(JSON.stringify({ error: 'method not allowed' }), {
      status: 405,
      headers: { ...headers, Allow: 'GET, HEAD' },
    });
  }
  return new Response(JSON.stringify(MCP_CARD, null, 2), { status: 200, headers });
}
