/**
 * Hosted login session boundary.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import assert from 'node:assert';
import http from 'node:http';
import { SessionVault } from '../src/crypto/session-vault.ts';

async function readInit(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  const first = await reader?.read();
  const text = new TextDecoder().decode(first?.value);
  await reader?.cancel();
  return text;
}

async function main() {
  console.log('[*] Testing hosted session boundaries...');
  const vault = new SessionVault();
  vault.registerProfile({
    profileId: 'brand-alpha',
    name: 'Brand Alpha',
    mastodon: {
      token: 'secret-masto-token-alpha-12345',
      instance: 'https://mastodon.social',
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
  assert.strictEqual(publicJson.includes(issued.token), false);
  assert.strictEqual(publicJson.includes('secret-masto-token'), false);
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
  assert.strictEqual(body.includes(issued.token), false);
  assert.strictEqual(body.includes('secret-masto-token-alpha-12345'), false);

  const expiredIssue = vault.issueHostedSession('brand-alpha', { ttlMs: -1 });
  const expired = await fetch(base, {
    headers: { Authorization: `Bearer ${expiredIssue.sessionId}.${expiredIssue.token}` },
  });
  assert.strictEqual(expired.status, 401);
  assert.ok((await expired.text()).includes('expired'));

  vault.setDeploymentMode('self-hosted');
  const selfHosted = await fetch(base);
  assert.strictEqual(selfHosted.status, 200);
  await selfHosted.body?.cancel();

  vault.setDeploymentMode('local');
  const local = await fetch(base);
  assert.strictEqual(local.status, 200);
  const localBody = await readInit(local);
  assert.strictEqual(localBody.includes('secret-masto-token-alpha-12345'), false);

  server.close();
  console.log('[+] PASS: Hosted sessions stay on the server and local posting still streams.');
}

main().catch((err) => {
  console.error('[-] Hosted session test failed:', err);
  process.exit(1);
});
