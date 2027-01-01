/**
 * Dark showpiece for humans and agents on a Pennant MCP host.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const ALAN_NODE_ORIGIN = 'https://mcp.alanwoodyard.com';
const ALAN_NODE_TITLE = 'Pennant MCP: Live Engineering MCP Node';
const ALAN_NODE_DESCRIPTION = 'Public engineering notes and tools on a live MCP node. Paste the endpoint into Claude or Cursor and call it over Streamable HTTP JSON-RPC.';

export interface ShowpieceProfile {
  title: string;
  description: string;
  publisher: string;
  badge: string;
  serverKey: string;
}

const BRAND_SHOWPIECE: Record<string, ShowpieceProfile> = {
  layline: {
    title: 'Layline Digital MCP Node',
    description: 'Public product notes for Layline Digital. Agents call this node over Streamable HTTP JSON-RPC.',
    publisher: 'Layline Digital',
    badge: 'LAYLINE DIGITAL',
    serverKey: 'layline',
  },
  pennant: {
    title: 'Pennant MCP Node',
    description: 'Pennant Social and Pennant MCP plans, onboarding, and public notes.',
    publisher: 'Pennant Social',
    badge: 'PENNANT',
    serverKey: 'pennant',
  },
  bosun: {
    title: 'Bosun PKM MCP Node',
    description: 'Local-first Markdown notes for Bosun PKM. The public galley is https://galley.bosunpkm.com/.',
    publisher: 'Bosun PKM',
    badge: 'BOSUN PKM',
    serverKey: 'bosun',
  },
  outrigger: {
    title: 'Outrigger MCP Node',
    description: 'Outrigger CLI, GitHub Action, and the stdio MCP proxy.',
    publisher: 'Outrigger',
    badge: 'OUTRIGGER',
    serverKey: 'outrigger',
  },
  fixdiyai: {
    title: 'FixDIYAi.com MCP Node',
    description: 'Diagnostic and repair intake for FixDIYAi.com.',
    publisher: 'FixDIYAi.com',
    badge: 'FIXDIYAI.COM',
    serverKey: 'fixdiyai',
  },
  'ap-multitool': {
    title: 'AP-Multitool MCP Node',
    description: 'AP-Multitool v1.0.1 legal production desk. License checks use Ed25519 on the workstation.',
    publisher: 'AP-Multitool',
    badge: 'AP-MULTITOOL',
    serverKey: 'ap-multitool',
  },
};

export function showpieceProfile(origin: string, handle = ''): ShowpieceProfile | null {
  if (origin === ALAN_NODE_ORIGIN || handle === 'alanwoodyard') return null;
  const branded = BRAND_SHOWPIECE[handle];
  if (branded) return branded;
  const serverKey = /^[a-z0-9-]{1,63}$/.test(handle) ? handle : 'pennant';
  return {
    title: 'Pennant MCP',
    description: 'Public notes for this tenant, served by Layline Digital.',
    publisher: 'Layline Digital',
    badge: 'PENNANT MCP',
    serverKey,
  };
}

export function formatMonthlyUsageCard(queriesThisMonth: number): string {
  const safeCount = Number.isFinite(queriesThisMonth) && queriesThisMonth >= 0 ? Math.floor(queriesThisMonth) : 0;
  return `${safeCount} queries served this month, $0 token bill`;
}

export function renderAlanNodePage(monthlyQueries = 0): string {
  const config = JSON.stringify({
    mcpServers: {
      alanwoodyard: { url: ALAN_NODE_ORIGIN },
    },
  }, null, 2);
  const safeConfig = escapeHtml(config);
  const endpoint = escapeHtml(ALAN_NODE_ORIGIN);
  const usageCard = escapeHtml(formatMonthlyUsageCard(monthlyQueries));
  const image = `${ALAN_NODE_ORIGIN}/og-alan-mcp-1200x630.png`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${ALAN_NODE_TITLE}</title>
  <meta name="description" content="${ALAN_NODE_DESCRIPTION}" />
  <meta name="author" content="Layline Digital" />
  <meta property="og:type" content="website" />
  <meta property="og:url" content="${ALAN_NODE_ORIGIN}/" />
  <meta property="og:title" content="${ALAN_NODE_TITLE}" />
  <meta property="og:description" content="${ALAN_NODE_DESCRIPTION}" />
  <meta property="og:image" content="${image}" />
  <meta property="og:image:type" content="image/png" />
  <meta property="og:image:width" content="1200" />
  <meta property="og:image:height" content="630" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${ALAN_NODE_TITLE}" />
  <meta name="twitter:description" content="${ALAN_NODE_DESCRIPTION}" />
  <meta name="twitter:image" content="${image}" />
  <style>
    :root {
      --ground: #080B0E;
      --paper: #F5F3EC;
      --slate: #304C64;
      --teal: #26788E;
      --rust: #E2480C;
      --sans: "Inter Variable", "Segoe UI", sans-serif;
      --mono: "JetBrains Mono", Consolas, monospace;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      background: var(--ground);
      color: var(--paper);
      font-family: var(--sans);
      line-height: 1.5;
    }
    main {
      width: min(760px, calc(100% - 32px));
      margin: 0 auto;
      padding: 48px 0 64px;
      border-left: 8px solid var(--rust);
      padding-left: 28px;
    }
    .kicker {
      margin: 0 0 12px;
      color: var(--teal);
      font-family: var(--mono);
      font-size: 12px;
      letter-spacing: 0.14em;
      text-transform: uppercase;
    }
    h1 {
      margin: 0;
      font-size: clamp(32px, 5vw, 44px);
      line-height: 1.15;
      font-weight: 600;
    }
    .lede { margin: 16px 0 0; max-width: 62ch; color: var(--paper); }
    .usage-card {
      margin-top: 20px;
      padding: 12px 14px;
      border: 1px solid var(--slate);
      border-radius: 4px;
      background: var(--ground);
      color: var(--paper);
      font-family: var(--mono);
      font-size: 13px;
    }
    section { margin-top: 32px; }
    h2 {
      margin: 0 0 10px;
      font-family: var(--mono);
      font-size: 13px;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--teal);
    }
    input, pre {
      width: 100%;
      margin: 0;
      background: var(--ground);
      color: var(--paper);
      border: 1px solid var(--slate);
      border-radius: 4px;
      font-family: var(--mono);
      font-size: 14px;
    }
    input { padding: 12px 14px; }
    pre { padding: 14px; overflow: auto; }
    button {
      margin-top: 10px;
      background: var(--slate);
      color: var(--paper);
      border: 0;
      border-radius: 4px;
      font-family: var(--mono);
      font-size: 12px;
      padding: 10px 14px;
      cursor: pointer;
    }
    button:hover { background: var(--teal); }
    footer {
      margin-top: 40px;
      padding-top: 16px;
      border-top: 1px solid var(--teal);
      font-family: var(--mono);
      font-size: 12px;
    }
  </style>
</head>
<body>
  <main>
    <p class="kicker">MCP endpoint</p>
    <h1>${ALAN_NODE_TITLE}</h1>
    <p class="lede">${ALAN_NODE_DESCRIPTION}</p>
    <div class="usage-card" id="monthly-usage-card">${usageCard}</div>
    <section>
      <h2>Endpoint</h2>
      <input id="endpoint" readonly value="${endpoint}" />
      <button type="button" id="copy-endpoint">Copy endpoint</button>
    </section>
    <section>
      <h2>Claude and Cursor</h2>
      <p>Paste this snippet into the Claude or Cursor MCP config.</p>
      <pre id="mcp-config">${safeConfig}</pre>
      <button type="button" id="copy-config">Copy config</button>
    </section>
    <section>
      <h2>Sources</h2>
      <p>Public text can come from Substack, Ghost, WordPress, Medium, RSS, Atom, JSON Feed, podcast transcripts, Bluesky, Mastodon, Nostr, GitHub, Markdown, Obsidian, Evernote, Notion, an X archive, a LinkedIn archive, or YouTube captions. Audio and video files are not downloaded. GitHub waits 24 to 48 hours.</p>
    </section>
    <footer>Layline Digital</footer>
  </main>
  <script>
    function copyFrom(id, button) {
      var node = document.getElementById(id);
      var text = '';
      if (!node) return;
      text = node.value || node.textContent || '';
      function mark() {
        button.textContent = 'Copied';
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(mark);
        return;
      }
      var area = document.createElement('textarea');
      area.value = text;
      document.body.appendChild(area);
      area.select();
      document.execCommand('copy');
      area.remove();
      mark();
    }
    var endpointButton = document.getElementById('copy-endpoint');
    var configButton = document.getElementById('copy-config');
    if (endpointButton) endpointButton.addEventListener('click', function () { copyFrom('endpoint', endpointButton); });
    if (configButton) configButton.addEventListener('click', function () { copyFrom('mcp-config', configButton); });
  </script>
</body>
</html>`;
}

export function renderShowpiece(origin: string, handle = '', monthlyQueries = 0): string {
  const profile = showpieceProfile(origin, handle);
  if (!profile) return renderAlanNodePage(monthlyQueries);
  const mcp = `${origin}/mcp`;
  const usageCard = escapeHtml(formatMonthlyUsageCard(monthlyQueries));
  const claude = JSON.stringify({ mcpServers: { [profile.serverKey]: { url: mcp } } }, null, 2);
  const cursor = JSON.stringify({ mcpServers: { [profile.serverKey]: { url: mcp } } }, null, 2);
  const chatgpt = JSON.stringify({ mcp: { url: mcp } }, null, 2);
  const safeOrigin = escapeHtml(origin);
  const safeTitle = escapeHtml(profile.title);
  const safeDescription = escapeHtml(profile.description);
  const safePublisher = escapeHtml(profile.publisher);
  const safeBadge = escapeHtml(profile.badge);
  const image = `${origin}/og-image.png`;
  const safeImage = escapeHtml(image);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${safeTitle}</title>
  <meta name="description" content="${safeDescription}" />
  <meta name="author" content="${safePublisher}" />
  <meta property="og:type" content="website" />
  <meta property="og:url" content="${safeOrigin}/" />
  <meta property="og:title" content="${safeTitle}" />
  <meta property="og:description" content="${safeDescription}" />
  <meta property="og:image" content="${safeImage}" />
  <meta property="og:image:type" content="image/png" />
  <meta property="og:image:width" content="1200" />
  <meta property="og:image:height" content="630" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${safeTitle}" />
  <meta name="twitter:description" content="${safeDescription}" />
  <meta name="twitter:image" content="${safeImage}" />
  <link rel="manifest" href="/manifest.webmanifest" />
  <style>
    :root {
      --bg: #0b0d11;
      --card: #131720;
      --border: #222938;
      --border-bright: #384257;
      --accent: #e0562d;
      --accent-glow: rgba(224, 86, 45, 0.4);
      --green: #2cee88;
      --text-main: #f1f5f9;
      --text-sub: #94a3b8;
      --mono: 'JetBrains Mono', monospace;
      --plex: 'IBM Plex Mono', monospace;
      --sans: 'Inter', sans-serif;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background: var(--bg);
      color: var(--text-main);
      font-family: var(--sans);
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      align-items: center;
      line-height: 1.6;
    }
    header {
      width: 100%;
      max-width: 1100px;
      padding: 24px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      border-bottom: 1px solid var(--border);
    }
    .brand { display: flex; align-items: center; gap: 12px; text-decoration: none; color: #fff; }
    .flag { width: 20px; height: 20px; background: var(--accent); clip-path: polygon(0 0, 100% 50%, 0 100%, 25% 50%); }
    .brand-title { font-family: var(--mono); font-weight: 800; letter-spacing: 0.12em; font-size: 15px; }
    .badge { font-family: var(--mono); font-size: 10px; background: #181d28; border: 1px solid var(--border); padding: 3px 8px; border-radius: 2px; color: var(--text-sub); }
    .hero { width: 100%; max-width: 900px; padding: 64px 24px 24px; text-align: center; }
    h1 { font-family: var(--mono); font-size: clamp(32px, 5vw, 48px); font-weight: 800; letter-spacing: -0.02em; line-height: 1.15; }
    .subtitle { font-size: 17px; color: var(--text-sub); max-width: 680px; margin: 16px auto 0; }
    .usage-card {
      display: inline-block;
      margin: 18px auto 0;
      padding: 10px 16px;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 4px;
      color: var(--green);
      font-family: var(--plex);
      font-size: 12px;
      font-weight: 700;
    }
    .sync-card {
      margin: 10px auto 0;
      font-family: var(--plex);
      font-size: 12px;
      color: var(--text-sub);
    }
    .tablist { display: flex; gap: 4px; border-bottom: 1px solid var(--border); overflow-x: auto; }
    .tablist [role="tab"] { position: relative; flex: none; background: transparent; border: 0; color: var(--text-sub); font-family: var(--plex); font-size: 12px; font-weight: 700; padding: 10px 14px; cursor: pointer; }
    .tablist [role="tab"][aria-selected="true"] { color: #fff; }
    .tablist [role="tab"][aria-selected="true"]::after { content: ""; position: absolute; inset: auto 0 0; border-block-end: 3px solid var(--accent); }
    .tab-panel-inner { padding-top: 12px; display: flex; flex-direction: column; gap: 10px; }
    .dev-details { width: 100%; max-width: 1000px; padding: 0 24px 24px; }
    .dev-details details { background: var(--card); border: 1px solid var(--border); border-radius: 4px; padding: 18px 24px; }
    .dev-details summary { font-family: var(--mono); font-size: 13px; font-weight: 700; color: #fff; cursor: pointer; }
    .dev-details .dev-body { margin-top: 12px; display: flex; flex-direction: column; gap: 10px; font-size: 13px; color: var(--text-sub); }
    .grid { width: 100%; max-width: 1000px; padding: 24px 24px 40px; display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 18px; }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 4px; padding: 24px; display: flex; flex-direction: column; gap: 10px; }
    .card-title { font-family: var(--mono); font-size: 14px; font-weight: 700; color: #fff; }
    .card-p { font-size: 13.5px; color: var(--text-sub); }
    pre { font-family: var(--plex); font-size: 12px; background: #0b0d11; border: 1px solid var(--border); padding: 12px; overflow: auto; color: var(--text-main); }
    button, .btn-secondary {
      background: var(--card);
      border: 1px solid var(--border-bright);
      color: var(--text-main);
      font-family: var(--plex);
      font-size: 12px;
      font-weight: 700;
      padding: 10px 14px;
      border-radius: 3px;
      cursor: pointer;
    }
    input, textarea {
      background: #0b0d11;
      border: 1px solid var(--border);
      color: var(--text-main);
      font-family: var(--plex);
      font-size: 12px;
      padding: 10px;
      width: 100%;
    }
    footer { width: 100%; border-top: 1px solid var(--border); padding: 30px 24px; display: flex; justify-content: space-between; max-width: 1100px; font-family: var(--plex); font-size: 11px; color: var(--text-sub); }
    a { color: var(--green); }
  </style>
</head>
<body>
  <header>
    <a class="brand" href="${safeOrigin}/">
      <div class="flag"></div>
      <div class="brand-title">${safeBadge}</div>
      <span class="badge">${safePublisher}</span>
    </a>
  </header>
  <section class="hero">
    <h1>${safeTitle}</h1>
    <p class="subtitle">${safeDescription}</p>
    <div class="usage-card" id="monthly-usage-card">${usageCard}</div>
    <div class="sync-card" id="sync-status">Auto-reindex: checking sync status...</div>
  </section>
  <section class="grid">
    <article class="card" style="grid-column: 1 / -1;">
      <div class="card-title">// CONNECT YOUR AI TOOL</div>
      <div class="tablist" role="tablist" aria-label="Client setup">
        <button type="button" role="tab" id="tab-claude" aria-selected="true" tabindex="0">Claude</button>
        <button type="button" role="tab" id="tab-chatgpt" aria-selected="false" tabindex="-1">ChatGPT</button>
        <button type="button" role="tab" id="tab-cursor" aria-selected="false" tabindex="-1">Cursor</button>
        <button type="button" role="tab" id="tab-generic" aria-selected="false" tabindex="-1">Generic MCP URL</button>
      </div>
      <div role="tabpanel" id="panel-claude" aria-labelledby="tab-claude">
        <div class="tab-panel-inner">
          <p class="card-p">1. Paste this JSON into your Claude MCP config. 2. Restart Claude to search this node.</p>
          <pre id="cfg-claude">${escapeHtml(claude)}</pre>
          <button type="button" id="copy-claude">Copy Claude JSON</button>
        </div>
      </div>
      <div role="tabpanel" id="panel-chatgpt" aria-labelledby="tab-chatgpt" hidden>
        <div class="tab-panel-inner">
          <p class="card-p">1. Open ChatGPT Connectors or Developer Mode. 2. Point ChatGPT at this MCP URL.</p>
          <pre id="cfg-chatgpt">${escapeHtml(chatgpt)}</pre>
          <button type="button" id="copy-chatgpt">Copy ChatGPT JSON</button>
        </div>
      </div>
      <div role="tabpanel" id="panel-cursor" aria-labelledby="tab-cursor" hidden>
        <div class="tab-panel-inner">
          <p class="card-p">1. Open Cursor MCP settings. 2. Paste this JSON and reload.</p>
          <pre id="cfg-cursor">${escapeHtml(cursor)}</pre>
          <button type="button" id="copy-cursor">Copy Cursor JSON</button>
        </div>
      </div>
      <div role="tabpanel" id="panel-generic" aria-labelledby="tab-generic" hidden>
        <div class="tab-panel-inner">
          <p class="card-p">1. Open any Streamable HTTP MCP client. 2. Paste this endpoint URL.</p>
          <pre id="cfg-generic">${escapeHtml(mcp)}</pre>
          <button type="button" id="copy-generic">Copy MCP URL</button>
        </div>
      </div>
    </article>
    <article class="card" id="mobile-intake">
      <div class="card-title">// PHONE INTAKE</div>
      <p class="card-p">Save a URL, short note, Markdown snippet, or small text file to this node. Requires your ingest token.</p>
      <form id="intake-form">
        <input id="intake-token" name="token" type="password" autocomplete="current-password" placeholder="Ingest bearer token" />
        <input id="intake-title" name="title" placeholder="Title (optional)" />
        <input id="intake-url" name="url" type="url" placeholder="https://example.com/article (optional)" />
        <textarea id="intake-note" name="note" rows="3" placeholder="Short note or Markdown (optional)"></textarea>
        <input id="intake-file" name="file" type="file" accept=".md,.txt,.json,text/plain,text/markdown" />
        <button type="submit">Index to node</button>
      </form>
      <pre id="intake-out"></pre>
    </article>
    <article class="card">
      <div class="card-title">// IOS SHORTCUT &amp; PWA</div>
      <p class="card-p">iOS Shortcut ("Send to My MCP"): POST to <code>${escapeHtml(mcp.replace(/\/mcp$/, '/ingest'))}</code> with header <code>Authorization: Bearer &lt;INGEST_TOKEN&gt;</code> and JSON <code>{"url":"...","note":"..."}</code>.</p>
      <p class="card-p">Android PWA: install this page from Chrome to share links straight to <code>/intake</code>.</p>
    </article>
    <article class="card">
      <div class="card-title">// TOOL TESTER</div>
      <p class="card-p">Runs a JSON-RPC tools/call against this host.</p>
      <form id="rpc-form">
        <input id="rpc-tool" name="tool" value="start_here" />
        <textarea id="rpc-args" rows="4">{}</textarea>
        <button type="submit">Run tool</button>
      </form>
      <pre id="rpc-out"></pre>
    </article>
    <article class="card">
      <div class="card-title">// SOURCES</div>
      <p class="card-p">Public HTTPS only. The stream stops at 5 MB. The timer stops at 5 seconds. Three failed fetches pause that source. Audio and video files are not downloaded. Search, teasers, and ingestion do not call a model.</p>
      <p class="card-p">Substack, Ghost, WordPress, Medium, RSS, Atom, JSON Feed, podcast transcripts, Bluesky, Mastodon, Nostr, GitHub with a 24 to 48 hour delay, Markdown and Obsidian vaults, Evernote .enex, Notion export, X archive, LinkedIn archive, and YouTube captions.</p>
      <p class="card-p">Each source reports a status, a note count, and a skip or pause reason. Start at ${safeOrigin}/</p>
    </article>
    <article class="card">
      <div class="card-title">// WAITLIST</div>
      <p class="card-p">Leave an email for release notes from Layline Digital.</p>
      <form id="waitlist-form">
        <input id="waitlist-email" name="email" type="email" autocomplete="email" placeholder="you@domain.com" />
        <input id="waitlist-company" name="company" tabindex="-1" autocomplete="off" aria-hidden="true" style="display:none" />
        <button type="submit">Join waitlist</button>
      </form>
      <pre id="waitlist-out"></pre>
    </article>
    <article class="card">
      <div class="card-title">// LEAVE A NOTE</div>
      <p class="card-p">Sends leave_note on this node. A free note needs a pairing code.</p>
      <form id="leave-form">
        <input id="leave-author" name="author" value="Reader" />
        <textarea id="leave-body" rows="3" placeholder="Note for the creator"></textarea>
        <input id="leave-code" name="pairingCode" placeholder="Pairing code" />
        <button type="submit">Leave note</button>
      </form>
      <pre id="leave-out"></pre>
    </article>
  </section>
  <section class="dev-details">
    <details>
      <summary>How it works / For developers</summary>
      <div class="dev-body">
        <p>Isolated Cloudflare Durable Object with SQLite FTS5 search, RFC 8785 canonical JSON receipts, and Streamable HTTP JSON-RPC at <code>${escapeHtml(mcp)}</code>.</p>
        <pre>Tools: start_here, search, read_excerpt, leave_note</pre>
      </div>
    </details>
  </section>
  <footer>
    <div>${safePublisher} &copy; 2026 // MIT License</div>
    <div><a href="${safeOrigin}/.well-known/mcp.json">mcp.json</a></div>
  </footer>
  <script>
    function byId(id) {
      return document.getElementById(id);
    }
    function writeOut(id, text) {
      var node = byId(id);
      if (node) node.textContent = text;
    }
    function copyText(id, button) {
      var node = byId(id);
      var text = node ? (node.textContent || '') : '';
      function mark() {
        if (!button) return;
        button.setAttribute('data-copied', '1');
        button.textContent = 'Copied';
      }
      function fallback() {
        var area = document.createElement('textarea');
        area.value = text;
        document.body.appendChild(area);
        area.select();
        try { document.execCommand('copy'); } catch (err) { mark(); }
        area.remove();
        mark();
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(mark).catch(fallback);
        return;
      }
      fallback();
    }
    function bindClick(id, fn) {
      var node = byId(id);
      if (node) node.addEventListener('click', fn);
    }
    function postJson(url, payload) {
      return fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'accept': 'application/json' },
        body: JSON.stringify(payload)
      }).then(function (res) { return res.text(); });
    }
    bindClick('copy-claude', function (event) { copyText('cfg-claude', event.currentTarget); });
    bindClick('copy-cursor', function (event) { copyText('cfg-cursor', event.currentTarget); });
    bindClick('copy-chatgpt', function (event) { copyText('cfg-chatgpt', event.currentTarget); });
    bindClick('copy-generic', function (event) { copyText('cfg-generic', event.currentTarget); });
    var tabs = Array.prototype.slice.call(document.querySelectorAll('[role="tab"]'));
    function selectTab(nextTab, moveFocus) {
      tabs.forEach(function (tab) {
        var active = tab === nextTab;
        tab.setAttribute('aria-selected', active ? 'true' : 'false');
        tab.setAttribute('tabindex', active ? '0' : '-1');
        var panel = document.querySelector('[aria-labelledby="' + tab.id + '"]');
        if (panel) panel.hidden = !active;
      });
      if (moveFocus) nextTab.focus();
    }
    tabs.forEach(function (tab, index) {
      tab.addEventListener('click', function () { selectTab(tab, false); });
      tab.addEventListener('keydown', function (event) {
        if (event.key === 'ArrowRight') {
          event.preventDefault();
          selectTab(tabs[(index + 1) % tabs.length], true);
        } else if (event.key === 'ArrowLeft') {
          event.preventDefault();
          selectTab(tabs[(index - 1 + tabs.length) % tabs.length], true);
        }
      });
    });
    if (typeof URLSearchParams !== 'undefined') {
      var qp = new URLSearchParams(window.location.search);
      if (qp.get('title') && byId('intake-title')) byId('intake-title').value = qp.get('title');
      if (qp.get('url') && byId('intake-url')) byId('intake-url').value = qp.get('url');
      if (qp.get('text') && byId('intake-note')) byId('intake-note').value = qp.get('text');
    }
    fetch('/api/status').then(function (r) { return r.json(); }).then(function (s) {
      var node = byId('sync-status');
      if (!node || !s || !s.ok) return;
      var list = Array.isArray(s.sources) ? s.sources : [];
      if (!list.length) {
        node.textContent = 'Auto-reindex: no scheduled sources yet';
        return;
      }
      var latest = list.map(function (item) { return item.last_sync_at || ''; }).sort().pop() || '';
      node.textContent = latest ? ('Last synced: ' + latest + ' (' + list.length + ' sources)') : ('Auto-reindex active (' + list.length + ' sources)');
    }).catch(function () {});
    var intakeForm = byId('intake-form');
    if (intakeForm) intakeForm.addEventListener('submit', function (event) {
      event.preventDefault();
      var token = (byId('intake-token') && byId('intake-token').value || '').trim();
      var title = (byId('intake-title') && byId('intake-title').value || '').trim();
      var urlVal = (byId('intake-url') && byId('intake-url').value || '').trim();
      var noteVal = (byId('intake-note') && byId('intake-note').value || '').trim();
      var fileInput = byId('intake-file');
      var file = fileInput && fileInput.files && fileInput.files[0];
      function send(extraText, extraName) {
        var body = { title: title || extraName || undefined, url: urlVal || undefined, note: noteVal || extraText || undefined };
        fetch('/ingest', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'accept': 'application/json', 'authorization': 'Bearer ' + token },
          body: JSON.stringify(body)
        }).then(function (res) {
          return res.json().then(function (data) { return { status: res.status, data: data }; });
        }).then(function (res) {
          if (res.status >= 400 || !res.data.ok) {
            writeOut('intake-out', 'Error (' + res.status + '): ' + (res.data.error || 'intake failed'));
            return;
          }
          writeOut('intake-out', 'Indexed ' + (res.data.chunkCount || 0) + ' chunk(s). Status: ' + (res.data.status || 'indexed'));
        }).catch(function () {
          writeOut('intake-out', 'Intake request failed.');
        });
      }
      if (file) {
        var reader = new FileReader();
        reader.onload = function () { send(String(reader.result || ''), file.name); };
        reader.onerror = function () { writeOut('intake-out', 'Could not read file.'); };
        reader.readAsText(file);
        return;
      }
      send('', '');
    });
    var rpcForm = byId('rpc-form');
    if (rpcForm) rpcForm.addEventListener('submit', function (event) {
      event.preventDefault();
      var toolNode = byId('rpc-tool');
      var argsNode = byId('rpc-args');
      var tool = toolNode ? toolNode.value : 'start_here';
      var args = {};
      try { args = JSON.parse((argsNode && argsNode.value) || '{}'); }
      catch (err) {
        writeOut('rpc-out', 'Arguments must be JSON.');
        return;
      }
      postJson('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } })
        .then(function (text) { writeOut('rpc-out', text); })
        .catch(function () { writeOut('rpc-out', 'The tool call did not complete.'); });
    });
    var waitlistForm = byId('waitlist-form');
    if (waitlistForm) waitlistForm.addEventListener('submit', function (event) {
      event.preventDefault();
      var emailNode = byId('waitlist-email');
      var companyNode = byId('waitlist-company');
      var email = emailNode ? emailNode.value.trim() : '';
      var company = companyNode ? companyNode.value : '';
      postJson('/api/waitlist', { email: email, company: company })
        .then(function (text) { writeOut('waitlist-out', text); })
        .catch(function () { writeOut('waitlist-out', 'The waitlist is not available right now. Try again later.'); });
    });
    var leaveForm = byId('leave-form');
    if (leaveForm) leaveForm.addEventListener('submit', function (event) {
      event.preventDefault();
      var authorNode = byId('leave-author');
      var bodyNode = byId('leave-body');
      var codeNode = byId('leave-code');
      postJson('/mcp', {
        jsonrpc: '2.0',
        id: 'leave',
        method: 'tools/call',
        params: {
          name: 'leave_note',
          arguments: {
            author: authorNode ? authorNode.value : 'Reader',
            body: bodyNode ? bodyNode.value : '',
            pairingCode: codeNode ? codeNode.value : ''
          }
        }
      }).then(function (text) { writeOut('leave-out', text); })
        .catch(function () { writeOut('leave-out', 'The note was not sent.'); });
    });
  </script>
</body>
</html>`;
}

export function renderMcpJson(origin: string, handle = ''): string {
  const profile = handle ? BRAND_SHOWPIECE[handle] : undefined;
  const serverKey = profile ? profile.serverKey : (/^[a-z0-9-]{1,63}$/.test(handle) ? handle : 'pennant');
  return JSON.stringify({
    $schema: 'https://registry.modelcontextprotocol.io/schemas/server-card.json',
    name: profile ? `com.laylinedigital/${profile.serverKey}` : 'com.laylinedigital/pennant',
    title: profile ? profile.title : 'Pennant MCP',
    description: profile ? profile.description : 'Public notes for this tenant, served by Layline Digital.',
    version: '0.4.0',
    protocolVersion: '2026-07-28',
    transport: { type: 'streamable-http', url: `${origin}/mcp` },
    remotes: [{ type: 'streamable-http', url: `${origin}/mcp` }],
    capabilities: { tools: true, resources: true },
    extensions: {
      'io.modelcontextprotocol/ui': {
        version: 'sep-1865',
        resourceUri: `ui://pennant/${serverKey}/citation-card`,
      },
    },
    skills: [
      {
        name: 'pennant-mcp',
        path: '/SKILL.md',
        uri: `pennant://${serverKey}/SKILL.md`,
        disclosure: 'progressive',
        levels: ['metadata', 'instructions', 'references'],
      },
    ],
    registry: 'registry.modelcontextprotocol.io',
  }, null, 2);
}

export interface CitationCardData {
  title: string;
  source: string;
  offset: string;
  sha256: string;
  excerpt: string;
  url?: string;
}

export function formatCitationPlainText(citation: CitationCardData): string {
  const lines = [
    `Title: ${citation.title}`,
    `Source: ${citation.source}`,
    `Offset: ${citation.offset}`,
    `SHA-256: ${citation.sha256}`,
    `Excerpt: ${citation.excerpt}`,
  ];
  if (citation.url) lines.push(`URL: ${citation.url}`);
  return lines.join('\n');
}

export function renderCitationCardHtml(origin = '', handle = ''): string {
  const profile = showpieceProfile(origin, handle);
  const publisher = escapeHtml(profile ? profile.publisher : 'Layline Digital');
  const serverKey = profile ? profile.serverKey : (/^[a-z0-9-]{1,63}$/.test(handle) ? handle : 'pennant');
  const defaultCitation: CitationCardData = {
    title: profile ? profile.title : ALAN_NODE_TITLE,
    source: `pennant://${serverKey}/notes`,
    offset: 'line 1',
    sha256: '0000000000000000000000000000000000000000000000000000000000000000',
    excerpt: 'Select a note or search result to inspect its cited excerpt, source path, offset, and SHA-256 hash.',
    url: origin ? `${origin}/mcp` : undefined,
  };
  const fallbackText = escapeHtml(formatCitationPlainText(defaultCitation));
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';" />
  <title>Pennant MCP Citation Card</title>
  <style>
    :root {
      --ground: #080B0E;
      --paper: #F5F3EC;
      --slate: #304C64;
      --teal: #26788E;
      --rust: #E2480C;
      --sans: "Inter Variable", "Segoe UI", sans-serif;
      --mono: "JetBrains Mono", Consolas, monospace;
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
      <div class="meta-row"><strong>Link:</strong> <a id="cit-url" href="${escapeHtml(defaultCitation.url || '#')}">${escapeHtml(defaultCitation.url || 'none')}</a></div>
    </div>
    <blockquote id="cit-excerpt">${escapeHtml(defaultCitation.excerpt)}</blockquote>
    <details>
      <summary>Plain-text fallback</summary>
      <pre class="fallback" id="cit-fallback">${fallbackText}</pre>
    </details>
    <p class="kicker">${publisher}</p>
  </article>
  <script>
    (function () {
      function byId(id) { return document.getElementById(id); }
      function setText(id, value) {
        var node = byId(id);
        if (node) node.textContent = String(value || '');
      }
      function safeUrl(value) {
        var text = String(value || '').trim();
        return /^https?:\\/\\//i.test(text) ? text : '#';
      }
      function applyCitation(data) {
        if (!data || typeof data !== 'object') return;
        var title = String(data.title || 'Untitled note');
        var source = String(data.source || 'pennant://notes');
        var offset = String(data.offset || 'line 1');
        var sha256 = String(data.sha256 || '');
        var excerpt = String(data.excerpt || data.teaser || '');
        var url = data.url ? safeUrl(data.url) : '';
        setText('cit-title', title);
        setText('cit-source', source);
        setText('cit-offset', offset);
        setText('cit-sha256', sha256);
        setText('cit-excerpt', excerpt);
        var link = byId('cit-url');
        if (link) {
          link.href = url || '#';
          link.textContent = url || 'none';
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
          var payload = msg.params.structuredContent || msg.params;
          applyCitation(payload);
        } else if (msg.title || msg.excerpt || msg.source) {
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

export function renderSkillMd(origin: string, handle = ''): string {
  const profile = showpieceProfile(origin, handle);
  const title = profile ? profile.title : ALAN_NODE_TITLE;
  const description = profile ? profile.description : ALAN_NODE_DESCRIPTION;
  const serverKey = profile ? profile.serverKey : (/^[a-z0-9-]{1,63}$/.test(handle) ? handle : 'pennant');
  return [
    '---',
    'name: pennant-mcp',
    `title: ${title}`,
    `description: ${description}`,
    'version: 0.4.0',
    'protocol: 2026-07-28',
    'disclosure: progressive',
    `endpoint: ${origin}/mcp`,
    `citation_ui: ui://pennant/${serverKey}/citation-card`,
    '---',
    '',
    `# ${title}`,
    '',
    description,
    '',
    '## Progressive Disclosure',
    '',
    '- Level 1: Read the frontmatter metadata above for endpoint, protocol, and citation UI URI.',
    '- Level 2: Call `start_here` or `search` over Streamable HTTP JSON-RPC to list or query public cards.',
    '- Level 3: Call `read_note` or `resources/read` on a note URI only when full text is needed.',
    '',
    '## Tools and Resources',
    '',
    `- Streamable HTTP endpoint: ${origin}/mcp`,
    `- Citation card UI resource: ui://pennant/${serverKey}/citation-card`,
    `- Skill resource: pennant://${serverKey}/SKILL.md`,
  ].join('\n');
}

export function renderLlmsTxt(origin: string, tools: { name: string; description: string }[], handle = ''): string {
  const personal = origin === ALAN_NODE_ORIGIN || handle === 'alanwoodyard';
  const profile = personal ? null : showpieceProfile(origin, handle);
  const title = profile ? profile.title : ALAN_NODE_TITLE;
  const description = profile ? profile.description : ALAN_NODE_DESCRIPTION;
  const author = profile ? profile.publisher : 'Layline Digital';
  const lines = [
    `# ${title}`,
    `> ${description}`,
    '',
    'Format: askmyclanker/0.1',
    'Registry: registry.modelcontextprotocol.io',
    `Server: ${origin}/mcp`,
    '',
    '## Tools',
    ...tools.map((tool) => `- ${tool.name}: ${tool.description}`),
    '',
    `Author: ${author}`,
  ];
  return lines.join('\n');
}
