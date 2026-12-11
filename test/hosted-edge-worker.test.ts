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
import { HostedSessionBoundary, hashHostedSessionToken } from '../packages/core/src/crypto/hosted-session.ts';
import {
  DEFAULT_DEV_AUTH_SECRET,
  DEFAULT_DEV_ENCRYPTION_KEY,
  DEFAULT_NOSTR_RELAYS,
  decryptAppPassword,
  encryptAppPassword,
  preSignNostrNote,
} from '../packages/core/src/scheduler/edge-bridge.ts';
import worker from '../workers/hosted-relay/src/index.ts';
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
  };
}

async function send(
  env: HostedRelayBindings,
  pathname: string,
  init: RequestInit,
): Promise<{ status: number; text: string; body: Record<string, unknown> | null }> {
  const response = await worker.fetch(new Request(`https://pennant-hosted-relay.test${pathname}`, init), env);
  const text = await response.text();
  let body: Record<string, unknown> | null = null;
  if (text) {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      body = parsed as Record<string, unknown>;
    }
  }
  return { status: response.status, text, body };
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
  assert.ok(toml.includes('*/5 * * * *'));
  assert.ok(toml.includes('src/index.ts'));
  assert.ok(packageJson.includes('node test/hosted-edge-worker.test.ts'));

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
  assert.strictEqual(swept.length, 1);
  assert.strictEqual(swept[0].status, 'processing');
  assert.strictEqual(swept[0].jobId, jobId);
  assert.ok(kv.dump().includes('Future edge note'));
  assert.ok(kv.dump().includes('"status":"pending"'));

  console.log('[+] PASS: Hosted edge sessions, encrypted jobs, and unauthorized rejection.');
}

function failAndExit(err: unknown): void {
  console.error('[-] Hosted edge worker test failed:', err);
  process.exit(1);
}

main().catch(failAndExit);
