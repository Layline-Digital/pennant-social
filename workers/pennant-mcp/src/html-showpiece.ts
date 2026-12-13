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

export function renderShowpiece(origin: string): string {
  const mcp = `${origin}/mcp`;
  const claude = JSON.stringify({ mcpServers: { pennant: { url: mcp } } }, null, 2);
  const cursor = JSON.stringify({ mcpServers: { pennant: { url: mcp } } }, null, 2);
  const chatgpt = JSON.stringify({ mcp: { url: mcp } }, null, 2);
  const safeOrigin = escapeHtml(origin);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Pennant MCP</title>
  <meta name="description" content="For Humans + For Agents. Pennant MCP by Layline Digital." />
  <meta name="author" content="Alan Woodyard" />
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
      <div class="brand-title">PENNANT MCP</div>
      <span class="badge">LAYLINE DIGITAL</span>
    </a>
  </header>
  <section class="hero">
    <h1>For Humans + For Agents</h1>
    <p class="subtitle">Humans read the notes. Agents call the same node over Streamable HTTP JSON-RPC. Author: Alan Woodyard.</p>
  </section>
  <section class="grid">
    <article class="card">
      <div class="card-title">// CLAUDE</div>
      <p class="card-p">One click copies the JSON config.</p>
      <pre id="cfg-claude">${escapeHtml(claude)}</pre>
      <button type="button" id="copy-claude">Copy Claude JSON</button>
    </article>
    <article class="card">
      <div class="card-title">// CURSOR</div>
      <p class="card-p">Same URL, Cursor mcpServers shape.</p>
      <pre id="cfg-cursor">${escapeHtml(cursor)}</pre>
      <button type="button" id="copy-cursor">Copy Cursor JSON</button>
    </article>
    <article class="card">
      <div class="card-title">// CHATGPT</div>
      <p class="card-p">Point ChatGPT at this MCP URL.</p>
      <pre id="cfg-chatgpt">${escapeHtml(chatgpt)}</pre>
      <button type="button" id="copy-chatgpt">Copy ChatGPT JSON</button>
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
  </section>
  <footer>
    <div>Layline Digital &copy; 2026 // MIT License</div>
    <div><a href="${safeOrigin}/.well-known/mcp.json">mcp.json</a></div>
  </footer>
  <script>
    async function copyText(id) {
      var node = document.getElementById(id);
      if (!node) return;
      await navigator.clipboard.writeText(node.textContent || '');
    }
    document.getElementById('copy-claude').addEventListener('click', function () { copyText('cfg-claude'); });
    document.getElementById('copy-cursor').addEventListener('click', function () { copyText('cfg-cursor'); });
    document.getElementById('copy-chatgpt').addEventListener('click', function () { copyText('cfg-chatgpt'); });
    document.getElementById('rpc-form').addEventListener('submit', async function (event) {
      event.preventDefault();
      var tool = document.getElementById('rpc-tool').value;
      var args = {};
      try { args = JSON.parse(document.getElementById('rpc-args').value || '{}'); } catch (err) { args = {}; }
      var res = await fetch('/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'accept': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } })
      });
      document.getElementById('rpc-out').textContent = await res.text();
    });
  </script>
</body>
</html>`;
}

export function renderMcpJson(origin: string): string {
  return JSON.stringify({
    $schema: 'https://registry.modelcontextprotocol.io/schemas/server-card.json',
    name: 'com.laylinedigital/pennant',
    title: 'Pennant MCP',
    description: 'Public notes for this tenant, served by Layline Digital.',
    version: '0.1.0',
    transport: { type: 'streamable-http', url: `${origin}/mcp` },
    remotes: [{ type: 'streamable-http', url: `${origin}/mcp` }],
    capabilities: { tools: true, resources: true },
    registry: 'registry.modelcontextprotocol.io',
  }, null, 2);
}

export function renderLlmsTxt(origin: string, tools: { name: string; description: string }[]): string {
  const lines = [
    '# Pennant MCP',
    '> Public notes for this tenant, served by Layline Digital.',
    '',
    'Format: askmyclanker/0.1',
    'Registry: registry.modelcontextprotocol.io',
    `Server: ${origin}/mcp`,
    '',
    '## Tools',
    ...tools.map((tool) => `- ${tool.name}: ${tool.description}`),
    '',
    `Author: Alan Woodyard`,
  ];
  return lines.join('\n');
}
