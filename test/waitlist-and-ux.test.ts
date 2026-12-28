/**
 * Waitlist intake, release checksum copy, and Hoist onboarding checks.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { onRequestPost } from '../sites/pennant-landing/functions/api/subscribe.js';
import { onRequest as onWellKnownMcp } from '../sites/pennant-landing/functions/.well-known/mcp.json.js';
import { onRequest as onMcpWellKnown } from '../sites/pennant-landing/functions/mcp/.well-known/mcp.json.js';
import { onRequest as onWellKnownMiddleware } from '../sites/pennant-landing/functions/_middleware.js';
import { onRequest as onMcpCheckout } from '../sites/pennant-landing/functions/mcp/checkout.js';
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
  assert.strictEqual(again.store.size, 1);
  assert.strictEqual(again.store.get('subscriber:repeat@example.com'), firstRecord);
  assertStoredHeaders(repeatSignup);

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
  assert.ok(subscribeSource.includes('PENNANT_WAITLIST_KV'));
  assert.ok(subscribeSource.includes("source: 'pennant-landing'"));
  assert.ok(subscribeSource.includes('onRequestPost'));
  assert.ok(subscribeSource.includes('Cache-Control'));
  assert.ok(subscribeSource.includes('X-Content-Type-Options'));
  assert.ok(subscribeSource.includes('alreadySubscribed'));
  assert.ok(subscribeSource.includes('value.length > 254'));
  assertPlain(commentText(subscribeSource), 'subscribe comments');
  assertCredits(commentText(subscribeSource), 'subscribe comments');
  assert.strictEqual(subscribeSource.includes('\u2014'), false);

  const pkg = read('package.json');
  assert.ok(pkg.includes('node test/waitlist-and-ux.test.ts'));

  const landingPages = [
    read('sites/pennant-landing/index.html'),
    read('sites/pennant-landing/dist/index.html'),
  ];
  for (const page of landingPages) {
    assert.ok(page.includes(FOOTER));
    assert.ok(page.includes('content="Alan Woodyard"'));
    assertCredits(page, 'landing page');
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

  const robots = read('sites/pennant-landing/dist/robots.txt');
  const sitemap = read('sites/pennant-landing/dist/sitemap.xml');
  const security = read('sites/pennant-landing/dist/.well-known/security.txt');
  const landingHeaders = read('sites/pennant-landing/dist/_headers');
  const landingRedirects = read('sites/pennant-landing/_redirects');
  const distRedirects = read('sites/pennant-landing/dist/_redirects');
  const wellKnownCards = [
    read('sites/pennant-landing/.well-known/mcp.json'),
    read('sites/pennant-landing/dist/.well-known/mcp.json'),
    read('sites/pennant-landing/mcp/.well-known/mcp.json'),
    read('sites/pennant-landing/dist/mcp/.well-known/mcp.json'),
  ];
  assert.ok(robots.includes('User-agent: *'));
  assert.ok(robots.includes('Allow: /'));
  assert.ok(robots.includes('Sitemap: https://pennant.laylinedigital.com/sitemap.xml'));
  assert.ok(sitemap.includes('https://pennant.laylinedigital.com/'));
  assert.ok(sitemap.includes('https://pennant.laylinedigital.com/releases'));
  assert.ok(security.includes('Contact: mailto:pennant@laylinedigital.com'));
  assert.ok(security.includes('Canonical: https://pennant.laylinedigital.com/.well-known/security.txt'));
  assert.ok(landingHeaders.includes('/.well-known/mcp.json'));
  assert.ok(landingHeaders.includes('/mcp/.well-known/mcp.json'));
  assert.ok(landingHeaders.includes('Cache-Control: public, max-age=300'));
  assert.ok(landingHeaders.includes('Content-Type: application/json; charset=utf-8'));
  for (const file of [robots, sitemap, security]) {
    assertPlain(file, 'dist metadata');
    assertCredits(file, 'dist metadata');
  }
  for (const card of wellKnownCards) {
    const parsed = JSON.parse(card) as { version?: string; remotes?: Array<{ url?: string }>; discovery?: string };
    assert.strictEqual(parsed.version, '0.3.0');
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
    assert.ok(redirects.includes('/mcp/#pricing'));
    assert.strictEqual(redirects.includes('/index.html'), false);
  }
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
  assert.strictEqual(registry.version, '0.3.0');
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
    assert.ok(page.includes('content="Alan Woodyard"'));
    assertCredits(page, 'releases page');
    assert.strictEqual(page.includes('\u2014'), false);
    const sha = sliceBetween(page, '<!-- sha256-verify-start -->', '<!-- sha256-verify-end -->');
    assert.ok(sha.includes('certutil -hashfile'));
    assert.ok(sha.includes('sha256sum'));
    assertPlain(sha, 'sha256 instructions');
    assertCredits(sha, 'sha256 instructions');
    const tip = sliceBetween(page, '<!-- v4v-support-start -->', '<!-- v4v-support-end -->');
    assert.ok(tip.includes('Value-for-Value &amp; Supporter Tip Jar'));
    assert.ok(tip.includes('id="v4v-lightning-address"'));
    assert.ok(tip.includes(lightningAddress));
    assert.ok(tip.includes('id="btn-copy-v4v"'));
    assert.ok(tip.includes(`data-copy="${lightningAddress}"`));
    assert.ok(tip.includes(tipSvg));
    assert.ok(tip.includes('Studio ($49/yr)'));
    assert.ok(tip.includes('Agency ($149/yr)'));
    assert.ok(tip.includes('onCopyV4v'));
    assert.ok(page.includes('--card-bg'));
    assert.ok(page.includes('--font-mono'));
    assert.ok(page.includes('<h1>// PENNANT DISTRIBUTION DIRECTORY</h1>'));
    assertPlain(tip, 'v4v tip jar');
    assertCredits(tip, 'v4v tip jar');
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

  console.log('[+] PASS: Waitlist intake, release checksums, and Hoist onboarding.');
}

main().catch((err) => {
  console.error('[-] Waitlist and UX test failed:', err);
  process.exit(1);
});
