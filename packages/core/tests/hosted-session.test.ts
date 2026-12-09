/**
 * Hosted login session boundary.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import assert from 'node:assert';
import crypto from 'node:crypto';
import http from 'node:http';
import { HostedSessionBoundary, hashHostedSessionToken } from '../src/crypto/hosted-session.ts';
import { SessionVault } from '../src/crypto/session-vault.ts';

async function readInit(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  const first = await reader?.read();
  const text = new TextDecoder().decode(first?.value);
  await reader?.cancel();
  return text;
}

const NSEC_SECRET = 'nsec1secretkeyshouldneverleak000000000000000000000000000000';

function assertRedacted(body: string, token: string): void {
  const digest = hashHostedSessionToken(token).toString('hex');
  assert.strictEqual(body.includes(token), false);
  assert.strictEqual(body.includes(digest), false);
  assert.strictEqual(body.includes('secret-masto-token'), false);
  assert.strictEqual(body.includes(NSEC_SECRET), false);
  assert.strictEqual(body.includes('NostrSecret'), false);
}

async function main() {
  console.log('[*] Testing hosted session boundaries...');
  const boundary = new HostedSessionBoundary();
  const issuedDirect = boundary.issue('Brand-Alpha', { nowMs: 1_700_000_000_000 });
  const digest = hashHostedSessionToken(issuedDirect.token);
  assert.strictEqual(digest.length, 32);
  assert.ok(crypto.timingSafeEqual(digest, crypto.createHash('sha256').update(issuedDirect.token, 'utf8').digest()));
  assert.strictEqual(hashHostedSessionToken(`${issuedDirect.token}x`).equals(digest), false);
  const directView = boundary.publicView(issuedDirect.sessionId, 1_700_000_000_000);
  assert.ok(directView);
  assert.deepStrictEqual(
    Object.keys(directView).sort(),
    ['deployment', 'expiresAt', 'issuedAt', 'profileId', 'sessionId'],
  );
  assert.strictEqual(directView.profileId, 'brand-alpha');
  assert.strictEqual(directView.deployment, 'hosted');
  assertRedacted(JSON.stringify(boundary.listPublic(1_700_000_000_000)), issuedDirect.token);
  assert.deepStrictEqual(
    boundary.authenticate(issuedDirect.sessionId, issuedDirect.token, 1_700_000_000_000),
    { ok: true, profileId: 'brand-alpha' },
  );
  const rejected = boundary.authenticate(issuedDirect.sessionId, `${issuedDirect.token}x`, 1_700_000_000_000);
  assert.strictEqual(rejected.ok, false);

  const vault = new SessionVault();
  vault.registerProfile({
    profileId: 'brand-alpha',
    name: 'Brand Alpha',
    mastodon: {
      token: 'secret-masto-token-alpha-12345',
      instance: 'https://mastodon.social',
    },
    nostr: {
      nsec: NSEC_SECRET,
      npub: 'npub1examplepublic',
    },
  });
  vault.registerProfile({
    profileId: 'studio-beta',
    name: 'Studio Beta',
    mastodon: {
      token: 'secret-masto-token-beta-67890',
      instance: 'https://social.pennant.laylinedigital.com',
    },
  });

  assert.throws(() => vault.issueHostedSession('brand-alpha'), /hosted/);
  vault.setDeploymentMode('hosted');
  assert.throws(() => vault.issueHostedSession('missing-profile'), /not registered/);

  const issued = vault.issueHostedSession('brand-alpha');
  const pub = vault.hostedSessionPublic(issued.sessionId);
  assert.ok(pub);
  const publicJson = JSON.stringify(vault.listHostedSessions());
  assertRedacted(publicJson, issued.token);
  const publicProfiles = JSON.stringify(vault.listPublicProfiles());
  assert.strictEqual(publicProfiles.includes('secret-masto-token'), false);
  assert.strictEqual(publicProfiles.includes(NSEC_SECRET), false);
  assert.ok(publicProfiles.includes('npub1examplepublic'));
  assert.strictEqual(pub?.profileId, 'brand-alpha');
  assert.strictEqual(pub?.deployment, 'hosted');

  const server = http.createServer(async (req, res) => {
    const handled = await vault.handleStreamRequest(req, res);
    if (!handled) {
      res.writeHead(404);
      res.end('Not Found');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}/api/stream?profile=brand-alpha&column=col-1&protocol=mastodon`;

  const missing = await fetch(base);
  assert.strictEqual(missing.status, 401);
  assert.strictEqual((await missing.text()).includes('secret-masto-token'), false);

  const wrong = await fetch(base, { headers: { Authorization: `Bearer ${issued.sessionId}.not-the-token` } });
  assert.strictEqual(wrong.status, 401);

  const mismatch = await fetch(
    `http://127.0.0.1:${port}/api/stream?profile=studio-beta&column=col-1&protocol=mastodon`,
    { headers: { Authorization: `Bearer ${issued.sessionId}.${issued.token}` } },
  );
  assert.strictEqual(mismatch.status, 403);

  const ok = await fetch(base, { headers: { Authorization: `Bearer ${issued.sessionId}.${issued.token}` } });
  assert.strictEqual(ok.status, 200);
  assert.strictEqual(ok.headers.get('authorization'), null);
  const body = await readInit(ok);
  assert.ok(body.includes('event: init'));
  assertRedacted(body, issued.token);

  const activityPub = await fetch(
    `http://127.0.0.1:${port}/api/stream?profile=brand-alpha&column=col-ap&protocol=activitypub`,
    { headers: { Authorization: `Bearer ${issued.sessionId}.${issued.token}` } },
  );
  assert.strictEqual(activityPub.status, 200);
  assert.strictEqual(activityPub.headers.get('x-pennant-upstream-protocol'), 'mastodon');
  assertRedacted(await readInit(activityPub), issued.token);

  const expiredIssue = vault.issueHostedSession('brand-alpha', { ttlMs: -1 });
  const expired = await fetch(base, {
    headers: { Authorization: `Bearer ${expiredIssue.sessionId}.${expiredIssue.token}` },
  });
  assert.strictEqual(expired.status, 401);
  assert.ok((await expired.text()).includes('expired'));

  vault.setDeploymentMode('self-hosted');
  const selfHosted = await fetch(base);
  assert.strictEqual(selfHosted.status, 200);
  assertRedacted(await readInit(selfHosted), issued.token);
  assertRedacted(JSON.stringify(vault.listHostedSessions()), issued.token);

  vault.setDeploymentMode('local');
  const local = await fetch(base);
  assert.strictEqual(local.status, 200);
  const localBody = await readInit(local);
  assertRedacted(localBody, issued.token);
  const localActivityPub = await fetch(
    `http://127.0.0.1:${port}/api/stream?profile=brand-alpha&column=col-local-ap&protocol=activitypub`,
  );
  assert.strictEqual(localActivityPub.status, 200);
  assert.strictEqual(localActivityPub.headers.get('x-pennant-upstream-protocol'), 'mastodon');
  assertRedacted(await readInit(localActivityPub), issued.token);

  server.close();
  console.log('[+] PASS: Hosted sessions stay on the server and local posting still streams.');
}

main().catch((err) => {
  console.error('[-] Hosted session test failed:', err);
  process.exit(1);
});
