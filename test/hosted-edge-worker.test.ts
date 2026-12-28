/**
 * Hosted edge relay session and job checks.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendAttributionFooter, matrixAttributionHtml } from '../packages/core/src/attribution/protocol-badge.ts';
import { HostedSessionBoundary, hashHostedSessionToken } from '../packages/core/src/crypto/hosted-session.ts';
import {
  DEFAULT_DEV_AUTH_SECRET,
  DEFAULT_DEV_ENCRYPTION_KEY,
  DEFAULT_NOSTR_RELAYS,
  decryptAppPassword,
  encryptAppPassword,
  preSignNostrNote,
} from '../packages/core/src/scheduler/edge-bridge.ts';
import worker, { MAX_BODY_BYTES } from '../workers/hosted-relay/src/index.ts';
import type { HostedKv, HostedRelayBindings } from '../workers/hosted-relay/src/index.ts';

const NSEC = 'nsec1vl029mgpspedva04g90vltkh6fvh240eqtv9xxl2xknz82kr939q9cv358';
const PLAIN_PASS = 'plain-bsky-pass-ZZ91';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

class MemoryKv implements HostedKv {
  private rows = new Map<string, string>();

  async get(key: string): Promise<string | null> {
    return this.rows.has(key) ? this.rows.get(key) || null : null;
  }

  async put(key: string, value: string): Promise<void> {
    this.rows.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.rows.delete(key);
  }

  dump(): string {
    const parts: string[] = [];
    for (const [key, value] of this.rows.entries()) {
      parts.push(`${key}=${value}`);
    }
    return parts.join('\n');
  }
}

function bindings(kv: MemoryKv): HostedRelayBindings {
  return {
    PENNANT_HOSTED_KV: kv,
    RELAY_AUTH_SECRET: DEFAULT_DEV_AUTH_SECRET,
    RELAY_ENCRYPTION_KEY: DEFAULT_DEV_ENCRYPTION_KEY,
    fetchImpl: (async (input, init) => {
      const url = String(input);
      if (url.includes('/xrpc/com.atproto.server.createSession')) {
        const body = JSON.parse(String(init?.body || '{}')) as { identifier?: string; password?: string };
        assert.strictEqual(body.identifier, 'brand-alpha.bsky.social');
        assert.strictEqual(body.password, PLAIN_PASS);
        assert.strictEqual(String((init?.headers as Record<string, string> | undefined)?.Authorization || ''), '');
        return new Response(JSON.stringify({
          accessJwt: 'session-jwt',
          did: 'did:plc:brandalpha',
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/xrpc/com.atproto.repo.createRecord')) {
        const auth = String((init?.headers as Record<string, string> | undefined)?.Authorization || '');
        assert.strictEqual(auth, 'Bearer session-jwt');
        return new Response(JSON.stringify({
          uri: 'at://did:plc:brandalpha/app.bsky.feed.post/3kedge',
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ error: 'unexpected' }), { status: 404 });
    }) as typeof fetch,
    publishNostrImpl: async (relay) => ({ relay, ok: true, message: 'accepted' }),
  };
}

function assertNoLeak(text: string): void {
  assert.strictEqual(text.includes('SyntaxError'), false);
  assert.strictEqual(text.includes('Unexpected token'), false);
  assert.strictEqual(text.includes('\n    at '), false);
}

function flipLastHex(envelope: string): string {
  const chars = envelope.split('');
  const last = chars.length - 1;
  chars[last] = chars[last] === 'a' ? 'b' : 'a';
  return chars.join('');
}

function assertMatrixEscaped(payload: string): void {
  const html = matrixAttributionHtml(appendAttributionFooter(payload, 'matrix'));
  const stripped = html
    .replaceAll('<p>', '')
    .replaceAll('</p>', '')
    .replaceAll('<br/>', '')
    .replace(/<a href="https:\/\/matrix\.to\/#\/[^"]+">/g, '')
    .replaceAll('</a>', '');
  assert.strictEqual(stripped.includes('<'), false, payload);
  assert.strictEqual(stripped.includes('>'), false, payload);
  assert.strictEqual(/href\s*=\s*["']?\s*javascript:/i.test(html), false, payload);
  assert.ok(html.includes('Alan Woodyard'), payload);
  assert.strictEqual(html.includes('\u2014'), false, payload);
  assert.strictEqual(html.includes(['M', 'eridian'].join('')), false, payload);
}

async function send(
  env: HostedRelayBindings,
  pathname: string,
  init: RequestInit,
): Promise<{ status: number; text: string; body: Record<string, unknown> | null; headers: Headers }> {
  const response = await worker.fetch(new Request(`https://pennant-hosted-relay.test${pathname}`, init), env);
  const text = await response.text();
  assert.strictEqual(response.headers.get('cache-control'), 'no-store');
  assert.strictEqual(response.headers.get('x-content-type-options'), 'nosniff');
  assert.strictEqual(response.headers.get('access-control-allow-origin'), null);
  assert.ok((response.headers.get('content-type') || '').startsWith('application/json'));
  if (response.status === 405) {
    const allow = response.headers.get('allow');
    assert.ok(allow === 'GET' || allow === 'POST');
  }
  let body: Record<string, unknown> | null = null;
  if (text) {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      body = parsed as Record<string, unknown>;
    }
  }
  return { status: response.status, text, body, headers: response.headers };
}

function publicKeys(body: Record<string, unknown> | null): string[] {
  return Object.keys(body || {}).sort();
}

async function main(): Promise<void> {
  console.log('[*] Testing hosted edge worker...');
  const workerSource = fs.readFileSync(path.join(root, 'workers', 'hosted-relay', 'src', 'index.ts'), 'utf8');
  const toml = fs.readFileSync(path.join(root, 'workers', 'hosted-relay', 'wrangler.toml'), 'utf8');
  const packageJson = fs.readFileSync(path.join(root, 'package.json'), 'utf8');
  assert.ok(workerSource.includes('Alan Woodyard <alan@alanwoodyard.com>'));
  assert.ok(workerSource.includes('hashHostedSessionToken'));
  assert.strictEqual(workerSource.includes(['M', 'eridian'].join('')), false);
  assert.strictEqual(toml.includes(['M', 'eridian'].join('')), false);
  assert.strictEqual(workerSource.includes('\u2014'), false);
  assert.strictEqual(toml.includes('\u2014'), false);
  assert.ok(toml.includes('PENNANT_HOSTED_KV'));
  assert.ok(toml.includes('35725e4482c741a49e9ed251a8f67029'));
  assert.strictEqual(/id\s*=\s*["']placeholder["']/i.test(toml), false);
  assert.ok(toml.includes('*/5 * * * *'));
  assert.ok(workerSource.includes('127.0.0.1:7420'));
  assert.ok(workerSource.includes('com.atproto.server.createSession'));
  assert.ok(toml.includes('src/index.ts'));
  assert.ok(packageJson.includes('node test/hosted-edge-worker.test.ts'));
  assert.ok(workerSource.includes("headers.set('X-Content-Type-Options', 'nosniff')"));
  assert.ok(workerSource.includes("headers.set('Cache-Control', 'no-store')"));
  assert.ok(workerSource.includes('timingSafeEqual'));
  assert.ok(workerSource.includes("createHash('sha256')"));
  assert.strictEqual(workerSource.includes('Access-Control-Allow-Origin'), false);
  assert.strictEqual(MAX_BODY_BYTES, 65536);

  const kv = new MemoryKv();
  const env = bindings(kv);
  const boundary = new HostedSessionBoundary();
  const issued = boundary.issue('Brand-Alpha', {
    nowMs: Date.parse('2026-12-10T12:00:00.000Z'),
  });
  const digest = hashHostedSessionToken(issued.token).toString('hex');

  const missing = await send(env, '/api/session/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ profileId: 'brand-alpha' }),
  });
  assert.strictEqual(missing.status, 401);
  assert.strictEqual(missing.body?.error, 'Hosted session required');

  const badSecret = await send(env, '/api/session/verify', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer relay-secret-rejected',
    },
    body: JSON.stringify({
      sessionId: issued.sessionId,
      token: issued.token,
      profileId: 'brand-alpha',
    }),
  });
  assert.strictEqual(badSecret.status, 401);
  assert.strictEqual(badSecret.body?.error, 'Relay authorization rejected');
  assert.strictEqual(kv.dump().includes(issued.token), false);

  const enrolled = await send(env, '/api/session/verify', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${DEFAULT_DEV_AUTH_SECRET}`,
    },
    body: JSON.stringify({
      sessionId: issued.sessionId,
      token: issued.token,
      profileId: 'Brand-Alpha',
      issuedAt: '2026-12-10T12:00:00.000Z',
      expiresAt: '2099-01-01T00:00:00.000Z',
    }),
  });
  assert.strictEqual(enrolled.status, 200);
  assert.deepStrictEqual(publicKeys(enrolled.body), ['deployment', 'expiresAt', 'issuedAt', 'profileId', 'sessionId']);
  assert.strictEqual(enrolled.body?.profileId, 'brand-alpha');
  assert.strictEqual(enrolled.body?.deployment, 'hosted');
  assert.strictEqual(enrolled.body?.sessionId, issued.sessionId);
  assert.strictEqual(enrolled.text.includes(issued.token), false);
  assert.strictEqual(enrolled.text.includes(digest), false);
  assert.ok(kv.dump().includes(digest));
  assert.strictEqual(kv.dump().includes(issued.token), false);
  assert.strictEqual(kv.dump().includes(DEFAULT_DEV_AUTH_SECRET), false);

  const me = await send(env, '/api/session/me', {
    method: 'GET',
    headers: { Authorization: `Bearer ${issued.sessionId}.${issued.token}` },
  });
  assert.strictEqual(me.status, 200);
  assert.strictEqual(me.body?.profileId, 'brand-alpha');
  assert.strictEqual(me.body?.deployment, 'hosted');
  assert.strictEqual(me.text.includes(issued.token), false);
  assert.strictEqual(me.text.includes(digest), false);

  const wrong = await send(env, '/api/session/me', {
    method: 'GET',
    headers: { Authorization: `Bearer ${issued.sessionId}.${issued.token}x` },
  });
  assert.strictEqual(wrong.status, 401);
  assert.strictEqual(wrong.body?.error, 'Session token rejected');
  assert.ok(kv.dump().includes(digest));
  assert.strictEqual(kv.dump().includes(`${issued.token}x`), false);

  const meAgain = await send(env, '/api/session/me', {
    method: 'GET',
    headers: { Authorization: `Bearer ${issued.sessionId}.${issued.token}` },
  });
  assert.strictEqual(meAgain.status, 200);

  const bearerIssued = boundary.issue('studio-beta');
  const bearerEnroll = await send(env, '/api/session/verify', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${bearerIssued.sessionId}.${bearerIssued.token}`,
    },
    body: JSON.stringify({ profileId: 'Studio-Beta' }),
  });
  assert.strictEqual(bearerEnroll.status, 200);
  assert.strictEqual(bearerEnroll.body?.profileId, 'studio-beta');
  const bearerIssuedMs = Date.parse(String(bearerEnroll.body?.issuedAt));
  const bearerExpiresMs = Date.parse(String(bearerEnroll.body?.expiresAt));
  assert.strictEqual(bearerExpiresMs - bearerIssuedMs, 12 * 60 * 60 * 1000);
  assert.strictEqual(kv.dump().includes(bearerIssued.token), false);

  const expired = await send(env, '/api/session/verify', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${DEFAULT_DEV_AUTH_SECRET}`,
    },
    body: JSON.stringify({
      sessionId: boundary.issue('brand-alpha').sessionId,
      token: 'expired-token-value',
      profileId: 'brand-alpha',
      expiresAt: '2020-01-01T00:00:00.000Z',
    }),
  });
  assert.strictEqual(expired.status, 401);
  assert.strictEqual(expired.body?.error, 'Session expired');
  assert.strictEqual(kv.dump().includes('expired-token-value'), false);

  const dueAt = new Date(Date.now() - 60_000).toISOString();
  const laterAt = new Date(Date.now() + 3_600_000).toISOString();
  const signed = preSignNostrNote('Due edge note', NSEC, dueAt, DEFAULT_NOSTR_RELAYS);
  const encrypted = await encryptAppPassword(PLAIN_PASS, DEFAULT_DEV_ENCRYPTION_KEY);
  const payload = {
    tenantId: 'brand-alpha',
    scheduledAt: dueAt,
    targets: ['nostr', 'bsky'],
    bsky: {
      identifier: 'brand-alpha.bsky.social',
      appPasswordEncrypted: encrypted,
      text: 'Due edge note',
    },
    nostr: {
      signedEventJson: signed.signedEventJson,
      relays: signed.relays,
    },
  };

  const deniedJob = await send(env, '/api/edge/jobs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  assert.strictEqual(deniedJob.status, 401);
  assert.strictEqual(deniedJob.body?.error, 'Authorization required');
  assert.strictEqual(kv.dump().includes(encrypted), false);

  const deniedSecret = await send(env, '/api/edge/jobs', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer not-the-relay-secret',
    },
    body: JSON.stringify(payload),
  });
  assert.strictEqual(deniedSecret.status, 401);
  assert.strictEqual(deniedSecret.body?.error, 'Relay authorization rejected');

  const deniedDue = await send(env, '/api/edge/jobs/due', { method: 'GET' });
  assert.strictEqual(deniedDue.status, 401);
  assert.strictEqual(deniedDue.body?.error, 'Authorization required');

  const queued = await send(env, '/api/edge/jobs', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${DEFAULT_DEV_AUTH_SECRET}`,
    },
    body: JSON.stringify(payload),
  });
  assert.strictEqual(queued.status, 201);
  assert.strictEqual(queued.body?.success, true);
  assert.strictEqual(queued.body?.status, 'pending');
  assert.strictEqual(typeof queued.body?.jobId, 'string');
  assert.strictEqual(queued.text.includes(PLAIN_PASS), false);
  assert.strictEqual(queued.text.includes(NSEC), false);
  assert.strictEqual(queued.text.includes(issued.token), false);
  const jobId = String(queued.body?.jobId);

  const futureSigned = preSignNostrNote('Future edge note', NSEC, laterAt, DEFAULT_NOSTR_RELAYS);
  const future = await send(env, '/api/edge/jobs', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${issued.sessionId}.${issued.token}`,
    },
    body: JSON.stringify({
      scheduledAt: laterAt,
      nostr: {
        signedEventJson: futureSigned.signedEventJson,
        relays: futureSigned.relays,
      },
    }),
  });
  assert.strictEqual(future.status, 201);
  assert.strictEqual(future.body?.tenantId, 'brand-alpha');

  const plainRejected = await send(env, '/api/edge/jobs', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${DEFAULT_DEV_AUTH_SECRET}`,
    },
    body: JSON.stringify({
      scheduledAt: dueAt,
      bsky: {
        identifier: 'brand-alpha.bsky.social',
        appPasswordEncrypted: PLAIN_PASS,
        text: 'nope',
      },
    }),
  });
  assert.strictEqual(plainRejected.status, 400);
  assert.strictEqual(kv.dump().includes(PLAIN_PASS), false);

  const due = await send(env, '/api/edge/jobs/due', {
    method: 'GET',
    headers: { Authorization: `Bearer ${DEFAULT_DEV_AUTH_SECRET}` },
  });
  assert.strictEqual(due.status, 200);
  const dueJobs = due.body?.jobs as Array<Record<string, unknown>>;
  assert.strictEqual(dueJobs.length, 1);
  assert.strictEqual(dueJobs[0].jobId, jobId);
  assert.strictEqual(dueJobs[0].status, 'pending');
  const dueBsky = dueJobs[0].bsky as { appPasswordEncrypted: string; identifier: string };
  const dueNostr = dueJobs[0].nostr as { signedEventJson: string; relays: string[] };
  assert.strictEqual(dueBsky.identifier, 'brand-alpha.bsky.social');
  assert.strictEqual(dueBsky.appPasswordEncrypted, encrypted);
  assert.deepStrictEqual(dueNostr.relays, DEFAULT_NOSTR_RELAYS);
  assert.strictEqual(await decryptAppPassword(dueBsky.appPasswordEncrypted, DEFAULT_DEV_ENCRYPTION_KEY), PLAIN_PASS);
  assert.strictEqual(JSON.parse(dueNostr.signedEventJson).id, signed.signedEvent.id);
  assert.strictEqual(due.text.includes(PLAIN_PASS), false);
  assert.strictEqual(due.text.includes(NSEC), false);
  assert.strictEqual(kv.dump().includes(NSEC), false);
  assert.strictEqual(kv.dump().includes(PLAIN_PASS), false);
  assert.strictEqual(kv.dump().includes(issued.token), false);
  assert.ok(kv.dump().includes(encrypted));

  await worker.scheduled({ cron: '*/5 * * * *', scheduledTime: Date.now() }, env);
  const afterSweep = await send(env, '/api/edge/jobs/due', {
    method: 'GET',
    headers: { Authorization: `Bearer ${issued.sessionId}.${issued.token}` },
  });
  const swept = afterSweep.body?.jobs as Array<Record<string, unknown>>;
  assert.strictEqual(afterSweep.status, 200);
  assert.strictEqual(swept.length, 0);
  const fired = await send(env, `/api/v1/job/${jobId}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${DEFAULT_DEV_AUTH_SECRET}` },
  });
  assert.strictEqual(fired.status, 200);
  assert.strictEqual(fired.body?.status, 'dispatched');
  assert.strictEqual(fired.body?.jobId, jobId);
  assert.strictEqual(fired.text.includes(PLAIN_PASS), false);
  assert.strictEqual(fired.text.includes(NSEC), false);
  assert.ok(kv.dump().includes('Future edge note'));
  assert.ok(kv.dump().includes('"status":"pending"'));
  assert.ok(kv.dump().includes('"status":"dispatched"'));

  const malformedBearers = [
    'Bearer',
    'Bearer ',
    'Basic abcdefghijklmnop',
    `Bearer ${issued.sessionId}.`,
    `Bearer ${issued.sessionId}.${issued.token} trailing`,
    'Bearer %%%',
  ];
  for (const authorization of malformedBearers) {
    const malformed = await send(env, '/api/session/me', {
      method: 'GET',
      headers: { Authorization: authorization },
    });
    assert.strictEqual(malformed.status, 401, authorization);
    assert.strictEqual(malformed.body?.error, 'Relay authorization rejected');
    assertNoLeak(malformed.text);
    assert.strictEqual(malformed.text.includes(issued.token), false);
  }

  try {
    const bombed = await send(env, '/api/session/me', {
      method: 'GET',
      headers: { Authorization: 'Bearer secret\r\nX-Injected: 1' },
    });
    assert.strictEqual(bombed.status, 401);
    assert.strictEqual(bombed.text.includes('X-Injected'), false);
    assertNoLeak(bombed.text);
  } catch (err) {
    assert.ok(err instanceof Error);
  }

  const putVerify = await send(env, '/api/session/verify', {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${DEFAULT_DEV_AUTH_SECRET}`,
    },
    body: JSON.stringify({ profileId: 'brand-alpha' }),
  });
  assert.strictEqual(putVerify.status, 405);
  assert.strictEqual(putVerify.headers.get('allow'), 'POST');
  assert.strictEqual(putVerify.body?.error, 'Method not allowed');

  const postMe = await send(env, '/api/session/me', { method: 'POST' });
  assert.strictEqual(postMe.status, 405);
  assert.strictEqual(postMe.headers.get('allow'), 'GET');

  const optionsJobs = await send(env, '/api/edge/jobs', { method: 'OPTIONS' });
  assert.strictEqual(optionsJobs.status, 405);
  assert.strictEqual(optionsJobs.headers.get('allow'), 'POST');
  assert.strictEqual(optionsJobs.headers.get('access-control-allow-origin'), null);

  const badJson = await send(env, '/api/session/verify', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${DEFAULT_DEV_AUTH_SECRET}`,
    },
    body: '{"sessionId":',
  });
  assert.strictEqual(badJson.status, 400);
  assert.strictEqual(badJson.body?.error, 'Invalid JSON body');
  assertNoLeak(badJson.text);

  const oversized = JSON.stringify({ scheduledAt: dueAt, blob: 'A'.repeat(MAX_BODY_BYTES) });
  assert.ok(Buffer.byteLength(oversized, 'utf8') > MAX_BODY_BYTES);
  const tooBig = await send(env, '/api/edge/jobs', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${DEFAULT_DEV_AUTH_SECRET}`,
    },
    body: oversized,
  });
  assert.strictEqual(tooBig.status, 413);
  assert.strictEqual(tooBig.body?.error, 'Request body exceeds the hosted relay limit');
  assertNoLeak(tooBig.text);

  const streamBody = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(oversized));
      controller.close();
    },
  });
  const streamed = await worker.fetch(new Request('https://pennant-hosted-relay.test/api/edge/jobs', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${DEFAULT_DEV_AUTH_SECRET}`,
    },
    body: streamBody,
    duplex: 'half',
  } as RequestInit & { duplex: 'half' }), env);
  const streamedText = await streamed.text();
  assert.strictEqual(streamed.status, 413);
  assert.ok(streamedText.includes('Request body exceeds the hosted relay limit'));
  assert.strictEqual(streamed.headers.get('x-content-type-options'), 'nosniff');
  assert.strictEqual(streamed.headers.get('cache-control'), 'no-store');
  assertNoLeak(streamedText);

  const gamma = boundary.issue('brand-gamma');
  const proto = await send(env, '/api/session/verify', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${DEFAULT_DEV_AUTH_SECRET}`,
    },
    body: `{"sessionId":"${gamma.sessionId}","token":"${gamma.token}","profileId":"brand-gamma","__proto__":{"polluted":"yes"},"constructor":{"evil":"yes"}}`,
  });
  assert.strictEqual(proto.status, 200);
  assert.strictEqual(proto.body?.profileId, 'brand-gamma');
  assert.strictEqual(({} as { polluted?: string }).polluted, undefined);
  assert.strictEqual(kv.dump().includes('"polluted"'), false);
  assert.strictEqual(proto.text.includes(gamma.token), false);

  const aging = boundary.issue('brand-expire');
  const enrolledAging = await send(env, '/api/session/verify', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${DEFAULT_DEV_AUTH_SECRET}`,
    },
    body: JSON.stringify({
      sessionId: aging.sessionId,
      token: aging.token,
      profileId: 'brand-expire',
      expiresAt: '2099-01-01T00:00:00.000Z',
    }),
  });
  assert.strictEqual(enrolledAging.status, 200);
  const storedRaw = await kv.get(`sessions:${aging.sessionId}`);
  assert.ok(storedRaw);
  const stored = JSON.parse(storedRaw) as { expiresAt: string };
  stored.expiresAt = '2000-01-01T00:00:00.000Z';
  await kv.put(`sessions:${aging.sessionId}`, JSON.stringify(stored));
  const aged = await send(env, '/api/session/me', {
    method: 'GET',
    headers: { Authorization: `Bearer ${aging.sessionId}.${aging.token}` },
  });
  assert.strictEqual(aged.status, 401);
  assert.strictEqual(aged.body?.error, 'Session expired');
  assert.strictEqual(await kv.get(`sessions:${aging.sessionId}`), null);
  assert.strictEqual(aged.text.includes(aging.token), false);

  const tampered = flipLastHex(encrypted);
  const tamperJob = await send(env, '/api/edge/jobs', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${DEFAULT_DEV_AUTH_SECRET}`,
    },
    body: JSON.stringify({
      scheduledAt: dueAt,
      bsky: {
        identifier: 'brand-alpha.bsky.social',
        appPasswordEncrypted: tampered,
        text: 'tampered envelope',
      },
    }),
  });
  assert.strictEqual(tamperJob.status, 400);
  assert.strictEqual(tamperJob.body?.error, 'Bluesky credential envelope rejected');
  assert.strictEqual(kv.dump().includes(tampered.toLowerCase()), false);
  assert.strictEqual(tamperJob.text.includes(PLAIN_PASS), false);
  assertNoLeak(tamperJob.text);

  const forged = `${'11'.repeat(12)}:${'22'.repeat(32)}`;
  const forgedBody = JSON.stringify({
    scheduledAt: dueAt,
    bsky: {
      identifier: 'brand-alpha.bsky.social',
      appPasswordEncrypted: forged,
      text: 'forged envelope',
    },
  });
  const forgedJob = await send(env, '/api/edge/jobs', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${DEFAULT_DEV_AUTH_SECRET}`,
    },
    body: forgedBody,
  });
  assert.strictEqual(forgedJob.status, 400);
  assert.strictEqual(forgedJob.body?.error, 'Bluesky credential envelope rejected');
  const forgedAgain = await send(env, '/api/edge/jobs', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${DEFAULT_DEV_AUTH_SECRET}`,
    },
    body: forgedBody,
  });
  assert.strictEqual(forgedAgain.status, 400);
  assert.strictEqual(forgedAgain.body?.error, 'Bluesky credential envelope rejected');
  assert.strictEqual(kv.dump().includes(forged), false);

  const odd = await send(env, '/api/edge/jobs', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${DEFAULT_DEV_AUTH_SECRET}`,
    },
    body: JSON.stringify({
      scheduledAt: dueAt,
      bsky: {
        identifier: 'brand-alpha.bsky.social',
        appPasswordEncrypted: `${'ab'.repeat(12)}:${'c'.repeat(33)}`,
        text: 'odd envelope',
      },
    }),
  });
  assert.strictEqual(odd.status, 400);
  assert.strictEqual(odd.body?.error, 'Bluesky credential must be an AES-256-GCM envelope');

  const replay = await send(env, '/api/edge/jobs', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${DEFAULT_DEV_AUTH_SECRET}`,
    },
    body: JSON.stringify(payload),
  });
  assert.strictEqual(replay.status, 400);
  assert.strictEqual(replay.body?.error, 'Bluesky credential envelope replay rejected');
  assert.strictEqual(replay.text.includes(PLAIN_PASS), false);
  assert.strictEqual(replay.text.includes(NSEC), false);

  const replayUpper = await send(env, '/api/edge/jobs', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${DEFAULT_DEV_AUTH_SECRET}`,
    },
    body: JSON.stringify({
      ...payload,
      bsky: {
        ...payload.bsky,
        appPasswordEncrypted: encrypted.toUpperCase(),
      },
    }),
  });
  assert.strictEqual(replayUpper.status, 400);
  assert.strictEqual(replayUpper.body?.error, 'Bluesky credential envelope replay rejected');

  const noKey = new MemoryKv();
  const refused = await send({
    PENNANT_HOSTED_KV: noKey,
    RELAY_AUTH_SECRET: DEFAULT_DEV_AUTH_SECRET,
  }, '/api/edge/jobs', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${DEFAULT_DEV_AUTH_SECRET}`,
    },
    body: JSON.stringify({
      scheduledAt: dueAt,
      bsky: {
        identifier: 'brand-alpha.bsky.social',
        appPasswordEncrypted: encrypted,
        text: 'missing key',
      },
    }),
  });
  assert.strictEqual(refused.status, 400);
  assert.strictEqual(refused.body?.error, 'Bluesky credential envelope rejected');
  assert.strictEqual(noKey.dump().includes(encrypted), false);
  assert.strictEqual(noKey.dump().includes(PLAIN_PASS), false);

  for (const injection of [
    '<script>alert(1)</script>',
    '<img src=x onerror=alert(1)>',
    '<a href="javascript:alert(1)">click</a>',
    '</p><script>alert(1)</script><p>',
    '<svg/onload=alert(1)>',
    '"><img src=x onerror=alert(1)>',
    '@evil:example.com" onmouseover="alert(1)',
    'javascript:alert(1)',
    '<iframe src="https://evil.example/phish"></iframe>',
  ]) {
    assertMatrixEscaped(injection);
  }

  const dueAfter = await send(env, '/api/edge/jobs/due', {
    method: 'GET',
    headers: { Authorization: `Bearer ${DEFAULT_DEV_AUTH_SECRET}` },
  });
  const dueAfterJobs = dueAfter.body?.jobs as Array<Record<string, unknown>>;
  assert.strictEqual(dueAfter.status, 200);
  assert.strictEqual(dueAfterJobs.length, 0);
  assert.strictEqual(dueAfter.text.includes(PLAIN_PASS), false);
  assert.strictEqual(dueAfter.text.includes(NSEC), false);

  const baselineDenied = await send(env, '/api/v1/schedule', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${DEFAULT_DEV_AUTH_SECRET}`,
    },
    body: JSON.stringify({
      scheduledAt: laterAt,
      tier: 'baseline',
      nostr: {
        signedEventJson: futureSigned.signedEventJson,
        relays: futureSigned.relays,
      },
    }),
  });
  assert.strictEqual(baselineDenied.status, 403);
  assert.strictEqual(baselineDenied.body?.error, 'Paid hosted tier required');

  const studioQueued = await send(env, '/api/v1/schedule', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${issued.sessionId}.${issued.token}`,
    },
    body: JSON.stringify({
      scheduledAt: laterAt,
      tier: 'pennant-studio',
      nostr: {
        signedEventJson: preSignNostrNote('Studio edge note', NSEC, laterAt, DEFAULT_NOSTR_RELAYS).signedEventJson,
        relays: DEFAULT_NOSTR_RELAYS,
      },
    }),
  });
  assert.strictEqual(studioQueued.status, 201);
  assert.strictEqual(studioQueued.body?.tier, 'pennant-studio');

  console.log('[+] PASS: Hosted edge sessions, encrypted jobs, and unauthorized rejection.');
}

function failAndExit(err: unknown): void {
  console.error('[-] Hosted edge worker test failed:', err);
  process.exit(1);
}

main().catch(failAndExit);
