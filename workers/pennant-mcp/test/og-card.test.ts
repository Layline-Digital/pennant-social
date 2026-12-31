/**
 * Open Graph card, HTML landing, and the 1200x630 PNG for personal and brand MCP nodes.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import assert from 'node:assert';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleFetch, type EdgeCache, type EdgeKv, type McpEnv } from '../src/index.ts';

const TITLE = 'Pennant MCP: Live Engineering MCP Node';
const DESCRIPTION = 'Public engineering notes and tools on a live MCP node. Paste the endpoint into Claude or Cursor and call it over Streamable HTTP JSON-RPC.';
const IMAGE = 'https://mcp.alanwoodyard.com/og-alan-mcp-1200x630.png';
const CARD = [
  `<title>${TITLE}</title>`,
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
const BRAND_HOST = 'mcp.laylinedigital.com';
const BRAND_TITLE = 'Layline Digital MCP Node';
const BRAND_IMAGE = `https://${BRAND_HOST}/og-image.png`;
const BRAND_CARD = [
  `<title>${BRAND_TITLE}</title>`,
  '<meta property="og:type" content="website" />',
  `<meta property="og:url" content="https://${BRAND_HOST}/" />`,
  `<meta property="og:title" content="${BRAND_TITLE}" />`,
  `<meta property="og:image" content="${BRAND_IMAGE}" />`,
  '<meta property="og:image:width" content="1200" />',
  '<meta property="og:image:height" content="630" />',
  '<meta name="twitter:card" content="summary_large_image" />',
  `<meta name="twitter:image" content="${BRAND_IMAGE}" />`,
];
const BRAND_TOKENS = [
  '--bg: #0b0d11',
  '--card: #131720',
  '--border: #222938',
  '--border-bright: #384257',
  '--accent: #e0562d',
  '--accent-glow: rgba(224, 86, 45, 0.4)',
  '--green: #2cee88',
  '--text-main: #f1f5f9',
  '--text-sub: #94a3b8',
];
const BRAND_BLOCKED = [
  ['Alan', ' ', 'Woodyard'].join(''),
  ['Wood', 'yard'].join(''),
  ['M', 'eridian'].join(''),
  ['alan', 'woodyard', '.', 'photo'].join(''),
  ['see', 'what', 'sticks', '.', 'store'].join(''),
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
  assert.ok(html.includes('Layline Digital'));
  assert.strictEqual(html.includes('Alan Woodyard'), false);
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

  const mcpGetJson = await handleFetch(new Request('https://mcp.alanwoodyard.com/mcp', {
    method: 'GET',
    headers: { host: 'mcp.alanwoodyard.com', accept: 'application/json' },
  }), env());
  const mcpGetJsonText = await mcpGetJson.text();
  assert.strictEqual(mcpGetJson.status, 200, mcpGetJsonText);
  assert.ok(mcpGetJson.headers.get('content-type')?.includes('application/json'));
  assert.strictEqual(mcpGetJsonText.includes('"error":"not found"'), false);
  assert.ok(mcpGetJsonText.includes('https://mcp.alanwoodyard.com/mcp'));

  const mcpGetHtml = await handleFetch(new Request('https://mcp.alanwoodyard.com/mcp', {
    method: 'GET',
    headers: { host: 'mcp.alanwoodyard.com', accept: 'text/html' },
  }), env());
  const mcpGetHtmlText = await mcpGetHtml.text();
  assert.strictEqual(mcpGetHtml.status, 200, mcpGetHtmlText);
  assert.strictEqual(mcpGetHtml.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.ok(mcpGetHtmlText.includes(`<title>${TITLE}</title>`));

  const mcpHead = await handleFetch(new Request('https://mcp.alanwoodyard.com/mcp/', {
    method: 'HEAD',
    headers: { host: 'mcp.alanwoodyard.com', accept: 'text/html' },
  }), env());
  assert.strictEqual(mcpHead.status, 200);
  assert.strictEqual(mcpHead.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.strictEqual(await mcpHead.text(), '');

  const workerPackage = JSON.parse(await readFile(join(dirname(fileURLToPath(import.meta.url)), '../package.json'), 'utf8')) as { version?: string };
  const registryServer = JSON.parse(await readFile(join(dirname(fileURLToPath(import.meta.url)), '../../../registry/com.laylinedigital.pennant-mcp/server.json'), 'utf8')) as { version?: string };
  assert.strictEqual(workerPackage.version, '0.5.0');
  assert.strictEqual(registryServer.version, workerPackage.version);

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

  console.log('[*] Testing brand MCP HTML landing and Open Graph card...');
  const brand = await handleFetch(new Request(`https://${BRAND_HOST}/`, {
    method: 'GET',
    headers: { host: BRAND_HOST, accept: 'text/html' },
  }), env());
  const brandHtml = await brand.text();
  assert.strictEqual(brand.status, 200);
  assert.strictEqual(brand.headers.get('content-type'), 'text/html; charset=utf-8');
  for (const tag of BRAND_CARD) {
    assert.ok(brandHtml.includes(tag), `missing ${tag}`);
  }
  for (const token of BRAND_TOKENS) {
    assert.ok(brandHtml.includes(token), `missing ${token}`);
  }
  assert.ok(brandHtml.includes('Layline Digital'));
  assert.strictEqual(brandHtml.includes('\u2014'), false);
  assert.strictEqual(brandHtml.includes('\u2013'), false);
  const brandLower = brandHtml.toLowerCase();
  for (const word of BANNED) {
    assert.strictEqual(brandLower.includes(word), false, word);
  }
  for (const term of BRAND_BLOCKED) {
    assert.strictEqual(brandLower.includes(term.toLowerCase()), false, term);
  }

  const brandHead = await handleFetch(new Request(`https://${BRAND_HOST}/`, {
    method: 'HEAD',
    headers: { host: BRAND_HOST, accept: 'text/html' },
  }), env());
  assert.strictEqual(brandHead.status, 200);
  assert.strictEqual(brandHead.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.strictEqual(await brandHead.text(), '');

  const linkedin = await handleFetch(new Request(`https://${BRAND_HOST}/`, {
    method: 'GET',
    headers: {
      host: BRAND_HOST,
      accept: '*/*',
      'user-agent': 'LinkedInBot/1.0',
    },
  }), env());
  const linkedinHtml = await linkedin.text();
  assert.strictEqual(linkedin.status, 200);
  assert.strictEqual(linkedin.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.ok(linkedinHtml.includes(`<meta property="og:image" content="${BRAND_IMAGE}" />`));
  assert.ok(linkedinHtml.includes('<meta property="og:image:width" content="1200" />'));
  assert.ok(linkedinHtml.includes('<meta property="og:image:height" content="630" />'));
  assert.ok(linkedinHtml.includes(`<meta name="twitter:image" content="${BRAND_IMAGE}" />`));
  assert.strictEqual(linkedinHtml.includes('og:image=NONE'), false);

  const brandFile = await readFile(join(dirname(fileURLToPath(import.meta.url)), '../public/og-image.png'));
  const brandPng = await handleFetch(new Request(`https://${BRAND_HOST}/og-image.png`, {
    method: 'GET',
    headers: { host: BRAND_HOST },
  }), env());
  const brandServed = new Uint8Array(await brandPng.arrayBuffer());
  assert.strictEqual(brandPng.status, 200);
  assert.strictEqual(brandPng.headers.get('content-type'), 'image/png');
  const brandSize = pngSize(brandServed);
  assert.deepStrictEqual(brandSize, { width: 1200, height: 630 });
  assert.deepStrictEqual(pngSize(brandFile), brandSize);
  assert.strictEqual(brandServed.byteLength, brandFile.byteLength);

  const brandPngHead = await handleFetch(new Request(`https://${BRAND_HOST}/og-image.png`, {
    method: 'HEAD',
    headers: { host: BRAND_HOST },
  }), env());
  assert.strictEqual(brandPngHead.status, 200);
  assert.strictEqual(brandPngHead.headers.get('content-type'), 'image/png');
  assert.strictEqual(await brandPngHead.text(), '');

  const personalBrandCard = await handleFetch(new Request('https://mcp.alanwoodyard.com/og-image.png', {
    method: 'GET',
    headers: { host: 'mcp.alanwoodyard.com' },
  }), env());
  assert.strictEqual(personalBrandCard.status, 404);

  console.log('[+] Brand MCP HTML landing and Open Graph card passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
