/**
 * Open Graph card, HTML landing, and the 1200x630 PNG for mcp.alanwoodyard.com.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import assert from 'node:assert';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleFetch, type EdgeCache, type EdgeKv, type McpEnv } from '../src/index.ts';

const TITLE = 'Alan Woodyard: Live Engineering MCP Node';
const DESCRIPTION = 'Public engineering notes and tools on a live MCP node. Paste the endpoint into Claude or Cursor and call it over Streamable HTTP JSON-RPC.';
const IMAGE = 'https://mcp.alanwoodyard.com/og-alan-mcp-1200x630.png';
const CARD = [
  '<title>Alan Woodyard: Live Engineering MCP Node</title>',
  '<meta property="og:type" content="website" />',
  '<meta property="og:url" content="https://mcp.alanwoodyard.com/" />',
  `<meta property="og:title" content="${TITLE}" />`,
  `<meta property="og:description" content="${DESCRIPTION}" />`,
  `<meta property="og:image" content="${IMAGE}" />`,
  '<meta property="og:image:width" content="1200" />',
  '<meta property="og:image:height" content="630" />',
  '<meta name="twitter:card" content="summary_large_image" />',
  `<meta name="twitter:image" content="${IMAGE}" />`,
];
const BANNED = ['sovereign', 'orchestrator', 'paradigm', 'delve', 'crucial', 'seamless', 'robust', 'unleash', 'industrial-grade', 'elite', 'meridian'];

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

function pngSize(bytes: Uint8Array): { width: number; height: number } {
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < signature.length; i += 1) {
    assert.strictEqual(bytes[i], signature[i]);
  }
  const ihdr = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
  assert.strictEqual(ihdr, 'IHDR');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

async function main(): Promise<void> {
  console.log('[*] Testing Alan MCP HTML landing and Open Graph card...');
  const response = await handleFetch(new Request('https://mcp.alanwoodyard.com/', {
    method: 'GET',
    headers: { host: 'mcp.alanwoodyard.com', accept: 'text/html' },
  }), env());
  const html = await response.text();
  assert.strictEqual(response.status, 200);
  assert.strictEqual(response.headers.get('content-type'), 'text/html; charset=utf-8');
  for (const tag of CARD) {
    assert.ok(html.includes(tag), `missing ${tag}`);
  }
  assert.ok(html.includes('https://mcp.alanwoodyard.com'));
  assert.ok(html.includes('mcpServers'));
  assert.ok(html.includes('&quot;url&quot;: &quot;https://mcp.alanwoodyard.com&quot;'));
  assert.ok(html.includes('Claude and Cursor'));
  assert.ok(html.includes('Alan Woodyard'));
  assert.strictEqual(html.includes('\u2014'), false);
  assert.strictEqual(html.includes('\u2013'), false);
  const lowered = html.toLowerCase();
  for (const word of BANNED) {
    assert.strictEqual(lowered.includes(word), false, word);
  }

  const head = await handleFetch(new Request('https://mcp.alanwoodyard.com/', {
    method: 'HEAD',
    headers: { host: 'mcp.alanwoodyard.com', accept: 'text/html' },
  }), env());
  assert.strictEqual(head.status, 200);
  assert.strictEqual(head.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.strictEqual(await head.text(), '');

  const bot = await handleFetch(new Request('https://mcp.alanwoodyard.com/', {
    method: 'GET',
    headers: {
      host: 'mcp.alanwoodyard.com',
      accept: '*/*',
      'user-agent': 'Twitterbot/1.0',
    },
  }), env());
  assert.strictEqual(bot.status, 200);
  assert.strictEqual(bot.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.ok((await bot.text()).includes(`<title>${TITLE}</title>`));

  const jsonClient = await handleFetch(new Request('https://mcp.alanwoodyard.com/', {
    method: 'GET',
    headers: { host: 'mcp.alanwoodyard.com', accept: 'application/json' },
  }), env());
  assert.strictEqual(jsonClient.status, 200);
  assert.ok(jsonClient.headers.get('content-type')?.includes('application/json'));
  assert.strictEqual((await jsonClient.text()).includes(TITLE), false);

  const sseGet = await handleFetch(new Request('https://mcp.alanwoodyard.com/', {
    method: 'GET',
    headers: { host: 'mcp.alanwoodyard.com', accept: 'application/json, text/event-stream' },
  }), env());
  assert.strictEqual(sseGet.status, 200);
  assert.ok(sseGet.headers.get('content-type')?.includes('application/json'));
  assert.strictEqual((await sseGet.text()).includes('<title>'), false);

  const ssePost = await handleFetch(new Request('https://mcp.alanwoodyard.com/mcp', {
    method: 'POST',
    headers: {
      host: 'mcp.alanwoodyard.com',
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  }), env());
  const sseText = await ssePost.text();
  assert.strictEqual(ssePost.headers.get('content-type'), 'text/event-stream');
  assert.ok(sseText.startsWith('event: message'));
  assert.strictEqual(sseText.includes(TITLE), false);

  const postRoot = await handleFetch(new Request('https://mcp.alanwoodyard.com/', {
    method: 'POST',
    headers: {
      host: 'mcp.alanwoodyard.com',
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  }), env());
  assert.strictEqual((postRoot.headers.get('content-type') || '').includes('text/html'), false);

  const file = await readFile(join(dirname(fileURLToPath(import.meta.url)), '../public/og-alan-mcp-1200x630.png'));
  const png = await handleFetch(new Request('https://mcp.alanwoodyard.com/og-alan-mcp-1200x630.png', {
    method: 'GET',
    headers: { host: 'mcp.alanwoodyard.com' },
  }), env());
  const served = new Uint8Array(await png.arrayBuffer());
  assert.strictEqual(png.status, 200);
  assert.strictEqual(png.headers.get('content-type'), 'image/png');
  const size = pngSize(served);
  assert.deepStrictEqual(size, { width: 1200, height: 630 });
  assert.deepStrictEqual(pngSize(file), size);
  assert.strictEqual(served.byteLength, file.byteLength);

  console.log('[+] Alan MCP HTML landing and Open Graph card passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
