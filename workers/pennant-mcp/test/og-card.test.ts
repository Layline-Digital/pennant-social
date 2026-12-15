/**
 * Open Graph and Twitter card tags on the public GET / showpiece.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import assert from 'node:assert';
import { handleFetch, type EdgeCache, type EdgeKv, type McpEnv } from '../src/index.ts';

const CARD = [
  '<meta property="og:type" content="website" />',
  '<meta property="og:url" content="https://mcp.alanwoodyard.com/" />',
  '<meta property="og:title" content="Pennant MCP" />',
  '<meta property="og:description" content="For Humans + For Agents. Pennant MCP by Layline Digital." />',
  '<meta property="og:image" content="https://pennant.laylinedigital.com/og-image.png" />',
  '<meta property="og:image:type" content="image/png" />',
  '<meta property="og:image:width" content="1200" />',
  '<meta property="og:image:height" content="630" />',
  '<meta name="twitter:card" content="summary_large_image" />',
  '<meta name="twitter:title" content="Pennant MCP" />',
  '<meta name="twitter:description" content="For Humans + For Agents. Pennant MCP by Layline Digital." />',
  '<meta name="twitter:image" content="https://pennant.laylinedigital.com/og-image.png" />',
];

class MemoryKv implements EdgeKv {
  async get(): Promise<string | null> {
    return null;
  }
  async put(): Promise<void> {
    return undefined;
  }
}

class MemoryCache implements EdgeCache {
  async match(): Promise<Response | undefined> {
    return undefined;
  }
  async put(): Promise<void> {
    return undefined;
  }
}

function env(): McpEnv {
  return {
    MCP_EDGE_QUOTA: new MemoryKv(),
    EDGE_CACHE: new MemoryCache(),
    MCP_BACKUPS: { async put() { return undefined; } },
    TENANT_NODE: {
      idFromName(name: string) {
        return { name, toString: () => name };
      },
      get() {
        return {
          fetch: async () => new Response('woke', { status: 500 }),
        };
      },
    },
  } as McpEnv;
}

async function main(): Promise<void> {
  console.log('[*] Testing Pennant MCP Open Graph card...');
  const response = await handleFetch(new Request('https://mcp.alanwoodyard.com/', {
    method: 'GET',
    headers: { host: 'mcp.alanwoodyard.com', accept: 'text/html' },
  }), env());
  const html = await response.text();
  assert.strictEqual(response.status, 200);
  assert.ok(response.headers.get('content-type')?.includes('text/html'), response.headers.get('content-type') || '');
  for (const tag of CARD) {
    assert.ok(html.includes(tag), `missing ${tag}`);
  }
  assert.strictEqual(html.includes('\u2014'), false);
  console.log('[+] Pennant MCP Open Graph card passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
