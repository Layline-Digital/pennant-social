/**
 * Static SEP-1865 MCP App citation card (ui://pennant/citation-card).
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import type { ToolSpec } from './tenant-zero-tools.ts';

export const MCP_APP_CITATION_URI = 'ui://pennant/citation-card';
export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';
export const MCP_APP_SANDBOX_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'none'; connect-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
export const MCP_APP_META_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'none'; connect-src 'none'; base-uri 'none'; form-action 'none'";

export const MCP_APP_CSP_META = {
  connectDomains: [] as string[],
  resourceDomains: [] as string[],
  frameDomains: [] as string[],
  baseUriDomains: [] as string[],
};

export const MCP_APP_TOOL_META = {
  ui: { resourceUri: MCP_APP_CITATION_URI },
  'ui/resourceUri': MCP_APP_CITATION_URI,
};

export interface CitationData {
  id?: string;
  title: string;
  source: string;
  offset: string;
  sha256: string;
  excerpt: string;
  url?: string;
}

export function sanitizeHttpsUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || !/^https:\/\//i.test(trimmed)) return undefined;
  if (/[\s<>"'`]/.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return undefined;
    return parsed.href;
  } catch {
    return undefined;
  }
}

export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatCitationPlainText(citation: CitationData): string {
  const safeUrl = sanitizeHttpsUrl(citation.url);
  const lines = [
    `Title: ${citation.title}`,
    `Source: ${citation.source}`,
    `Offset: ${citation.offset}`,
    `SHA-256: ${citation.sha256}`,
    `Excerpt: ${citation.excerpt}`,
  ];
  if (safeUrl) lines.push(`URL: ${safeUrl}`);
  return lines.join('\n');
}

export function renderMcpAppCardHtml(origin = '', handle = ''): string {
  const cleanHandle = /^[a-z0-9-]{1,63}$/.test(handle) ? handle : 'pennant';
  const safeOrigin = sanitizeHttpsUrl(origin);
  const defaultCitation: CitationData = {
    title: 'Pennant MCP Citation',
    source: `pennant://${cleanHandle}/notes`,
    offset: 'line 1',
    sha256: '0000000000000000000000000000000000000000000000000000000000000000',
    excerpt: 'Select a note or search result to inspect its cited excerpt, source path, offset, and SHA-256 hash.',
    url: safeOrigin ? `${safeOrigin.replace(/\/+$/, '')}/mcp` : undefined,
  };
  const fallbackText = escapeHtml(formatCitationPlainText(defaultCitation));
  const linkAttr = defaultCitation.url
    ? `href="${escapeHtml(defaultCitation.url)}" rel="noopener noreferrer" target="_blank"`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="${MCP_APP_META_CSP}" />
  <title>Pennant MCP Citation Card</title>
  <style>
    :root {
      --ground: #080B0E;
      --paper: #F5F3EC;
      --slate: #304C64;
      --teal: #26788E;
      --rust: #E2480C;
      --sans: system-ui, -apple-system, "Segoe UI", sans-serif;
      --mono: ui-monospace, SFMono-Regular, Consolas, monospace;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 16px;
      background: var(--ground);
      color: var(--paper);
      font-family: var(--sans);
      line-height: 1.5;
    }
    .card {
      max-width: 680px;
      border: 1px solid var(--slate);
      border-left: 6px solid var(--rust);
      border-radius: 6px;
      padding: 16px 18px;
      background: var(--ground);
    }
    .kicker {
      margin: 0 0 6px;
      color: var(--teal);
      font-family: var(--mono);
      font-size: 11px;
      letter-spacing: 0.1em;
      text-transform: uppercase;
    }
    h1 {
      margin: 0 0 10px;
      font-size: 18px;
      font-weight: 600;
    }
    .meta {
      display: grid;
      gap: 6px;
      margin: 0 0 12px;
      font-family: var(--mono);
      font-size: 12px;
    }
    .meta-row strong { color: var(--teal); }
    blockquote {
      margin: 0 0 12px;
      padding: 10px 12px;
      border-left: 3px solid var(--teal);
      background: #0d1217;
      font-size: 14px;
      white-space: pre-wrap;
    }
    .fallback {
      margin: 12px 0 0;
      padding: 10px 12px;
      border: 1px solid var(--slate);
      border-radius: 4px;
      font-family: var(--mono);
      font-size: 12px;
      white-space: pre-wrap;
      overflow-x: auto;
    }
    a { color: var(--teal); }
  </style>
</head>
<body>
  <article class="card" aria-label="Citation Card">
    <p class="kicker">SEP-1865 Citation Card</p>
    <h1 id="cit-title">${escapeHtml(defaultCitation.title)}</h1>
    <div class="meta">
      <div class="meta-row"><strong>Source:</strong> <span id="cit-source">${escapeHtml(defaultCitation.source)}</span></div>
      <div class="meta-row"><strong>Offset:</strong> <span id="cit-offset">${escapeHtml(defaultCitation.offset)}</span></div>
      <div class="meta-row"><strong>SHA-256:</strong> <span id="cit-sha256">${escapeHtml(defaultCitation.sha256)}</span></div>
      <div class="meta-row"><strong>Link:</strong> <a id="cit-url" ${linkAttr}>${escapeHtml(defaultCitation.url || 'none')}</a></div>
    </div>
    <blockquote id="cit-excerpt">${escapeHtml(defaultCitation.excerpt)}</blockquote>
    <details>
      <summary>Plain-text fallback</summary>
      <pre class="fallback" id="cit-fallback">${fallbackText}</pre>
    </details>
    <p class="kicker">Layline Digital</p>
  </article>
  <script>
    (function () {
      function byId(id) { return document.getElementById(id); }
      function setText(id, value) {
        var node = byId(id);
        if (node) node.textContent = String(value || '');
      }
      function safeHttpsUrl(value) {
        var text = String(value || '').trim();
        if (!/^https:\\/\\//i.test(text)) return '';
        try {
          var parsed = new URL(text);
          return parsed.protocol === 'https:' ? parsed.href : '';
        } catch (err) {
          return '';
        }
      }
      function pickCitation(data) {
        if (!data || typeof data !== 'object') return null;
        if (Array.isArray(data.citations) && data.citations.length > 0) return data.citations[0];
        if (Array.isArray(data.notes) && data.notes.length > 0) return data.notes[0];
        return data;
      }
      function applyCitation(raw) {
        var data = pickCitation(raw);
        if (!data || typeof data !== 'object') return;
        var title = String(data.title || 'Untitled note');
        var source = String(data.source || (data.id ? 'pennant://notes/' + data.id : 'pennant://notes'));
        var offset = String(data.offset || 'line 1');
        var sha256 = String(data.sha256 || '');
        var excerpt = String(data.excerpt || data.teaser || data.body || '');
        var url = data.url ? safeHttpsUrl(data.url) : '';
        setText('cit-title', title);
        setText('cit-source', source);
        setText('cit-offset', offset);
        setText('cit-sha256', sha256);
        setText('cit-excerpt', excerpt);
        var link = byId('cit-url');
        if (link) {
          if (url) {
            link.href = url;
            link.rel = 'noopener noreferrer';
            link.target = '_blank';
            link.textContent = url;
          } else {
            link.removeAttribute('href');
            link.removeAttribute('rel');
            link.removeAttribute('target');
            link.textContent = 'none';
          }
        }
        var lines = [
          'Title: ' + title,
          'Source: ' + source,
          'Offset: ' + offset,
          'SHA-256: ' + sha256,
          'Excerpt: ' + excerpt
        ];
        if (url) lines.push('URL: ' + url);
        setText('cit-fallback', lines.join('\\n'));
      }
      window.addEventListener('message', function (event) {
        var msg = event && event.data;
        if (!msg || typeof msg !== 'object') return;
        if (msg.method === 'ui/notifications/tool-result' && msg.params) {
          applyCitation(msg.params.structuredContent || msg.params);
        } else if (msg.title || msg.excerpt || msg.source || msg.notes || msg.citations) {
          applyCitation(msg);
        }
      });
      if (window.location.hash && window.location.hash.indexOf('#data=') === 0) {
        try {
          applyCitation(JSON.parse(decodeURIComponent(window.location.hash.slice(6))));
        } catch (err) {}
      }
    }());
  </script>
</body>
</html>`;
}

export function mcpAppCardHeaders(): Headers {
  const headers = new Headers();
  headers.set('content-type', MCP_APP_MIME_TYPE);
  headers.set('content-security-policy', MCP_APP_SANDBOX_CSP);
  headers.set('x-content-type-options', 'nosniff');
  headers.set('x-frame-options', 'DENY');
  headers.set('cache-control', 'public, max-age=300');
  return headers;
}

export function mcpAppCardResponse(origin = '', handle = '', headOnly = false): Response {
  const headers = mcpAppCardHeaders();
  if (headOnly) {
    return new Response(null, { status: 200, headers });
  }
  return new Response(renderMcpAppCardHtml(origin, handle), { status: 200, headers });
}

export function withCitationUiMeta(tools: ToolSpec[]): Array<ToolSpec & { _meta?: Record<string, unknown> }> {
  return tools.map((tool) => {
    if (tool.name !== 'search' && tool.name !== 'read_note') return tool;
    return {
      ...tool,
      _meta: MCP_APP_TOOL_META,
    };
  });
}
