/**
 * Tests for static SEP-1865 citation card (ui://pennant/citation-card),
 * compatible MCP host, text-only MCP host, and XSS/sandbox isolation.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import assert from 'node:assert';
import { DatabaseSync } from 'node:sqlite';
import vm from 'node:vm';
import { TenantNodeDO, createSqlStorage } from '../src/durable-object.ts';
import { handleFetch, type EdgeCache, type EdgeKv, type McpEnv } from '../src/index.ts';
import {
  MCP_APP_CITATION_URI,
  MCP_APP_MIME_TYPE,
  formatCitationPlainText,
  renderMcpAppCardHtml,
  sanitizeHttpsUrl,
} from '../src/mcp-app-card.ts';
import { tenantZeroSeedNotes } from '../src/tenant-zero-tools.ts';

const NOW = Date.parse('2026-12-13T15:00:00.000Z');

class MemoryKv implements EdgeKv {
  readonly rows = new Map<string, string>();
  async get(key: string): Promise<string | null> {
    return this.rows.get(key) ?? null;
  }
  async put(key: string, value: string): Promise<void> {
    this.rows.set(key, value);
  }
}

class MemoryCache implements EdgeCache {
  readonly rows = new Map<string, Response>();
  async match(request: Request): Promise<Response | undefined> {
    return this.rows.get(request.url)?.clone();
  }
  async put(request: Request, response: Response): Promise<void> {
    this.rows.set(request.url, response.clone());
  }
}

function makeEnv(): { env: McpEnv; wakes: { n: number } } {
  const kv = new MemoryKv();
  const cache = new MemoryCache();
  const wakes = { n: 0 };
  const db = new DatabaseSync(':memory:');
  const node = new TenantNodeDO(
    {
      blockConcurrencyWhile: async (fn) => fn(),
      storage: { sql: createSqlStorage(db), deleteAll: async () => undefined },
    },
    { now: () => NOW },
  );
  const env: McpEnv = {
    MCP_EDGE_QUOTA: kv,
    EDGE_CACHE: cache,
    MCP_BACKUPS: { async put() { return undefined; } },
    now: () => NOW,
    TENANT_NODE: {
      idFromName(name: string) {
        return { name, toString: () => name };
      },
      get() {
        return {
          fetch: async (request: Request) => {
            wakes.n += 1;
            return node.fetch(request);
          },
        };
      },
    },
  };
  return { env, wakes };
}

async function rpc(env: McpEnv, method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const res = await handleFetch(
    new Request('https://mcp.alanwoodyard.com/mcp', {
      method: 'POST',
      headers: {
        host: 'mcp.alanwoodyard.com',
        'content-type': 'application/json',
        accept: 'application/json',
        'cf-connecting-ip': '203.0.113.77',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }),
    env,
  );
  assert.strictEqual(res.status, 200);
  return (await res.json()) as Record<string, unknown>;
}

async function main(): Promise<void> {
  console.log('[*] Testing Pennant MCP App citation card...');

  const { env, wakes } = makeEnv();

  // 1. Static HTTP route serves ui/citation-card with exact Content-Type and sandbox CSP without waking DO
  const httpRes = await handleFetch(
    new Request('https://mcp.alanwoodyard.com/ui/citation-card', {
      headers: { host: 'mcp.alanwoodyard.com' },
    }),
    env,
  );
  assert.strictEqual(httpRes.status, 200);
  assert.strictEqual(httpRes.headers.get('content-type'), MCP_APP_MIME_TYPE);
  const csp = httpRes.headers.get('content-security-policy') || '';
  assert.ok(csp.includes("default-src 'none'"));
  assert.ok(csp.includes("connect-src 'none'"));
  assert.ok(csp.includes("frame-ancestors 'none'"));
  assert.strictEqual(httpRes.headers.get('x-content-type-options'), 'nosniff');
  assert.strictEqual(httpRes.headers.get('x-frame-options'), 'DENY');
  assert.strictEqual(wakes.n, 0, 'Static UI route must not wake Durable Object');
  const httpHtml = await httpRes.text();
  assert.ok(httpHtml.includes('SEP-1865 Citation Card'));

  // Seed tenant node via direct DO instance for MCP host tests
  const db = new DatabaseSync(':memory:');
  const node = new TenantNodeDO(
    {
      blockConcurrencyWhile: async (fn) => fn(),
      storage: { sql: createSqlStorage(db), deleteAll: async () => undefined },
    },
    { now: () => NOW, MACAROON_SECRET: 'test-macaroon-secret' },
  );
  await node.fetch(new Request('https://tenant.internal/internal/usage', { headers: { 'x-pennant-handle': 'alanwoodyard' } }));
  for (const note of tenantZeroSeedNotes()) {
    node.writeNote(note);
  }

  const doRpc = async (method: string, params: Record<string, unknown> = {}) => {
    const res = await node.fetch(
      new Request('https://mcp.alanwoodyard.com/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          'x-pennant-handle': 'alanwoodyard',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      }),
    );
    assert.strictEqual(res.status, 200);
    return (await res.json()) as Record<string, unknown>;
  };

  // 2. Compatible MCP host: initialize, tools/list UI metadata, resources/list, resources/read
  const init = (await doRpc('initialize', { protocolVersion: '2026-07-28' })).result as {
    protocolVersion: string;
    capabilities: { tools?: unknown; resources?: unknown };
  };
  assert.strictEqual(init.protocolVersion, '2026-07-28');
  assert.ok(init.capabilities.tools);
  assert.ok(init.capabilities.resources);

  const toolsList = (await doRpc('tools/list')).result as {
    tools: Array<{ name: string; _meta?: { ui?: { resourceUri?: string }; 'ui/resourceUri'?: string } }>;
  };
  const searchTool = toolsList.tools.find((t) => t.name === 'search');
  const readTool = toolsList.tools.find((t) => t.name === 'read_note');
  assert.strictEqual(searchTool?._meta?.ui?.resourceUri, MCP_APP_CITATION_URI);
  assert.strictEqual(searchTool?._meta?.['ui/resourceUri'], MCP_APP_CITATION_URI);
  assert.strictEqual(readTool?._meta?.ui?.resourceUri, MCP_APP_CITATION_URI);
  assert.strictEqual(readTool?._meta?.['ui/resourceUri'], MCP_APP_CITATION_URI);

  const resourcesList = (await doRpc('resources/list')).result as {
    resources: Array<{ uri: string; mimeType: string; _meta?: { ui?: { csp?: Record<string, string[]> } } }>;
  };
  const appRes = resourcesList.resources.find((r) => r.uri === MCP_APP_CITATION_URI);
  assert.ok(appRes, 'resources/list must include ui://pennant/citation-card');
  assert.strictEqual(appRes.mimeType, MCP_APP_MIME_TYPE);
  assert.deepStrictEqual(appRes._meta?.ui?.csp, {
    connectDomains: [],
    resourceDomains: [],
    frameDomains: [],
    baseUriDomains: [],
  });

  const uiRead = (await doRpc('resources/read', { uri: MCP_APP_CITATION_URI })).result as {
    contents: Array<{ uri: string; mimeType: string; text: string }>;
  };
  assert.strictEqual(uiRead.contents[0].mimeType, MCP_APP_MIME_TYPE);
  assert.strictEqual(uiRead.contents[1].mimeType, 'text/plain');
  assert.ok(uiRead.contents[1].text.includes('Title:'));

  // 3. Text-only MCP host: plain-text fallback citation fields on search and read_note
  const searchCall = (await doRpc('tools/call', { name: 'search', arguments: { query: 'worktree' } })).result as {
    content: Array<{ type: string; text: string }>;
    structuredContent: {
      notes: Array<{ id: string; body?: string }>;
      citations: Array<{ title: string; source: string; offset: string; sha256: string; excerpt: string; url?: string }>;
      citationText: string;
    };
  };
  assert.strictEqual(searchCall.content[0].type, 'text');
  assert.ok(searchCall.structuredContent.notes.length >= 1);
  assert.strictEqual('body' in searchCall.structuredContent.notes[0], false);
  assert.ok(searchCall.structuredContent.citations.length >= 1);
  assert.ok(searchCall.structuredContent.citations[0].sha256.length === 64);
  assert.ok(searchCall.structuredContent.citationText.includes('SHA-256:'));
  assert.ok(searchCall.structuredContent.citationText.includes('Offset: line 1'));

  const readPublic = (await doRpc('tools/call', { name: 'read_note', arguments: { id: 'workflow-worktree' } })).result as {
    content: Array<{ type: string; text: string }>;
    structuredContent: {
      id: string;
      body: string;
      source: string;
      offset: string;
      sha256: string;
      excerpt: string;
      url?: string;
      citationText: string;
    };
  };
  assert.strictEqual(readPublic.content[0].type, 'text');
  assert.ok(readPublic.structuredContent.body.includes('One task, one worktree'));
  assert.ok(readPublic.structuredContent.sha256.length === 64);
  assert.strictEqual(readPublic.structuredContent.offset, 'line 1');
  assert.ok(readPublic.structuredContent.citationText.includes('Source:'));

  const readLocked = (await doRpc('tools/call', { name: 'read_note', arguments: { id: 'architect-vault' } })).result as {
    structuredContent: { locked: boolean; teaser: string; citationText: string; body?: string };
  };
  assert.strictEqual(readLocked.structuredContent.locked, true);
  assert.strictEqual('body' in readLocked.structuredContent, false);
  assert.strictEqual(readLocked.structuredContent.citationText.includes('VAULT-PAID-BODY'), false);

  // 4. XSS & sandbox isolation checks
  const html = renderMcpAppCardHtml('https://mcp.alanwoodyard.com', 'alanwoodyard');
  assert.strictEqual(/<(?:script|link|img)[^>]+(?:src|href)=["']https?:/i.test(html), false, 'Zero external CDN URLs allowed');
  assert.strictEqual(/cdn\.jsdelivr|unpkg\.com|cdnjs\.cloudflare|fonts\.googleapis/i.test(html), false);
  assert.strictEqual(/\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval|Function)\b/.test(html), false);

  assert.strictEqual(sanitizeHttpsUrl('https://mcp.alanwoodyard.com/mcp'), 'https://mcp.alanwoodyard.com/mcp');
  assert.strictEqual(sanitizeHttpsUrl('http://mcp.alanwoodyard.com/mcp'), undefined);
  assert.strictEqual(sanitizeHttpsUrl('javascript:alert(1)'), undefined);
  assert.strictEqual(sanitizeHttpsUrl('data:text/html,<script>alert(1)</script>'), undefined);
  assert.strictEqual(sanitizeHttpsUrl('file:///etc/passwd'), undefined);
  assert.strictEqual(formatCitationPlainText({
    title: 'Test',
    source: 'pennant://test/notes/1',
    offset: 'line 1',
    sha256: 'abc',
    excerpt: 'hello',
    url: 'javascript:alert(1)',
  }).includes('URL:'), false);

  // Execute inline script in isolated VM with mock DOM to verify textContent-only hydration and https:-only links
  const scriptMatch = /<script>([\s\S]*?)<\/script>/i.exec(html);
  assert.ok(scriptMatch, 'Expected inline script');
  const elements = new Map<string, {
    textContent: string;
    href?: string;
    rel?: string;
    target?: string;
    removeAttribute(name: string): void;
  }>();
  for (const id of ['cit-title', 'cit-source', 'cit-offset', 'cit-sha256', 'cit-excerpt', 'cit-url', 'cit-fallback']) {
    elements.set(id, {
      textContent: '',
      href: '',
      removeAttribute(name: string) {
        if (name === 'href') delete this.href;
        if (name === 'rel') delete this.rel;
        if (name === 'target') delete this.target;
      },
    });
  }
  let messageHandler: ((event: { data: unknown }) => void) | null = null;
  const sandbox = {
    URL,
    document: {
      getElementById(id: string) {
        return elements.get(id) || null;
      },
    },
    window: {
      location: { hash: '' },
      addEventListener(type: string, fn: (event: { data: unknown }) => void) {
        if (type === 'message') messageHandler = fn;
      },
    },
  };
  vm.runInNewContext(scriptMatch[1], sandbox);
  assert.ok(messageHandler, 'Expected message listener');

  // Inject XSS payload + javascript: URL
  messageHandler({
    data: {
      method: 'ui/notifications/tool-result',
      params: {
        structuredContent: {
          title: '<img src=x onerror=alert(1)>',
          source: 'pennant://alanwoodyard/notes/xss',
          offset: 'line 42',
          sha256: 'deadbeef',
          excerpt: '<script>alert(1)</script>',
          url: 'javascript:alert(document.cookie)',
        },
      },
    },
  });
  assert.strictEqual(elements.get('cit-title')?.textContent, '<img src=x onerror=alert(1)>');
  assert.strictEqual(elements.get('cit-excerpt')?.textContent, '<script>alert(1)</script>');
  assert.strictEqual(elements.get('cit-url')?.href, undefined);
  assert.strictEqual(elements.get('cit-url')?.textContent, 'none');

  // Inject http: (non-https) URL
  messageHandler({
    data: {
      method: 'ui/notifications/tool-result',
      params: {
        structuredContent: {
          title: 'HTTP Link Rejected',
          source: 'pennant://alanwoodyard/notes/http',
          offset: 'line 2',
          sha256: 'cafe',
          excerpt: 'plain',
          url: 'http://example.com/insecure',
        },
      },
    },
  });
  assert.strictEqual(elements.get('cit-url')?.href, undefined);
  assert.strictEqual(elements.get('cit-url')?.textContent, 'none');

  // Inject valid https: URL
  messageHandler({
    data: {
      method: 'ui/notifications/tool-result',
      params: {
        structuredContent: {
          title: 'Valid HTTPS Link',
          source: 'pennant://alanwoodyard/notes/ok',
          offset: 'line 3',
          sha256: 'beef',
          excerpt: 'valid',
          url: 'https://mcp.alanwoodyard.com/mcp',
        },
      },
    },
  });
  assert.strictEqual(elements.get('cit-url')?.href, 'https://mcp.alanwoodyard.com/mcp');
  assert.strictEqual(elements.get('cit-url')?.rel, 'noopener noreferrer');
  assert.strictEqual(elements.get('cit-url')?.target, '_blank');

  // Also test the edge handleFetch rpc helper
  const edgeTools = (await rpc(env, 'tools/list')).result as { tools: Array<{ name: string }> };
  assert.ok(edgeTools.tools.some((t) => t.name === 'search'));

  console.log('[+] Pennant MCP App citation card passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
