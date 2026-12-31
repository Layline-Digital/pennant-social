/**
 * Waitlist intake, release checksum copy, and Hoist onboarding checks.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import assert from 'node:assert';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { onRequestPost } from '../sites/pennant-landing/functions/api/subscribe.js';
import {
  onRequestGet as onUnsubscribeGet,
  onRequestPost as onUnsubscribePost,
} from '../sites/pennant-landing/functions/api/unsubscribe.js';
import {
  LIST_IDS,
  listDripKey,
  listSubscriberKey,
  signListUnsubscribe,
} from '../sites/pennant-landing/functions/lib/lists.js';
import { onRequest as onWellKnownMcp } from '../sites/pennant-landing/functions/.well-known/mcp.json.js';
import { onRequest as onMcpWellKnown } from '../sites/pennant-landing/functions/mcp/.well-known/mcp.json.js';
import { onRequest as onWellKnownMiddleware } from '../sites/pennant-landing/functions/_middleware.js';
import { onRequest as onMcpCheckout } from '../sites/pennant-landing/functions/mcp/checkout.js';
import { onRequest as onPennantBuy } from '../sites/pennant-landing/functions/buy.js';
import { MCP_CARD } from '../sites/pennant-landing/functions/mcp-card.js';
import { renderPairingQrSvg } from '../packages/core/src/crypto/qr-transfer.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RETIRED_BRAND = ['M', 'eridian'].join('');
const BUYER_ROUTE = '/pennant/' + ['un', 'lock'].join('');
const FOOTER = 'Layline Digital &copy; 2026 // MIT License';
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

function commentText(source: string): string {
  const blocks = source.match(/\/\*[\s\S]*?\*\//g) || [];
  const slashes = source.split(/\r?\n/).flatMap((line) => {
    const idx = line.indexOf('//');
    return idx >= 0 ? [line.slice(idx)] : [];
  });
  return [...blocks, ...slashes].join('\n');
}

function sliceBetween(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  const to = text.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `missing markers ${start}`);
  return text.slice(from, to + end.length);
}

function assertPlain(text: string, label: string): void {
  assert.strictEqual(text.includes('\u2014'), false, `${label} contains an em dash`);
  assert.strictEqual(text.includes(RETIRED_BRAND), false, `${label} names a retired brand`);
  assert.strictEqual(/\([^()\n]*\(/.test(text), false, `${label} has stacked parentheticals`);
  assert.strictEqual(/\)[ \t]*\(/.test(text), false, `${label} has stacked parentheticals`);
  for (const word of BANNED) {
    const pattern = new RegExp(`\\b${word.replace(/-/g, '\\-')}\\b`, 'i');
    assert.strictEqual(pattern.test(text), false, `${label} contains banned word ${word}`);
  }
}

function assertCredits(text: string, label: string): void {
  assert.strictEqual(text.includes('Alan Woodyard'), true, `${label} must credit Alan Woodyard`);
  assert.strictEqual(text.includes(RETIRED_BRAND), false, `${label} names a retired brand`);
}

type WaitlistBody = Record<string, unknown>;

function post(body: WaitlistBody | string, ip: string): Request {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  return new Request('https://pennant.laylinedigital.com/api/subscribe', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'CF-Connecting-IP': ip,
    },
    body: raw,
  });
}

function requestJson(method: string, url: string, body?: unknown): Promise<{ statusCode?: number; body: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const payload = body === undefined ? '' : JSON.stringify(body);
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname + parsed.search,
      method,
      headers: payload
        ? {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload),
          }
        : {},
    }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ statusCode: res.statusCode, body: text }));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function withVaultDaemon(run: (baseUrl: string, vaultPath: string) => Promise<void>): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pennant-vault-'));
  const vaultPath = path.join(tempDir, 'ui-session-vault.json');
  const dbPath = path.join(tempDir, 'schedule.db');
  const port = 17433;
  const child = spawn(process.execPath, [path.join(ROOT, 'pennant-launcher.js'), '--daemon'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: tempDir,
      PENNANT_DB_PATH: dbPath,
      PENNANT_UI_VAULT_PATH: vaultPath,
      NO_BROWSER: '1',
      NODE_ENV: 'test',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdoutData = '';
  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        child.kill();
        reject(new Error(`Vault daemon failed to start. Stdout:\n${stdoutData}`));
      }, 8000);
      child.stdout?.on('data', (chunk) => {
        stdoutData += chunk.toString();
        if (stdoutData.includes(`http://127.0.0.1:${port}/`)) {
          clearTimeout(timeout);
          resolve();
        }
      });
      child.on('exit', (code) => {
        clearTimeout(timeout);
        reject(new Error(`Vault daemon exited early with code ${code}. Output:\n${stdoutData}`));
      });
    });
    await run(`http://127.0.0.1:${port}`, vaultPath);
  } finally {
    child.kill();
    await new Promise((resolve) => setTimeout(resolve, 300));
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch (cleanupError) {
      // Windows can keep the SQLite WAL files locked briefly after the daemon exits.
    }
  }
}

function memoryKv() {
  const store = new Map<string, string>();
  return {
    store,
    async get(key: string) {
      return store.has(key) ? store.get(key) : null;
    },
    async put(key: string, value: string) {
      store.set(key, value);
    },
  };
}

function assertStoredHeaders(response: { headers: { get(name: string): string | null } }): void {
  assert.strictEqual(response.headers.get('cache-control'), 'no-store');
  assert.strictEqual(response.headers.get('x-content-type-options'), 'nosniff');
}

function loadLicenseParser(html: string) {
  const source = sliceBetween(html, '/* pennant-license-start */', '/* pennant-license-end */');
  assertPlain(source, 'license parser');
  return new Function(`${source}\nreturn pennantDescribeLicense;`)() as (
    raw: string,
    nowMs: number,
  ) => {
    ok: boolean;
    tier: string;
    tierLabel: string;
    expiresAt: string;
    expiresLabel: string;
    active: boolean;
    error: string;
  };
}

