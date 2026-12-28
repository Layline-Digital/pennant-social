/**
 * Morning fix pass: waitlist mail, queue ownership, daemon protocol sends,
 * and Hoist Matrix UI plus QR export.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { SessionVault } from '../packages/core/src/crypto/session-vault.ts';
import {
  BroadcastDaemon,
  normalizeBroadcastTargets,
} from '../packages/core/src/queue/broadcast-daemon.ts';
import { handleFetch, type McpEnv } from '../workers/pennant-mcp/src/index.ts';
import { resolveQueuePollOwner } from '../pennant-launcher.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BANNED = [
  ['del', 've'],
  ['fos', 'ter'],
  ['lever', 'age'],
  ['rob', 'ust'],
  ['seam', 'less'],
  ['cutting', '-edge'],
  ['next', '-gen'],
  ['emp', 'ower'],
  ['un', 'lock'],
  ['stream', 'line'],
  ['util', 'ize'],
  ['syn', 'ergy'],
  ['para', 'digm'],
  ['hol', 'istic'],
  ['game', '-changer'],
  ['elev', 'ate'],
  ['har', 'ness'],
  ['important', 'ly'],
  ['ground', 'breaking'],
  ['transform', 'ative'],
].map((parts) => parts.join(''));

function read(rel: string): string {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function assertPlain(text: string, label: string): void {
  assert.strictEqual(text.includes('\u2014'), false, `${label} contains an em dash`);
  assert.strictEqual(/\([^()\n]*\(/.test(text), false, `${label} has stacked parentheticals`);
  assert.strictEqual(/\)[ \t]*\(/.test(text), false, `${label} has stacked parentheticals`);
  for (const word of BANNED) {
    const pattern = new RegExp(`\\b${word.replace(/-/g, '\\-')}\\b`, 'i');
    assert.strictEqual(pattern.test(text), false, `${label} contains banned word ${word}`);
  }
}

function sliceBetween(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  const to = text.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `missing markers ${start}`);
  return text.slice(from, to + end.length);
}

class MemoryKv {
  readonly rows = new Map<string, string>();
  async get(key: string): Promise<string | null> {
    return this.rows.has(key) ? this.rows.get(key) || null : null;
  }
  async put(key: string, value: string): Promise<void> {
    this.rows.set(key, value);
  }
}

function mcpEnv(extra: Partial<McpEnv> = {}): McpEnv {
  return {
    TENANT_NODE: {
      idFromName(name: string) { return { name, toString: () => name }; },
      get() {
        return { fetch: async () => new Response('unused', { status: 500 }) };
      },
    },
    MCP_BACKUPS: { async put() { return undefined; } },
    MCP_EDGE_QUOTA: new MemoryKv(),
    ...extra,
  } as McpEnv;
}

async function postWaitlist(env: McpEnv, email: string): Promise<Response> {
  return handleFetch(new Request('https://mcp.alanwoodyard.com/api/waitlist', {
    method: 'POST',
    headers: {
      host: 'mcp.alanwoodyard.com',
      'content-type': 'application/json',
      'cf-connecting-ip': '203.0.113.200',
    },
    body: JSON.stringify({ email }),
  }), env);
}

async function main(): Promise<void> {
  const stringTargets = normalizeBroadcastTargets({
    account: 'alice.bsky.social',
    message: 'queued from the deck',
    targets: ['bluesky', 'mastodon', 'nostr', 'matrix'],
  });
  assert.strictEqual(stringTargets.length, 4);
  assert.deepStrictEqual(stringTargets.map((row) => row.protocol), ['bluesky', 'mastodon', 'nostr', 'matrix']);
  assert.ok(stringTargets.every((row) => row.profileId === 'alice.bsky.social'));
  assert.ok(stringTargets.every((row) => row.text === 'queued from the deck'));

  const objectTargets = normalizeBroadcastTargets({
    account: 'fallback.account',
    message: 'fallback text',
    targets: [
      { protocol: 'atproto', text: 'object text' },
      { bus: 'activitypub', profileId: 'bob@social.example' },
    ],
  });
  assert.strictEqual(objectTargets[0].protocol, 'bluesky');
  assert.strictEqual(objectTargets[0].profileId, 'fallback.account');
  assert.strictEqual(objectTargets[0].text, 'object text');
  assert.strictEqual(objectTargets[1].protocol, 'mastodon');
  assert.strictEqual(objectTargets[1].profileId, 'bob@social.example');
  assert.strictEqual(objectTargets[1].text, 'fallback text');

  const db = new Database(':memory:');
  const vault = new SessionVault();
  vault.registerProfile({
    profileId: 'alice.bsky.social',
    atproto: {
      handle: 'alice.bsky.social',
      password: 'app-pass-test',
      pdsUrl: 'https://bsky.social',
    },
  });
  vault.registerProfile({
    profileId: 'nostr-empty',
    nostr: {
      nsec: 'nsec1vl029mgpspedva04g90vltkh6fvh240eqtv9xxl2x2z82wm2tshq3ng093',
      relays: [],
    },
  });
  vault.registerProfile({
    profileId: 'nostr-live',
    nostr: {
      nsec: 'nsec1vl029mgpspedva04g90vltkh6fvh240eqtv9xxl2x2z82wm2tshq3ng093',
      relays: ['wss://relay.example'],
    },
  });

  const sessionCalls: string[] = [];
  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    sessionCalls.push(url);
    if (url.includes('/xrpc/com.atproto.server.createSession')) {
      const body = JSON.parse(String(init?.body || '{}')) as { identifier?: string; password?: string };
      assert.strictEqual(body.identifier, 'alice.bsky.social');
      assert.strictEqual(body.password, 'app-pass-test');
      assert.strictEqual(String(init?.headers && (init.headers as Record<string, string>).Authorization || ''), '');
      return new Response(JSON.stringify({
        accessJwt: 'session-jwt',
        did: 'did:plc:alice123',
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.includes('/xrpc/com.atproto.repo.createRecord')) {
      const auth = String((init?.headers as Record<string, string>)?.Authorization || '');
      assert.strictEqual(auth, 'Bearer session-jwt');
      assert.strictEqual(auth.includes('app-pass-test'), false);
      return new Response(JSON.stringify({ uri: 'at://did:plc:alice123/app.bsky.feed.post/3kabc' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ error: 'unexpected' }), { status: 404 });
  };

  const daemon = new BroadcastDaemon({
    db,
    sessionVault: vault,
    fetchImpl: mockFetch,
    publishNostrImpl: async () => ({ relay: 'wss://relay.example', ok: false, message: 'rejected' }),
  });

  const uiJob = daemon.enqueueBroadcast({
    account: 'alice.bsky.social',
    message: 'hello from schedule',
    targets: ['bluesky'],
  } as unknown as { targets: Array<{ profileId: string; protocol: 'bluesky'; text: string }> });
  const uiResult = await daemon.dispatchJob(uiJob);
  assert.strictEqual(uiResult.finalStatus, 'dispatched');
  assert.ok(sessionCalls.some((url) => url.includes('/xrpc/com.atproto.server.createSession')));
  assert.ok(sessionCalls.some((url) => url.includes('/xrpc/com.atproto.repo.createRecord')));

  const emptyRelayJob = daemon.enqueueBroadcast({
    targets: [{ profileId: 'nostr-empty', protocol: 'nostr', text: 'no relays' }],
  });
  const emptyRelay = await daemon.dispatchJob(emptyRelayJob);
  assert.strictEqual(emptyRelay.results[0].statusCode, 502);
  assert.ok(String(emptyRelay.results[0].error).includes('No Nostr relays configured'));

  const rejectedJob = daemon.enqueueBroadcast({
    targets: [{ profileId: 'nostr-live', protocol: 'nostr', text: 'relay reject' }],
  });
  const rejected = await daemon.dispatchJob(rejectedJob);
  assert.strictEqual(rejected.results[0].statusCode, 502);
  assert.ok(String(rejected.results[0].error).includes('No configured Nostr relay accepted'));

  daemon.close();
  db.close();

  assert.strictEqual(resolveQueuePollOwner(true), 'broadcast-daemon');
  assert.strictEqual(resolveQueuePollOwner(false), 'launcher-scheduler');
  const launcher = read('pennant-launcher.js');
  assert.ok(launcher.includes("resolveQueuePollOwner(Boolean(broadcastDaemon))"));
  assert.ok(launcher.includes("pollOwner === 'launcher-scheduler'"));
  assert.ok(launcher.includes('broadcastDaemon.start()'));

  const pages = [
    read('apps/hoist-web/index.html'),
    read('apps/hoist-web/dist/index.html'),
  ];
  for (const page of pages) {
    assert.ok(page.includes('<option value="matrix">Matrix</option>'));
    assert.ok(page.includes('id="bay-matrix"'));
    assert.ok(page.includes('id="rack-matrix"'));
    assert.ok(page.includes('id="new-col-account"'));
    assert.ok(page.includes('value="matrix_room"'));
    assert.ok(page.includes("activeBays.push('matrix')"));
    const qr = sliceBetween(page, 'function qrProfilesFromDeck()', 'function qrCurrentSnapshot()');
    assert.strictEqual(qr.includes("acct.instanceUrl || 'https://mastodon.social'"), false);
    assert.strictEqual(qr.includes("homeserver: 'https://matrix.org'"), false);
    assert.ok(qr.includes('acct.instanceUrl'));
    assert.ok(qr.includes('acct.homeserver'));
    assert.ok(qr.includes('acct.roomId'));
    assert.ok(page.includes("!query || query === 'home'"));
    assert.ok(page.includes("raw === 'public'"));
    assert.ok(page.includes("headers.Authorization = 'Bearer ' + token"));
    assert.strictEqual(qr.includes('\u2014'), false);
  }

  const composer = read('apps/hoist-web/src/components/composer/Composer.svelte');
  assert.ok(composer.includes("protocol: 'matrix'"));
  const launcherServesDist = launcher.includes("apps', 'hoist-web', 'dist', 'index.html'");
  assert.strictEqual(launcherServesDist, true);

  const mailedEnv = mcpEnv({
    RESEND_API_KEY: 're_test_key',
    fetchImpl: (async (input, init) => {
      assert.strictEqual(String(input), 'https://api.resend.com/emails');
      const body = JSON.parse(String(init?.body || '{}')) as { from?: string; text?: string; subject?: string };
      assert.strictEqual(body.from, 'Pennant MCP <hello@laylinedigital.com>');
      assert.strictEqual(body.subject, 'Your Pennant MCP node is ready');
      assert.ok(String(body.text).includes('https://pennant.laylinedigital.com/mcp/'));
      assert.ok(String(body.text).includes('Pennant Hoist'));
      assert.strictEqual(String(body.text).includes('folder-upload'), false);
      assert.strictEqual(String(body.text).toLowerCase().includes('free hosting'), false);
      assertPlain(String(body.text), 'mcp welcome email');
      return new Response(JSON.stringify({ id: 'email_mcp' }), { status: 200 });
    }) as typeof fetch,
  });
  const mailed = await postWaitlist(mailedEnv, 'mcp-reader@example.com');
  const mailedBody = await mailed.json() as { ok?: boolean; email_sent?: boolean };
  assert.strictEqual(mailed.status, 200);
  assert.strictEqual(mailedBody.ok, true);
  assert.strictEqual(mailedBody.email_sent, true);

  const softEnv = mcpEnv({
    RESEND_API_KEY: 're_test_key',
    fetchImpl: (async () => new Response('nope', { status: 502 })) as typeof fetch,
  });
  const soft = await postWaitlist(softEnv, 'mcp-soft@example.com');
  const softBody = await soft.json() as { ok?: boolean; email_sent?: boolean };
  assert.strictEqual(soft.status, 200);
  assert.strictEqual(softBody.ok, true);
  assert.strictEqual(softBody.email_sent, false);

  const unsetEnv = mcpEnv();
  const unset = await postWaitlist(unsetEnv, 'mcp-nokey@example.com');
  const unsetBody = await unset.json() as { ok?: boolean; email_sent?: boolean };
  assert.strictEqual(unset.status, 200);
  assert.strictEqual(unsetBody.email_sent, false);

  const workerSource = read('workers/pennant-mcp/src/index.ts');
  assert.ok(workerSource.includes('https://api.resend.com/emails'));
  assert.ok(workerSource.includes('Pennant MCP <hello@laylinedigital.com>'));
  assert.strictEqual(read('workers/pennant-mcp/wrangler.toml').includes('Day 3'), false);

  console.log('[+] PASS: Morning fix pass coverage for waitlist, daemon, poller, and Matrix UI.');
}

main().catch((err) => {
  console.error('[-] Morning fix pass test failed:', err);
  process.exit(1);
});