async function main(): Promise<void> {
  const kv = memoryKv();
  const saved = await onRequestPost({
    request: post({
      email: '  Owner@Example.COM ',
      source: 'landing_portal',
      company: '   ',
    }, '198.51.100.10'),
    env: { PENNANT_WAITLIST_KV: kv },
  });
  assert.strictEqual(saved.status, 200);
  assertStoredHeaders(saved);
  assert.ok((saved.headers.get('Content-Type') || '').includes('application/json'));
  const savedBody = await saved.json();
  assert.strictEqual(savedBody.ok, true);
  assert.strictEqual(savedBody.email, 'owner@example.com');
  assert.strictEqual(savedBody.email_sent, false);
  const record = JSON.parse(kv.store.get('subscriber:owner@example.com') || '');
  assert.deepStrictEqual(Object.keys(record).sort(), ['email', 'source', 'subscribedAt']);
  assert.strictEqual(record.email, 'owner@example.com');
  assert.strictEqual(record.source, 'pennant-landing');
  assert.strictEqual(Number.isNaN(Date.parse(record.subscribedAt)), false);

  const again = memoryKv();
  const firstSignup = await onRequestPost({
    request: post({ email: 'Repeat@Example.com' }, '198.51.100.11'),
    env: { PENNANT_WAITLIST_KV: again },
  });
  const firstSignupBody = await firstSignup.json();
  assert.strictEqual(firstSignup.status, 200);
  assert.strictEqual(firstSignupBody.email, 'repeat@example.com');
  assert.strictEqual(firstSignupBody.alreadySubscribed, undefined);
  assertStoredHeaders(firstSignup);
  const firstRecord = again.store.get('subscriber:repeat@example.com');
  const repeatSignup = await onRequestPost({
    request: post({ email: 'REPEAT@example.com' }, '198.51.100.12'),
    env: { PENNANT_WAITLIST_KV: again },
  });
  const repeatBody = await repeatSignup.json();
  assert.strictEqual(repeatSignup.status, 200);
  assert.strictEqual(repeatBody.ok, true);
  assert.strictEqual(repeatBody.email, 'repeat@example.com');
  assert.strictEqual(repeatBody.alreadySubscribed, true);
  assert.strictEqual(again.store.size, 2);
  assert.strictEqual(again.store.get('subscriber:repeat@example.com'), firstRecord);
  const repeatDripEntry = [...again.store.entries()].find(([key]) => key.startsWith('drip:'));
  assert.ok(repeatDripEntry, 'expected drip record in KV');
  assert.ok(repeatDripEntry[0].startsWith('drip:pennant-social:'), 'expected isolated pennant-social drip prefix');
  const repeatDrip = JSON.parse(repeatDripEntry[1]);
  assert.strictEqual(repeatDrip.email, 'repeat@example.com');
  assert.strictEqual(repeatDrip.list, LIST_IDS.SOCIAL);
  assert.strictEqual(repeatDrip.day3SentAt, null);
  assert.strictEqual(repeatDrip.day8SentAt, null);
  assert.strictEqual(repeatDrip.unsubscribed, false);
  assertStoredHeaders(repeatSignup);

  // Isolated list keys and cross-list HMAC-SHA256 unsubscribe checks
  assert.notStrictEqual(
    listSubscriberKey(LIST_IDS.SOCIAL, 'same@example.com'),
    listSubscriberKey(LIST_IDS.MCP, 'same@example.com'),
  );
  assert.notStrictEqual(
    await listDripKey(LIST_IDS.SOCIAL, 'same@example.com'),
    await listDripKey(LIST_IDS.MCP, 'same@example.com'),
  );
  const unsubSecret = 'social-unsub-test-secret';
  const socialSig = await signListUnsubscribe(LIST_IDS.SOCIAL, 'repeat@example.com', unsubSecret);
  const mcpSig = await signListUnsubscribe(LIST_IDS.MCP, 'repeat@example.com', unsubSecret);
  assert.notStrictEqual(socialSig, mcpSig);

  const crossListRejected = await onUnsubscribeGet({
    request: new Request(`https://pennant.laylinedigital.com/api/unsubscribe?list=pennant-social&email=repeat%40example.com&sig=${mcpSig}`),
    env: { PENNANT_WAITLIST_KV: again, UNSUBSCRIBE_SECRET: unsubSecret },
  });
  assert.strictEqual(crossListRejected.status, 400);
  assert.strictEqual((await crossListRejected.json()).error, 'invalid_signature');

  const wrongListRejected = await onUnsubscribeGet({
    request: new Request(`https://pennant.laylinedigital.com/api/unsubscribe?list=pennant-mcp&email=repeat%40example.com&sig=${mcpSig}`),
    env: { PENNANT_WAITLIST_KV: again, UNSUBSCRIBE_SECRET: unsubSecret },
  });
  assert.strictEqual(wrongListRejected.status, 400);
  assert.strictEqual((await wrongListRejected.json()).error, 'invalid_list');

  const unsubGetRes = await onUnsubscribeGet({
    request: new Request(`https://pennant.laylinedigital.com/api/unsubscribe?list=pennant-social&email=repeat%40example.com&sig=${socialSig}`),
    env: { PENNANT_WAITLIST_KV: again, UNSUBSCRIBE_SECRET: unsubSecret },
  });
  assert.strictEqual(unsubGetRes.status, 200);
  assertStoredHeaders(unsubGetRes);
  assert.ok((await unsubGetRes.text()).includes('You are unsubscribed'));
  const unsubStored = JSON.parse(again.store.get(repeatDripEntry[0]) || '{}');
  assert.strictEqual(unsubStored.unsubscribed, true);
  assert.strictEqual(unsubStored.list, LIST_IDS.SOCIAL);

  const unsubPostRes = await onUnsubscribePost({
    request: new Request(`https://pennant.laylinedigital.com/api/unsubscribe?list=pennant-social&email=repeat%40example.com&sig=${socialSig}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'List-Unsubscribe=One-Click',
    }),
    env: { PENNANT_WAITLIST_KV: again, UNSUBSCRIBE_SECRET: unsubSecret },
  });
  assert.strictEqual(unsubPostRes.status, 200);
  assert.strictEqual((await unsubPostRes.json()).unsubscribed, true);

  const tooLongKv = memoryKv();
  const tooLongEmail = `${'a'.repeat(243)}@example.com`;
  assert.ok(tooLongEmail.length > 254);
  const tooLong = await onRequestPost({
    request: post({ email: tooLongEmail }, '198.51.100.13'),
    env: { PENNANT_WAITLIST_KV: tooLongKv },
  });
  assert.strictEqual(tooLong.status, 400);
  assert.strictEqual((await tooLong.json()).error, 'invalid_email');
  assert.strictEqual(tooLongKv.store.size, 0);
  assertStoredHeaders(tooLong);

  for (const field of ['company', 'website', 'honeypot', 'hp']) {
    const trap = memoryKv();
    const rejected = await onRequestPost({
      request: post({ email: 'bot@example.com', [field]: 'filled' }, `198.51.100.2${field.length}`),
      env: { PENNANT_WAITLIST_KV: trap },
    });
    assert.strictEqual(rejected.status, 400, field);
    const trapBody = await rejected.json();
    assert.strictEqual(trapBody.ok, false);
    assert.strictEqual(trapBody.error, 'honeypot');
    assert.strictEqual(trap.store.size, 0);
  }

  const invalidKv = memoryKv();
  const invalid = await onRequestPost({
    request: post({ email: 'not-an-email' }, '198.51.100.30'),
    env: { PENNANT_WAITLIST_KV: invalidKv },
  });
  assert.strictEqual(invalid.status, 400);
  assert.strictEqual((await invalid.json()).error, 'invalid_email');
  assert.strictEqual(invalidKv.store.size, 0);

  const dotted = await onRequestPost({
    request: post({ email: 'a@b..com' }, '198.51.100.31'),
    env: { PENNANT_WAITLIST_KV: memoryKv() },
  });
  assert.strictEqual(dotted.status, 400);

  const broken = await onRequestPost({
    request: post('{', '198.51.100.32'),
    env: { PENNANT_WAITLIST_KV: memoryKv() },
  });
  assert.strictEqual(broken.status, 400);
  assert.strictEqual((await broken.json()).error, 'invalid_json');

  const burst = memoryKv();
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const allowed = await onRequestPost({
      request: post({ email: `person${attempt}@example.com` }, '198.51.100.50'),
      env: { PENNANT_WAITLIST_KV: burst },
    });
    assert.strictEqual(allowed.status, 200, `attempt ${attempt}`);
  }
  const limited = await onRequestPost({
    request: post({ email: 'person6@example.com' }, '198.51.100.50'),
    env: { PENNANT_WAITLIST_KV: burst },
  });
  assert.strictEqual(limited.status, 429);
  assert.strictEqual((await limited.json()).error, 'rate_limited');
  assert.strictEqual(burst.store.has('subscriber:person6@example.com'), false);

  const forwarded = await onRequestPost({
    request: new Request('https://pennant.laylinedigital.com/api/subscribe', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': '203.0.113.8, 10.0.0.1',
      },
      body: JSON.stringify({ email: 'forwarded@example.com' }),
    }),
    env: { PENNANT_WAITLIST_KV: memoryKv() },
  });
  assert.strictEqual(forwarded.status, 200);

  for (const env of [{}, { PENNANT_WAITLIST_KV: null }, { PENNANT_WAITLIST_KV: {} }]) {
    const missing = await onRequestPost({
      request: post({ email: 'solo@example.com' }, '198.51.100.60'),
      env,
    });
    assert.strictEqual(missing.status, 503);
    const missingBody = await missing.json();
    assert.strictEqual(missingBody.ok, false);
    assert.strictEqual(missingBody.error, 'kv_unbound');
    assert.strictEqual(typeof missingBody.message, 'string');
    assert.ok(missingBody.message.length > 0);
  }

  const failedWrite = await onRequestPost({
    request: post({ email: 'write@example.com' }, '198.51.100.70'),
    env: {
      PENNANT_WAITLIST_KV: {
        async put() {
          throw new Error('disk full');
        },
      },
    },
  });
  assert.strictEqual(failedWrite.status, 503);
  const failedBody = await failedWrite.json();
  assert.strictEqual(failedBody.ok, false);
  assert.strictEqual(failedBody.error, 'kv_write_failed');
  assert.strictEqual(failedBody.message.includes('disk'), false);

  const subscribeSource = read('sites/pennant-landing/functions/api/subscribe.js');
  const listsSource = read('sites/pennant-landing/functions/lib/lists.js');
  const unsubscribeSource = read('sites/pennant-landing/functions/api/unsubscribe.js');
  assert.ok(subscribeSource.includes('PENNANT_WAITLIST_KV'));
  assert.ok(subscribeSource.includes("source: 'pennant-landing'"));
  assert.ok(subscribeSource.includes('onRequestPost'));
  assert.ok(subscribeSource.includes('Cache-Control'));
  assert.ok(subscribeSource.includes('X-Content-Type-Options'));
  assert.ok(subscribeSource.includes('alreadySubscribed'));
  assert.ok(listsSource.includes('value.length > 254'));
  assert.ok(unsubscribeSource.includes('onRequestGet'));
  assert.ok(unsubscribeSource.includes('onRequestPost'));
  assert.ok(unsubscribeSource.includes('Cache-Control'));
  assert.ok(unsubscribeSource.includes('X-Content-Type-Options'));
  assertPlain(commentText(listsSource), 'lists comments');
  assertCredits(commentText(listsSource), 'lists comments');
  assertPlain(commentText(unsubscribeSource), 'unsubscribe comments');
  assertCredits(commentText(unsubscribeSource), 'unsubscribe comments');
  assert.ok(subscribeSource.includes('https://api.resend.com/emails'));
  assert.ok(subscribeSource.includes('Pennant Social release notes'));
  assert.ok(subscribeSource.includes('Pennant MCP is a separate product'));
  assert.strictEqual(subscribeSource.includes('Your Pennant MCP node is ready'), false);
  assert.strictEqual(subscribeSource.includes('SQLite FTS5'), false);
  assertPlain(commentText(subscribeSource), 'subscribe comments');
  assertCredits(commentText(subscribeSource), 'subscribe comments');
  assert.strictEqual(subscribeSource.includes('\u2014'), false);

  const originalFetch = globalThis.fetch;
  const resendCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
  try {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const parsedBody = init && typeof init.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
      resendCalls.push({ url, body: parsedBody });
      return new Response(JSON.stringify({ id: 'email_test' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const mailedKv = memoryKv();
    const mailed = await onRequestPost({
      request: post({ email: 'welcome@example.com' }, '198.51.100.80'),
      env: { PENNANT_WAITLIST_KV: mailedKv, RESEND_API_KEY: 're_test_key', UNSUBSCRIBE_SECRET: 'welcome-unsub-secret' },
    });
    const mailedBody = await mailed.json();
    assert.strictEqual(mailed.status, 200);
    assert.strictEqual(mailedBody.ok, true);
    assert.strictEqual(mailedBody.email, 'welcome@example.com');
    assert.strictEqual(mailedBody.email_sent, true);
    assert.strictEqual(mailedKv.store.has('subscriber:welcome@example.com'), true);
    assert.strictEqual(resendCalls.length, 1);
    assert.strictEqual(resendCalls[0].url, 'https://api.resend.com/emails');
    assert.strictEqual(resendCalls[0].body.subject, 'Pennant Social release notes');
    assert.deepStrictEqual(resendCalls[0].body.to, ['welcome@example.com']);
    assert.strictEqual(resendCalls[0].body.from, 'Pennant Social <hello@laylinedigital.com>');
    const mailedHeaders = (resendCalls[0].body.headers || {}) as Record<string, string>;
    assert.ok(mailedHeaders['List-Unsubscribe']?.includes('/api/unsubscribe?list=pennant-social&email=welcome%40example.com&sig='));
    assert.strictEqual(mailedHeaders['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
    const mailedText = String(resendCalls[0].body.text || '');
    assert.ok(mailedText.includes('Pennant Social release list'));
    assert.ok(mailedText.includes('https://pennant.laylinedigital.com/releases/'));
    assert.ok(mailedText.includes('http://127.0.0.1:7420/'));
    assert.ok(mailedText.includes('Pennant MCP is a separate product'));
    assert.ok(mailedText.includes('Unsubscribe: https://pennant.laylinedigital.com/api/unsubscribe?list=pennant-social&email=welcome%40example.com&sig='));
    assert.strictEqual(mailedText.includes('Your Pennant MCP node is ready'), false);
    assert.strictEqual(mailedText.includes('SQLite FTS5'), false);
    assertPlain(mailedText, 'welcome email');

    globalThis.fetch = (async () => new Response('upstream failed', { status: 502 })) as typeof fetch;
    const failedMailKv = memoryKv();
    const failedMail = await onRequestPost({
      request: post({ email: 'softfail@example.com' }, '198.51.100.81'),
      env: { PENNANT_WAITLIST_KV: failedMailKv, RESEND_API_KEY: 're_test_key' },
    });
    const failedMailBody = await failedMail.json();
    assert.strictEqual(failedMail.status, 200);
    assert.strictEqual(failedMailBody.ok, true);
    assert.strictEqual(failedMailBody.email_sent, false);
    assert.strictEqual(failedMailKv.store.has('subscriber:softfail@example.com'), true);
  } finally {
    globalThis.fetch = originalFetch;
  }

  let unsetFetchCalled = false;
  const previousFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () => {
      unsetFetchCalled = true;
      return new Response('unexpected', { status: 500 });
    }) as typeof fetch;
    const unsetKv = memoryKv();
    const unsetMail = await onRequestPost({
      request: post({ email: 'nokey@example.com' }, '198.51.100.82'),
      env: { PENNANT_WAITLIST_KV: unsetKv },
    });
    const unsetBody = await unsetMail.json();
    assert.strictEqual(unsetMail.status, 200);
    assert.strictEqual(unsetBody.ok, true);
    assert.strictEqual(unsetBody.email, 'nokey@example.com');
    assert.strictEqual(unsetBody.email_sent, false);
    assert.strictEqual(unsetKv.store.has('subscriber:nokey@example.com'), true);
    assert.strictEqual(unsetFetchCalled, false);
  } finally {
    globalThis.fetch = previousFetch;
  }

  const pkg = read('package.json');
  assert.ok(pkg.includes('node test/waitlist-and-ux.test.ts'));

  const landingPages = [
    read('sites/pennant-landing/index.html'),
    read('sites/pennant-landing/dist/index.html'),
  ];
  for (const page of landingPages) {
    assert.ok(page.includes(FOOTER));
    assert.ok(page.includes('content="Layline Digital"'));
    assert.strictEqual(page.includes('Alan Woodyard'), false, 'landing page must not name Alan Woodyard');
    assert.ok(page.includes('Layline Digital'), 'landing page must credit Layline Digital');
    assert.ok(page.includes('https://pennant-social.laylinedigital.com/@pennant'));
    assert.strictEqual(page.includes('https://social.pennant.laylinedigital.com/@pennant'), false);
    assert.strictEqual(page.includes('ios-checkout-note'), false);
    assert.strictEqual(page.includes('\u2014'), false);
    const formStart = page.indexOf('id="pennant-landing-subscribe"');
    const formEnd = page.indexOf('</script>', formStart);
    const form = page.slice(formStart, formEnd);
    assert.ok(form.includes("fetch('/api/subscribe'"));
    assert.ok(form.includes('id="landing-sub-company"'));
    assert.ok(form.includes('id="landing-sub-status"'));
    assert.ok(form.includes('Subscribed. Release notes will go to this address.'));
    assert.ok(form.includes('The waitlist is not available right now. Try again later.'));
    assert.strictEqual(form.includes('pennant-relay-worker'), false);
    assertPlain(form, 'landing subscribe form');
    assert.ok(form.includes('style="flex: 1; padding: 10px 12px; background: #071018; border: 1px solid #1e293b; border-radius: 5px; color: #ffffff; font-size: 13px; outline: none;"'));
  }
  assert.strictEqual(landingPages[0].includes("fetch('/api/subscribe'"), true);
  assert.strictEqual(landingPages[1].includes("fetch('/api/subscribe'"), true);
  for (const page of landingPages) {
    assert.strictEqual(page.includes('app.pennant.laylinedigital.com'), false);
    assert.ok(page.includes('href="/releases/"'));
    assert.ok(page.includes('http://127.0.0.1:7420/'));
    assert.ok(page.includes('desktop or CLI release'));
    assert.ok(page.includes('href="/buy?tier=pennant-studio"'));
    assert.ok(page.includes('href="/buy?tier=pennant-studio&amp;interval=month"'));
    assert.ok(page.includes('href="/buy?tier=pennant-agency"'));
    assert.ok(page.includes('href="/buy?tier=pennant-agency&amp;interval=month"'));
    assert.ok(page.includes('Studio ($5/mo)'));
    assert.ok(page.includes('Studio ($49/yr)'));
    assert.ok(page.includes('Agency ($15/mo, 5 seats)'));
    assert.ok(page.includes('Agency ($149/yr, 5 seats)'));
    assert.ok(page.includes('https://pennant.laylinedigital.com/mcp/checkout'));
    assert.ok(page.includes('data-checkout-tier="pennant-studio"'));
    assert.ok(page.includes('data-checkout-tier="pennant-agency"'));
    assert.ok(page.includes('data-checkout-interval="month"'));
    assert.ok(page.includes('data-checkout-interval="year"'));
    assert.ok(page.includes('fetch(pennantCheckoutUrl'));
    assert.ok(page.includes("method: 'POST'"));
    assert.ok(page.includes('sku: sku'));
    assert.ok(page.includes('interval: interval'));
    assert.ok(page.includes("success_url: 'https://pennant.laylinedigital.com/releases/?session_id={CHECKOUT_SESSION_ID}'"));
    assert.ok(page.includes("cancel_url: 'https://pennant.laylinedigital.com/'"));
    assert.ok(page.includes('window.location.assign(url)'));
    assert.strictEqual(page.includes('href="/mcp/#pricing"'), false);
  }

  const robots = read('sites/pennant-landing/dist/robots.txt');
  const sitemap = read('sites/pennant-landing/dist/sitemap.xml');
  const security = read('sites/pennant-landing/dist/.well-known/security.txt');
  const landingHeaders = read('sites/pennant-landing/dist/_headers');
  const sourceHeaders = read('sites/pennant-landing/_headers');
  const landingRedirects = read('sites/pennant-landing/_redirects');
  const distRedirects = read('sites/pennant-landing/dist/_redirects');
  const wellKnownCards = [
    read('sites/pennant-landing/.well-known/mcp.json'),
    read('sites/pennant-landing/dist/.well-known/mcp.json'),
    read('sites/pennant-landing/mcp/.well-known/mcp.json'),
    read('sites/pennant-landing/dist/mcp/.well-known/mcp.json'),
    read('sites/pennant-landing/mcp.json'),
    read('sites/pennant-landing/dist/mcp.json'),
  ];
  assert.ok(robots.includes('User-agent: *'));
  assert.ok(robots.includes('Allow: /'));
  assert.ok(robots.includes('Sitemap: https://pennant.laylinedigital.com/sitemap.xml'));
  assert.ok(sitemap.includes('https://pennant.laylinedigital.com/'));
  assert.ok(sitemap.includes('https://pennant.laylinedigital.com/releases'));
  assert.ok(security.includes('Contact: mailto:pennant@laylinedigital.com'));
  assert.ok(security.includes('Canonical: https://pennant.laylinedigital.com/.well-known/security.txt'));
  for (const headers of [landingHeaders, sourceHeaders]) {
    assert.ok(headers.includes('/.well-known/mcp.json'));
    assert.ok(headers.includes('/mcp/.well-known/mcp.json'));
    assert.ok(headers.includes('/mcp.json'));
    assert.ok(headers.includes('Cache-Control: public, max-age=300'));
    assert.ok(headers.includes('Content-Type: application/json; charset=utf-8'));
  }
  for (const file of [robots, sitemap, security]) {
    assertPlain(file, 'dist metadata');
    assertCredits(file, 'dist metadata');
  }
  for (const card of wellKnownCards) {
    const parsed = JSON.parse(card) as { version?: string; remotes?: Array<{ url?: string }>; discovery?: string };
    assert.strictEqual(parsed.version, '0.3.1');
    assert.strictEqual(parsed.remotes?.[0]?.url, 'https://mcp.laylinedigital.com/mcp');
    assert.strictEqual(parsed.discovery, 'https://mcp.laylinedigital.com/.well-known/mcp.json');
    assert.strictEqual(card.includes('<html'), false);
    assertPlain(card, 'mcp.json card');
  }
  const wellKnownGet = await onWellKnownMcp({ request: new Request('https://pennant.laylinedigital.com/.well-known/mcp.json') });
  const nestedGet = await onMcpWellKnown({ request: new Request('https://pennant.laylinedigital.com/mcp/.well-known/mcp.json') });
  for (const response of [wellKnownGet, nestedGet]) {
    assert.strictEqual(response.status, 200);
    assert.ok((response.headers.get('content-type') || '').includes('application/json'));
    assert.strictEqual(response.headers.get('cache-control'), 'public, max-age=300');
    const body = await response.text();
    assert.strictEqual(body.includes('<html'), false);
    const parsed = JSON.parse(body) as { version?: string };
    assert.strictEqual(parsed.version, MCP_CARD.version);
  }
  const wellKnownPost = await onWellKnownMcp({ request: new Request('https://pennant.laylinedigital.com/.well-known/mcp.json', { method: 'POST' }) });
  assert.strictEqual(wellKnownPost.status, 405);
  assert.ok((wellKnownPost.headers.get('content-type') || '').includes('application/json'));
  const middlewareGet = await onWellKnownMiddleware({
    request: new Request('https://pennant.laylinedigital.com/.well-known/mcp.json', {
      headers: { accept: 'text/html' },
    }),
    next: async () => new Response('<html>fallback</html>', { headers: { 'content-type': 'text/html' } }),
  });
  assert.strictEqual(middlewareGet.status, 200);
  assert.ok((middlewareGet.headers.get('content-type') || '').includes('application/json'));
  const middlewareBody = await middlewareGet.text();
  assert.strictEqual(middlewareBody.includes('<html'), false);
  assert.strictEqual(JSON.parse(middlewareBody).version, MCP_CARD.version);
  const middlewarePass = await onWellKnownMiddleware({
    request: new Request('https://pennant.laylinedigital.com/mcp/'),
    next: async () => new Response('next', { status: 200 }),
  });
  assert.strictEqual(middlewarePass.status, 200);
  assert.strictEqual(await middlewarePass.text(), 'next');
  for (const redirects of [landingRedirects, distRedirects]) {
    assert.strictEqual(redirects.includes('/mcp/checkout'), false);
    assert.strictEqual(redirects.includes('buy.stripe.com'), false);
    assert.strictEqual(redirects.includes('/mcp/#pricing'), false);
    assert.ok(redirects.includes('/buy?tier=pennant-studio'));
    assert.strictEqual(redirects.includes('/index.html'), false);
    assert.strictEqual(redirects.includes('app.pennant.laylinedigital.com'), false);
    assert.ok(redirects.includes('/app                     /releases/ 302'));
    assert.ok(redirects.includes('/hoist                   /releases/ 301'));
    assert.ok(redirects.includes('/hoist/                  /releases/ 301'));
    assert.ok(redirects.includes('/.well-known/mcp.json           /mcp.json  200'));
    assert.ok(redirects.includes('/mcp/.well-known/mcp.json       /mcp.json  200'));
  }
  const buySource = read('sites/pennant-landing/functions/buy.js');
  assert.ok(buySource.includes('https://pennant.laylinedigital.com/mcp/checkout'));
  assert.ok(buySource.includes('sku: tier'));
  assert.ok(buySource.includes('success_url: SUCCESS_URL'));
  assert.ok(buySource.includes('cancel_url: CANCEL_URL'));
  assert.ok(buySource.includes('STRIPE_SECRET_KEY'));
  assertPlain(commentText(buySource), 'buy comments');
  assertCredits(commentText(buySource), 'buy comments');
  assert.strictEqual(buySource.includes('\u2014'), false);

  const proxyCalls: Array<{ url: string; body: string; method: string }> = [];
  const buyProxyStudio = await onPennantBuy({
    request: new Request('https://pennant.laylinedigital.com/buy?tier=pennant-studio'),
    env: {
      fetchImpl: async (input: RequestInfo | URL, init?: RequestInit) => {
        proxyCalls.push({
          url: String(input),
          body: String(init?.body || ''),
          method: String(init?.method || 'GET'),
        });
        return new Response(JSON.stringify({ url: 'https://checkout.stripe.com/c/pay/cs_proxy_studio' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    },
  });
  assert.strictEqual(buyProxyStudio.status, 303);
  assert.strictEqual(buyProxyStudio.headers.get('location'), 'https://checkout.stripe.com/c/pay/cs_proxy_studio');
  assert.strictEqual(proxyCalls.length, 1);
  assert.strictEqual(proxyCalls[0].url, 'https://pennant.laylinedigital.com/mcp/checkout');
  assert.strictEqual(proxyCalls[0].method, 'POST');
  const proxyStudioBody = JSON.parse(proxyCalls[0].body) as {
    sku?: string;
    interval?: string;
    success_url?: string;
    cancel_url?: string;
  };
  assert.strictEqual(proxyStudioBody.sku, 'pennant-studio');
  assert.strictEqual(proxyStudioBody.interval, 'year');
  assert.strictEqual(proxyStudioBody.success_url, 'https://pennant.laylinedigital.com/releases/?session_id={CHECKOUT_SESSION_ID}');
  assert.strictEqual(proxyStudioBody.cancel_url, 'https://pennant.laylinedigital.com/');
  assert.strictEqual(proxyCalls[0].body.includes('mcp-solo'), false);

  const proxyMonthCalls: Array<{ url: string; body: string }> = [];
  const buyProxyStudioMonth = await onPennantBuy({
    request: new Request('https://pennant.laylinedigital.com/buy?tier=pennant-studio&interval=month'),
    env: {
      fetchImpl: async (input: RequestInfo | URL, init?: RequestInit) => {
        proxyMonthCalls.push({
          url: String(input),
          body: String(init?.body || ''),
        });
        return new Response(JSON.stringify({ url: 'https://checkout.stripe.com/c/pay/cs_proxy_studio_month' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    },
  });
  assert.strictEqual(buyProxyStudioMonth.status, 303);
  assert.strictEqual(buyProxyStudioMonth.headers.get('location'), 'https://checkout.stripe.com/c/pay/cs_proxy_studio_month');
  assert.strictEqual(proxyMonthCalls.length, 1);
  assert.strictEqual(proxyMonthCalls[0].url, 'https://pennant.laylinedigital.com/mcp/checkout');
  const proxyMonthBody = JSON.parse(proxyMonthCalls[0].body) as { sku?: string; interval?: string };
  assert.strictEqual(proxyMonthBody.sku, 'pennant-studio');
  assert.strictEqual(proxyMonthBody.interval, 'month');

  const buyProxyAgency = await onPennantBuy({
    request: new Request('https://pennant.laylinedigital.com/buy?tier=pennant-agency'),
    env: {
      fetchImpl: async (input: RequestInfo | URL, init?: RequestInit) => {
        assert.strictEqual(String(input), 'https://pennant.laylinedigital.com/mcp/checkout');
        const body = JSON.parse(String(init?.body || '')) as { sku?: string; interval?: string };
        assert.strictEqual(body.sku, 'pennant-agency');
        assert.strictEqual(body.interval, 'year');
        return new Response(JSON.stringify({ url: 'https://checkout.stripe.com/c/pay/cs_proxy_agency' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    },
  });
  assert.strictEqual(buyProxyAgency.status, 303);
  assert.strictEqual(buyProxyAgency.headers.get('location'), 'https://checkout.stripe.com/c/pay/cs_proxy_agency');

  const fallbackCalls: Array<{ url: string; body: string }> = [];
  const buyProxyFallback = await onPennantBuy({
    request: new Request('https://pennant.laylinedigital.com/buy?tier=pennant-studio&interval=month'),
    env: {
      fetchImpl: async (input: RequestInfo | URL, init?: RequestInit) => {
        const target = String(input);
        fallbackCalls.push({ url: target, body: String(init?.body || '') });
        if (target === 'https://pennant.laylinedigital.com/mcp/checkout') {
          return new Response(JSON.stringify({ error: 'checkout_unavailable' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        assert.strictEqual(target, 'https://bosun-licensing-worker.aewoodyard.workers.dev/mcp/checkout');
        return new Response(JSON.stringify({ url: 'https://checkout.stripe.com/c/pay/cs_worker_fallback' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    },
  });
  assert.strictEqual(buyProxyFallback.status, 303);
  assert.strictEqual(buyProxyFallback.headers.get('location'), 'https://checkout.stripe.com/c/pay/cs_worker_fallback');
  assert.strictEqual(fallbackCalls.length, 2);
  assert.strictEqual(JSON.parse(fallbackCalls[1].body).interval, 'month');

  const loggedErrors: string[] = [];
  const originalConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    loggedErrors.push(args.map((a) => String(a)).join(' '));
  };
  let buyProxyFailed: Response;
  try {
    buyProxyFailed = await onPennantBuy({
      request: new Request('https://pennant.laylinedigital.com/buy?tier=pennant-studio', {
        headers: { accept: 'application/json' },
      }),
      env: {
        STRIPE_SECRET_KEY: 'sk_test_do_not_leak_secret',
        fetchImpl: async (input: RequestInfo | URL) => {
          if (String(input) === 'https://pennant.laylinedigital.com/mcp/checkout') {
            return new Response('<html>502 Bad Gateway</html>', {
              status: 502,
              headers: { 'Content-Type': 'text/html' },
            });
          }
          return new Response(JSON.stringify({ error: 'checkout_unavailable' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
          });
        },
      },
    });
  } finally {
    console.error = originalConsoleError;
  }
  assert.strictEqual(buyProxyFailed.status, 502);
  const buyProxyFailedBody = await buyProxyFailed.json() as {
    error?: string;
    details?: { upstream_status?: number; reason?: string };
  };
  assert.strictEqual(buyProxyFailedBody.error, 'checkout_unavailable');
  assert.strictEqual(buyProxyFailedBody.details?.upstream_status, 503);
  assert.strictEqual(buyProxyFailedBody.details?.reason, 'checkout_unavailable');
  assert.ok(loggedErrors.some((line) => line.includes('"reason":"non_json_body"') && line.includes('"status":502')));
  assert.strictEqual(loggedErrors.join('\n').includes('sk_test_do_not_leak_secret'), false);

  const buyInvalidInterval = await onPennantBuy({
    request: new Request('https://pennant.laylinedigital.com/buy?tier=pennant-studio&interval=week', {
      headers: { accept: 'application/json' },
    }),
    env: {},
  });
  assert.strictEqual(buyInvalidInterval.status, 400);
  assert.strictEqual(((await buyInvalidInterval.json()) as { error?: string }).error, 'unknown_interval');

  const buyStudioMonthDirect = await onPennantBuy({
    request: new Request('https://pennant.laylinedigital.com/buy?tier=pennant-studio&interval=month'),
    env: {
      STRIPE_SECRET_KEY: 'pennant_stripe_test_secret',
      STRIPE_PRICE_PENNANT_STUDIO: 'price_studio_year_test',
      STRIPE_PRICE_PENNANT_STUDIO_MONTHLY: 'price_studio_month_test',
      fetchImpl: async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = String(init?.body || '');
        assert.ok(body.includes('price_studio_month_test'));
        assert.strictEqual(body.includes('price_studio_year_test'), false);
        return new Response(JSON.stringify({ url: 'https://checkout.stripe.com/c/pay/cs_test_studio_month' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    },
  });
  assert.strictEqual(buyStudioMonthDirect.status, 303);
  assert.strictEqual(buyStudioMonthDirect.headers.get('location'), 'https://checkout.stripe.com/c/pay/cs_test_studio_month');

  const stripeCalls: Array<{ url: string; body: string }> = [];
  const buyStudio = await onPennantBuy({
    request: new Request('https://pennant.laylinedigital.com/buy?tier=pennant-studio'),
    env: {
      STRIPE_SECRET_KEY: 'pennant_stripe_test_secret',
      STRIPE_PRICE_PENNANT_STUDIO: 'price_studio_test',
      STRIPE_PRICE_PENNANT_AGENCY: 'price_agency_test',
      fetchImpl: async (input: RequestInfo | URL, init?: RequestInit) => {
        stripeCalls.push({ url: String(input), body: String(init?.body || '') });
        return new Response(JSON.stringify({ url: 'https://checkout.stripe.com/c/pay/cs_test_studio' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    },
  });
  assert.strictEqual(buyStudio.status, 303);
  assert.strictEqual(buyStudio.headers.get('location'), 'https://checkout.stripe.com/c/pay/cs_test_studio');
  assert.strictEqual(stripeCalls.length, 1);
  assert.strictEqual(stripeCalls[0].url, 'https://api.stripe.com/v1/checkout/sessions');
  assert.ok(stripeCalls[0].body.includes('price_studio_test'));
  assert.ok(stripeCalls[0].body.includes('pennant-studio'));
  assert.strictEqual(stripeCalls[0].body.includes('mcp-solo'), false);
  assert.strictEqual(stripeCalls[0].body.includes('payment_method_types'), false);

  const buyAgency = await onPennantBuy({
    request: new Request('https://pennant.laylinedigital.com/buy?tier=pennant-agency', {
      headers: { accept: 'application/json' },
    }),
    env: {
      STRIPE_SECRET_KEY: 'pennant_stripe_test_secret',
      STRIPE_PRICE_PENNANT_STUDIO: 'price_studio_test',
      STRIPE_PRICE_PENNANT_AGENCY: 'price_agency_test',
      fetchImpl: async (_input: RequestInfo | URL, init?: RequestInit) => {
        assert.ok(String(init?.body || '').includes('price_agency_test'));
        return new Response(JSON.stringify({ url: 'https://checkout.stripe.com/c/pay/cs_test_agency' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    },
  });
  assert.strictEqual(buyAgency.status, 303);
  assert.strictEqual(buyAgency.headers.get('location'), 'https://checkout.stripe.com/c/pay/cs_test_agency');

  const buyMcpSku = await onPennantBuy({
    request: new Request('https://pennant.laylinedigital.com/buy?tier=mcp-solo', {
      headers: { accept: 'application/json' },
    }),
    env: { STRIPE_SECRET_KEY: 'pennant_stripe_test_secret', STRIPE_PRICE_PENNANT_STUDIO: 'price_studio_test' },
  });
  assert.strictEqual(buyMcpSku.status, 400);

  const checkoutPost = await onMcpCheckout({
    request: new Request('https://pennant.laylinedigital.com/mcp/checkout?tier=mcp-solo&interval=month', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tier: 'mcp-solo', interval: 'month' }),
    }),
  });
  assert.strictEqual(checkoutPost.status, 503);
  assert.ok((checkoutPost.headers.get('content-type') || '').includes('application/json'));
  const checkoutBody = await checkoutPost.json() as { error?: string };
  assert.strictEqual(checkoutBody.error, 'checkout_unavailable');
  assert.strictEqual((checkoutPost.headers.get('content-type') || '').includes('text/html'), false);
  const registry = JSON.parse(read('registry/com.laylinedigital.pennant-mcp/server.json')) as { version?: string; remotes?: Array<{ url?: string }> };
  assert.strictEqual(registry.version, '0.5.0');
  assert.strictEqual(registry.remotes?.[0]?.url, 'https://mcp.laylinedigital.com/mcp');

  const releasePages = [
    read('sites/pennant-landing/releases/index.html'),
    read('sites/pennant-landing/dist/releases/index.html'),
  ];
  const lightningAddress = 'pennant@laylinedigital.com';
  const tipSvg = renderPairingQrSvg(`lightning:${lightningAddress}`, {
    label: 'Value-for-Value tip QR code',
    size: 112,
  });
  for (const page of releasePages) {
    assert.ok(page.includes(FOOTER));
    assert.ok(page.includes('content="Layline Digital"'));
    assert.strictEqual(page.includes('Alan Woodyard'), false, 'releases page must not name Alan Woodyard');
    assert.ok(page.includes('Layline Digital'), 'releases page must credit Layline Digital');
    assert.strictEqual(page.includes('ios-checkout-note'), false);
    assert.strictEqual(page.includes('\u2014'), false);
    const sha = sliceBetween(page, '<!-- sha256-verify-start -->', '<!-- sha256-verify-end -->');
    assert.ok(sha.includes('certutil -hashfile'));
    assert.ok(sha.includes('sha256sum'));
    assertPlain(sha, 'sha256 instructions');
    assert.ok(sha.includes('Layline Digital'), 'sha256 instructions must credit Layline Digital');
    assert.strictEqual(sha.includes('Alan Woodyard'), false, 'sha256 instructions must not name Alan Woodyard');
    const tip = sliceBetween(page, '<!-- v4v-support-start -->', '<!-- v4v-support-end -->');
    assert.ok(tip.includes('Value-for-Value &amp; Supporter Tip Jar'));
    assert.ok(tip.includes('id="v4v-lightning-address"'));
    assert.ok(tip.includes(lightningAddress));
    assert.ok(tip.includes('id="btn-copy-v4v"'));
    assert.ok(tip.includes(`data-copy="${lightningAddress}"`));
    assert.ok(tip.includes(tipSvg));
    assert.ok(tip.includes('Studio ($49/yr)'));
    assert.ok(tip.includes('Agency ($149/yr)'));
    assert.ok(tip.includes('href="/buy?tier=pennant-studio"'));
    assert.ok(tip.includes('href="/buy?tier=pennant-agency"'));
    assert.ok(tip.includes('data-checkout-tier="pennant-studio"'));
    assert.ok(tip.includes('data-checkout-tier="pennant-agency"'));
    assert.strictEqual(tip.includes('/mcp/#pricing'), false);
    assert.ok(page.includes('https://pennant.laylinedigital.com/mcp/checkout'));
    assert.ok(page.includes('fetch(pennantCheckoutUrl'));
    assert.ok(page.includes("method: 'POST'"));
    assert.ok(page.includes('sku: sku'));
    assert.ok(page.includes("success_url: 'https://pennant.laylinedigital.com/releases/?session_id={CHECKOUT_SESSION_ID}'"));
    assert.ok(page.includes("cancel_url: 'https://pennant.laylinedigital.com/'"));
    assert.ok(page.includes('window.location.assign(url)'));
    assert.ok(tip.includes('onCopyV4v'));
    assert.ok(page.includes('--card-bg'));
    assert.ok(page.includes('--font-mono'));
    assert.ok(page.includes('<h1>// PENNANT DISTRIBUTION DIRECTORY</h1>'));
    assert.ok(page.includes('href="http://127.0.0.1:7420/"'));
    assert.strictEqual(page.includes('href="/app"'), false);
    assertPlain(tip, 'v4v tip jar');
    assert.ok(tip.includes('Layline Digital'), 'v4v tip jar must credit Layline Digital');
    assert.strictEqual(tip.includes('Alan Woodyard'), false, 'v4v tip jar must not name Alan Woodyard');
  }

  const hoistPages = [
    read('apps/hoist-web/index.html'),
    read('apps/hoist-web/dist/index.html'),
  ];
  const parsers = hoistPages.map(loadLicenseParser);
  const now = Date.parse('2026-12-12T00:00:00.000Z');
  const studioKey = [
    'pennant-entitlement-v1',
    'pennant-studio',
    'owner@example.com',
    '1',
    '2027-06-01T00:00:00.000Z',
    'any',
    'studio-key',
  ].join('\n');
  const agencyKey = JSON.stringify({
    format: 'pennant-entitlement-v1',
    tier: 'pennant-agency',
    seats: 5,
    expiresAt: '2028-01-15T00:00:00.000Z',
  });
  const expiredKey = [
    'pennant-entitlement-v1',
    'pennant-studio',
    'owner@example.com',
    '1',
    '2020-03-01T00:00:00.000Z',
    'any',
    'old-key',
  ].join('\n');
  const baselineKey = [
    'pennant-entitlement-v1',
    'baseline',
    'owner@example.com',
    '1',
    '',
    'local',
    'free-key',
  ].join('\n');

  for (const parse of parsers) {
    const studio = parse(studioKey, now);
    assert.strictEqual(studio.ok, true);
    assert.strictEqual(studio.tier, 'pennant-studio');
    assert.strictEqual(studio.tierLabel, 'Studio');
    assert.strictEqual(studio.expiresLabel, 'Expires 2027-06-01');
    assert.strictEqual(studio.expiresAt, '2027-06-01');
    assert.strictEqual(studio.active, true);

    const agency = parse(agencyKey, now);
    assert.strictEqual(agency.tier, 'pennant-agency');
    assert.strictEqual(agency.tierLabel, 'Agency 5-Seat');
    assert.strictEqual(agency.expiresLabel, 'Expires 2028-01-15');
    assert.strictEqual(agency.active, true);

    const expired = parse(expiredKey, now);
    assert.strictEqual(expired.tierLabel, 'Studio');
    assert.strictEqual(expired.expiresLabel, 'Expired 2020-03-01');
    assert.strictEqual(expired.active, false);

    const empty = parse('', now);
    assert.strictEqual(empty.tierLabel, 'Free');
    assert.strictEqual(empty.tier, 'free');
    assert.strictEqual(empty.expiresLabel, 'No expiration date');
    assert.strictEqual(empty.ok, true);

    const garbage = parse('hello', now);
    assert.strictEqual(garbage.ok, false);
    assert.strictEqual(garbage.tierLabel, 'Free');
    assert.ok(garbage.error.includes('pennant-entitlement-v1'));

    const baseline = parse(baselineKey, now);
    assert.strictEqual(baseline.ok, true);
    assert.strictEqual(baseline.tierLabel, 'Free');
    assert.strictEqual(baseline.tier, 'free');
  }
  assert.deepStrictEqual(parsers[0](studioKey, now), parsers[1](studioKey, now));

  const steps = ['Connect an account', 'Draft or split a thread', 'Post now or schedule'];
  for (const page of hoistPages) {
    assert.strictEqual(page.includes('\u2014'), false);
    assert.strictEqual(page.includes(RETIRED_BRAND), false);
    const quick = sliceBetween(page, '<!-- quick-start-start -->', '<!-- quick-start-end -->');
    const license = sliceBetween(page, '<!-- license-activation-start -->', '<!-- license-activation-end -->');
    for (const step of steps) assert.ok(quick.includes(step), step);
    assert.ok(quick.includes('id="pennant-quick-start"'));
    assert.ok(quick.includes('id="btn-dismiss-quick-start"'));
    assert.ok(quick.includes('data-session-vault="empty"'));
    assert.strictEqual(quick.includes('Quick Start by Alan Woodyard'), false, 'quick start card must not include attribution footer');
    assertPlain(quick, 'quick start card');
    assert.ok(license.includes('Activate License Key'));
    assert.ok(license.includes('id="license-key-input"'));
    assert.ok(license.includes('id="btn-activate-license"'));
    assert.ok(license.includes('id="license-status-badge"'));
    assert.ok(license.includes('id="license-expires"'));
    assert.ok(license.includes(BUYER_ROUTE));
    assert.ok(license.includes('>Free<'));
    assertPlain(license.split(BUYER_ROUTE).join('/pennant/buyer-page'), 'license card');
    assertCredits(license, 'license card');
    assert.ok(page.includes('id="btn-dismiss-roster-quick-start"'));
    assert.ok(page.includes('pennantDescribeLicense'));
    assert.ok(page.includes("localStorage.setItem('pennant_license_tier', view.tier)"));
    assert.ok(page.includes('id="input-acct-instance"'));
    assert.ok(page.includes('https://mastodon.social'));
    assert.ok(page.includes("fetch('/api/vault/profiles'"));
    assert.ok(page.includes('pennantSelectedAccountId'));
    assert.strictEqual(page.includes("account: 'pennant'"), false);
    assert.ok(page.includes("if (!handle) handle = 'nostr'"));
    const support = sliceBetween(page, '<!-- v4v-support-start -->', '<!-- v4v-support-end -->');
    assert.ok(support.includes('id="section-support"'));
    assert.ok(support.includes('>Support<'));
    assert.ok(support.includes('Value-for-Value &amp; Supporter Tip Jar'));
    assert.ok(support.includes('id="v4v-lightning-address"'));
    assert.ok(support.includes(lightningAddress));
    assert.ok(support.includes('id="btn-copy-v4v"'));
    assert.ok(support.includes(`data-copy="${lightningAddress}"`));
    assert.ok(support.includes(tipSvg));
    assert.ok(support.includes('Studio ($49/yr)'));
    assert.ok(support.includes('Agency ($149/yr)'));
    assert.ok(support.includes('onCopyV4v'));
    assertPlain(support, 'settings support');
    assertCredits(support, 'settings support');
  }

  const composer = read('apps/hoist-web/src/components/composer/Composer.svelte');
  const composerQuick = sliceBetween(composer, '<!-- quick-start-start -->', '<!-- quick-start-end -->');
  for (const step of steps) assert.ok(composerQuick.includes(step), step);
  assert.ok(composerQuick.includes('id="composer-quick-start"'));
  assert.ok(composerQuick.includes('data-session-vault="empty"'));
  assert.ok(composerQuick.includes('dismissQuickStart'));
  assert.ok(composer.includes('availableProfiles.length === 0'));
  assert.ok(composer.includes('deviceSnapshot.profiles.length === 0'));
  assert.strictEqual(composerQuick.includes('Quick Start by Alan Woodyard'), false, 'composer quick start must not include attribution footer');
  assertPlain(composerQuick, 'composer quick start');
  assert.strictEqual(composer.includes(RETIRED_BRAND), false);

  await withVaultDaemon(async (baseUrl, vaultPath) => {
    const savedProfile = await requestJson('POST', `${baseUrl}/api/vault/profiles`, {
      bus: 'bluesky',
      handle: 'alice.bsky.social',
      profileId: 'alice.bsky.social',
      secret: 'app-pass-test',
    });
    assert.strictEqual(savedProfile.statusCode, 200);
    const savedProfileBody = JSON.parse(savedProfile.body) as { ok?: boolean; profile?: { profileId?: string; protocols?: { atproto?: { handle?: string } } } };
    assert.strictEqual(savedProfileBody.ok, true);
    assert.strictEqual(savedProfileBody.profile?.profileId, 'alice.bsky.social');
    assert.strictEqual(savedProfileBody.profile?.protocols?.atproto?.handle, 'alice.bsky.social');
    assert.strictEqual(savedProfile.body.includes('app-pass-test'), false);

    const listed = await requestJson('GET', `${baseUrl}/api/vault/profiles`);
    assert.strictEqual(listed.statusCode, 200);
    const listedBody = JSON.parse(listed.body) as Array<{ profileId?: string }>;
    assert.ok(listedBody.some((profile) => profile.profileId === 'alice.bsky.social'));
    assert.strictEqual(listed.body.includes('app-pass-test'), false);
    assert.strictEqual(fs.existsSync(vaultPath), true);
    const persisted = fs.readFileSync(vaultPath, 'utf8');
    assert.ok(persisted.includes('alice.bsky.social'));
    assert.ok(persisted.includes('app-pass-test'));

    const mastodon = await requestJson('POST', `${baseUrl}/api/vault/profiles`, {
      bus: 'mastodon',
      handle: '@bob@social.example',
      secret: 'masto-token',
      instanceUrl: 'https://social.example',
    });
    assert.strictEqual(mastodon.statusCode, 200);
    const mastodonBody = JSON.parse(mastodon.body) as { profile?: { protocols?: { mastodon?: { instance?: string } } } };
    assert.strictEqual(mastodonBody.profile?.protocols?.mastodon?.instance, 'https://social.example');

    const queued = await requestJson('POST', `${baseUrl}/schedule`, {
      account: 'alice.bsky.social',
      message: 'vault account passthrough',
      targets: 'bluesky',
    });
    assert.strictEqual(queued.statusCode, 200);
    const scheduled = await requestJson('GET', `${baseUrl}/schedule`);
    assert.strictEqual(scheduled.statusCode, 200);
    const jobs = JSON.parse(scheduled.body) as Array<{ account?: string; message?: string }>;
    const matched = jobs.find((job) => job.message === 'vault account passthrough');
    assert.ok(matched);
    assert.strictEqual(matched?.account, 'alice.bsky.social');

    const fallback = await requestJson('POST', `${baseUrl}/schedule`, {
      message: 'fallback account',
      targets: 'bluesky',
    });
    assert.strictEqual(fallback.statusCode, 200);
    const afterFallback = JSON.parse((await requestJson('GET', `${baseUrl}/schedule`)).body) as Array<{ account?: string; message?: string }>;
    const fallbackJob = afterFallback.find((job) => job.message === 'fallback account');
    assert.ok(fallbackJob);
    assert.strictEqual(fallbackJob?.account, 'pennant');
  });

  console.log('[+] PASS: Waitlist intake, release checksums, and Hoist onboarding.');
}

main().catch((err) => {
  console.error('[-] Waitlist and UX test failed:', err);
  process.exit(1);
});
