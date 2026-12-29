/**
 * Fleet command coverage: quad-protocol validation, queue transitions, and API/CLI errors.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import assert from 'node:assert';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { handleBroadcastIngestRequest } from '../packages/core/src/adapters/fleet-ingest.ts';
import { matrixAttributionHtml } from '../packages/core/src/attribution/protocol-badge.ts';
import {
  countGraphemes,
  executeFleetCommand,
  handleFleetHttp,
  isLoopbackAddress,
  runFleetCli,
  transitionQueueStatus,
  validateQuadPayload,
} from '../packages/core/src/fleet/fleet-command.ts';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LAUNCHER_SCRIPT = path.join(ROOT_DIR, 'pennant-launcher.js');

function launcherSchema(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE broadcast_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account TEXT NOT NULL,
      message TEXT NOT NULL,
      url TEXT,
      image_path TEXT,
      targets TEXT NOT NULL,
      scheduled_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      published_at TEXT,
      receipts TEXT,
      error TEXT,
      edge_job_id TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
  `);
  return db;
}

function legacyDaemonSchema(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE broadcast_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      status TEXT NOT NULL CHECK(status IN ('pending', 'staging', 'dispatched', 'partial', 'failed', 'synced_edge')),
      scheduled_for TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0
    );
  `);
  return db;
}

function postJson(url: string, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: any }> {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  }).then(async (res) => ({ status: res.status, json: await res.json() }));
}

function runCli(args: string[], dbPath: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [LAUNCHER_SCRIPT, ...args], {
      cwd: ROOT_DIR,
      env: {
        ...process.env,
        PENNANT_DB_PATH: dbPath,
        NODE_ENV: 'test',
        NO_BROWSER: '1',
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function parseCliJson(stdout: string): any {
  const line = stdout.trim().split(/\r?\n/).reverse().find((entry) => entry.startsWith('{'));
  assert.ok(line, `CLI did not print JSON.\n${stdout}`);
  return JSON.parse(line);
}

async function main() {
  console.log('[*] Testing quad-protocol payload validation...');
  assert.strictEqual(countGraphemes('a\u0301'), 1, 'Combining accent must count as one grapheme');
  assert.strictEqual(isLoopbackAddress('127.0.0.1'), true);
  assert.strictEqual(isLoopbackAddress('::ffff:127.0.0.1'), true);
  assert.strictEqual(isLoopbackAddress('203.0.113.8'), false);

  const db = launcherSchema();
  const dry = executeFleetCommand('blast', {
    profileId: 'stax',
    message: 'Fleet ping',
    targets: ['atproto', 'activitypub', 'nostr', 'matrix'],
    dryRun: true,
  }, db);
  assert.strictEqual(dry.ok, true);
  assert.strictEqual(dry.dryRun, true);
  assert.strictEqual(dry.status, 'dry_run');
  assert.strictEqual(dry.queueId, null);
  assert.strictEqual(dry.protocols.length, 4);
  assert.deepStrictEqual(dry.protocols.map((item) => item.protocol), ['bluesky', 'mastodon', 'nostr', 'matrix']);
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM broadcast_queue').get().n, 0);
  console.log('[+] PASS: Dry-run blast plans all four protocols and does not write the queue');

  console.log('[*] Testing Matrix HTML escaping on a dry-run plan...');
  const matrixMessage = 'Fish & chips <room> "quoted" it\'s ready';
  const matrixUrl = 'https://example.com/q?a=1&b=2';
  const matrixDry = executeFleetCommand('blast', {
    profileId: 'pennant',
    message: matrixMessage,
    url: matrixUrl,
    targets: ['matrix'],
    dryRun: true,
    appendAttributionBadge: true,
  }, db);
  assert.strictEqual(matrixDry.ok, true);
  assert.strictEqual(matrixDry.dryRun, true);
  assert.strictEqual(matrixDry.status, 'dry_run');
  assert.strictEqual(matrixDry.queueId, null);
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM broadcast_queue').get().n, 0);

  const matrixPlan = validateQuadPayload('blast', {
    profileId: 'pennant',
    message: matrixMessage,
    url: matrixUrl,
    targets: ['matrix'],
    dryRun: true,
    appendAttributionBadge: true,
  });
  assert.strictEqual(matrixPlan.ok, true);
  assert.strictEqual(matrixPlan.dryRun, true);
  const matrixTargets = matrixPlan.job?.broadcastPayload.targets as Array<{ protocol: string; text: string; formattedBody?: string }>;
  assert.ok(matrixTargets);
  assert.strictEqual(matrixTargets.length, 1);
  const formatted = matrixTargets[0].formattedBody || '';
  assert.strictEqual(formatted, matrixAttributionHtml(matrixTargets[0].text));
  assert.ok(formatted.includes('Fish &amp; chips &lt;room&gt; &quot;quoted&quot; it&#39;s ready'));
  assert.ok(formatted.includes('https://example.com/q?a=1&amp;b=2'));
  assert.ok(formatted.includes('href="https://matrix.to/#/@pennant:laylinedigital.com"'));
  assert.ok(formatted.includes('Alan Woodyard'));
  assert.strictEqual(formatted.includes('\u2014'), false);
  assert.strictEqual(formatted.includes(['M', 'eridian'].join('')), false);
  assert.strictEqual(/\([^()\n]*\(/.test(formatted), false);
  assert.strictEqual(/\)[ \t]*\(/.test(formatted), false);
  console.log('[+] PASS: Dry-run Matrix plan escapes HTML and skips the queue');

  const over = executeFleetCommand('blast', {
    profileId: 'stax',
    message: 'a'.repeat(301),
    targets: ['bluesky'],
  }, db);
  assert.strictEqual(over.ok, false);
  assert.ok(over.errors.some((error) => error.code === 'over_limit' && error.protocol === 'bluesky'));
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM broadcast_queue').get().n, 0);
  console.log('[+] PASS: Bluesky grapheme limit rejects the payload before insert');

  const unknown = executeFleetCommand('blast', {
    profileId: 'stax',
    message: 'hello',
    targets: ['twitter'],
  }, db);
  assert.strictEqual(unknown.ok, false);
  assert.strictEqual(unknown.errors[0].code, 'unknown_protocol');
  console.log('[+] PASS: Unknown protocol is rejected');

  const past = executeFleetCommand('schedule', {
    profileId: 'stax',
    message: 'later',
    scheduledFor: '2020-01-01T00:00:00.000Z',
  }, db);
  assert.strictEqual(past.ok, false);
  assert.strictEqual(past.errors[0].code, 'bad_schedule');
  console.log('[+] PASS: Past schedule time is rejected');

  const draft = executeFleetCommand('draft', {
    profileId: 'stax',
    message: 'Hold this copy',
    targets: 'bsky,mastodon',
  }, db);
  assert.strictEqual(draft.ok, true);
  assert.strictEqual(draft.status, 'draft');
  const draftRow = db.prepare('SELECT status, targets, account FROM broadcast_queue WHERE id = ?').get(draft.queueId);
  assert.strictEqual(draftRow.status, 'draft');
  assert.strictEqual(draftRow.account, 'stax');
  assert.strictEqual(draftRow.targets, 'bluesky,mastodon');
  console.log('[+] PASS: Draft is stored without entering the dispatch queue');

  const when = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const scheduled = executeFleetCommand('schedule', {
    profileId: 'stax',
    message: 'Queued copy',
    scheduledFor: when,
    targets: ['matrix'],
  }, db);
  assert.strictEqual(scheduled.ok, true);
  assert.strictEqual(scheduled.status, 'pending');
  const scheduledRow = db.prepare('SELECT status, scheduled_at FROM broadcast_queue WHERE id = ?').get(scheduled.queueId);
  assert.strictEqual(scheduledRow.status, 'pending');
  assert.strictEqual(scheduledRow.scheduled_at, scheduled.scheduledFor);
  console.log('[+] PASS: Schedule stores a future pending job');

  console.log('[*] Testing queue status transitions...');
  assert.strictEqual(transitionQueueStatus('draft', 'pending').ok, true);
  assert.strictEqual(transitionQueueStatus('pending', 'processing').ok, true);
  assert.strictEqual(transitionQueueStatus('processing', 'dispatched').ok, true);
  assert.strictEqual(transitionQueueStatus('pending', 'staging').ok, true);
  assert.strictEqual(transitionQueueStatus('staging', 'dispatched').ok, true);
  assert.strictEqual(transitionQueueStatus('processing', 'failed').ok, true);
  assert.strictEqual(transitionQueueStatus('draft', 'dispatched').ok, false);
  assert.strictEqual(transitionQueueStatus('published', 'pending').ok, false);
  assert.strictEqual(transitionQueueStatus('mystery', 'pending').ok, false);
  console.log('[+] PASS: Legal and illegal queue transitions match the state map');

  const legacy = legacyDaemonSchema();
  const migrated = executeFleetCommand('draft', {
    profileId: 'stax',
    message: 'Legacy table draft',
  }, legacy);
  assert.strictEqual(migrated.ok, true, migrated.errors.map((error) => error.message).join('; '));
  const legacyRow = legacy.prepare('SELECT status FROM broadcast_queue WHERE id = ?').get(migrated.queueId);
  assert.strictEqual(legacyRow.status, 'draft');
  console.log('[+] PASS: Older daemon CHECK constraint accepts draft after migration');

  console.log('[*] Testing fleet HTTP error handling...');
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (pathname.startsWith('/api/fleet/')) {
      handleFleetHttp(req, res, db, pathname, { port: 7420 });
      return;
    }
    if (pathname === '/api/ingest/broadcast') {
      handleBroadcastIngestRequest(req, res, db);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as any).port;
  const base = `http://127.0.0.1:${port}`;

  const deniedRes: { headersSent: boolean; statusCode: number; body: string; writeHead: (status: number) => void; end: (body: string) => void } = {
    headersSent: false,
    statusCode: 0,
    body: '',
    writeHead(status: number) { this.statusCode = status; },
    end(body: string) { this.body = body; },
  };
  const denied = handleFleetHttp(
    { method: 'POST', url: '/api/fleet/blast', headers: { 'content-type': 'application/json' }, socket: { remoteAddress: '203.0.113.8' } } as any,
    deniedRes as any,
    db,
    '/api/fleet/blast',
  );
  assert.strictEqual(denied, true);
  assert.strictEqual(deniedRes.statusCode, 403);

  const badJson = await fetch(`${base}/api/fleet/blast`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{',
  });
  assert.strictEqual(badJson.status, 400);
  const badJsonBody = await badJson.json() as any;
  assert.strictEqual(badJsonBody.errors[0].code, 'invalid_json');

  const missing = await postJson(`${base}/api/fleet/blast`, { profileId: 'stax' });
  assert.strictEqual(missing.status, 400);
  assert.strictEqual(missing.json.errors[0].code, 'missing_message');

  const wrongType = await fetch(`${base}/api/fleet/draft`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'hello' });
  assert.strictEqual(wrongType.status, 415);

  const wrongMethod = await fetch(`${base}/api/fleet/blast`);
  assert.strictEqual(wrongMethod.status, 405);

  const before = db.prepare('SELECT COUNT(*) AS n FROM broadcast_queue').get().n;
  const httpDry = await postJson(`${base}/api/fleet/blast?dryRun=1`, {
    profileId: 'stax',
    message: 'Scripted dry run',
    targets: ['bluesky', 'mastodon', 'nostr', 'matrix'],
  });
  assert.strictEqual(httpDry.status, 200);
  assert.strictEqual(httpDry.json.dryRun, true);
  assert.strictEqual(httpDry.json.protocols.length, 4);
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM broadcast_queue').get().n, before);

  const httpDraft = await postJson(`${base}/api/fleet/draft`, {
    profileId: 'stax-command',
    message: 'Scripted draft',
    targets: ['nostr'],
  });
  assert.strictEqual(httpDraft.status, 200);
  assert.strictEqual(httpDraft.json.status, 'draft');
  assert.ok(httpDraft.json.queueId);

  const statusRes = await fetch(`${base}/api/fleet/status`);
  assert.strictEqual(statusRes.status, 200);
  const statusJson = await statusRes.json() as any;
  assert.strictEqual(statusJson.ok, true);
  assert.strictEqual(statusJson.status, 'online');
  assert.ok(statusJson.counts.draft >= 1);
  assert.strictEqual(statusJson.protocols.length, 4);

  const missingJob = await fetch(`${base}/api/fleet/status?id=99999`);
  assert.strictEqual(missingJob.status, 404);

  process.env.PENNANT_INGEST_API_KEY = 'fleet_test_key';
  const badIngest = await postJson(`${base}/api/ingest/broadcast`, {
    profileId: 'stax',
    message: 'nope',
    targets: ['twitter'],
  }, { Authorization: 'Bearer fleet_test_key' });
  assert.strictEqual(badIngest.status, 400);
  assert.strictEqual(badIngest.json.errors[0].code, 'unknown_protocol');
  console.log('[+] PASS: HTTP draft, dry-run, status, and ingest errors return structured JSON');

  await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
  db.close();
  legacy.close();

  console.log('[*] Testing fleet CLI JSON status...');
  const cliDb = path.join(os.tmpdir(), `pennant-fleet-${process.pid}.db`);
  fs.rmSync(cliDb, { force: true });
  const cliDry = await runCli(['blast', '--dry-run', '--profile', 'stax', '--message', 'CLI ping', '--targets', 'bluesky,mastodon,nostr,matrix'], cliDb);
  assert.strictEqual(cliDry.code, 0, cliDry.stderr);
  const cliDryJson = parseCliJson(cliDry.stdout);
  assert.strictEqual(cliDryJson.ok, true);
  assert.strictEqual(cliDryJson.dryRun, true);
  assert.strictEqual(cliDryJson.protocols.length, 4);

  const cliBad = await runCli(['schedule', '--profile', 'stax', '--message', 'missing time'], cliDb);
  assert.strictEqual(cliBad.code, 1);
  const cliBadJson = parseCliJson(cliBad.stdout);
  assert.strictEqual(cliBadJson.ok, false);
  assert.strictEqual(cliBadJson.errors[0].code, 'bad_schedule');

  const cliDraft = await runCli(['draft', '--profile', 'stax', '--message', 'CLI draft', '--targets', 'matrix'], cliDb);
  assert.strictEqual(cliDraft.code, 0, cliDraft.stderr);
  const cliDraftJson = parseCliJson(cliDraft.stdout);
  assert.strictEqual(cliDraftJson.status, 'draft');
  const cliCheck = new Database(cliDb);
  const cliRow = cliCheck.prepare('SELECT status, targets FROM broadcast_queue WHERE id = ?').get(cliDraftJson.queueId);
  assert.strictEqual(cliRow.status, 'draft');
  assert.strictEqual(cliRow.targets, 'matrix');
  cliCheck.close();
  fs.rmSync(cliDb, { force: true });
  fs.rmSync(`${cliDb}-wal`, { force: true });
  fs.rmSync(`${cliDb}-shm`, { force: true });
  console.log('[+] PASS: CLI draft and schedule errors print JSON and set the exit code');

  const cliParsed = runFleetCli(['blast', '--nope'], null);
  assert.strictEqual(cliParsed.ok, false);
  assert.strictEqual(cliParsed.errors[0].code, 'cli_error');
  console.log('[+] PASS: Unknown CLI flags are rejected before any queue write');
}

main().then(() => {
  console.log('[+] PASS: Fleet command validation, transitions, and API/CLI errors verified.');
  process.exit(0);
}).catch((err) => {
  console.error('[-] Fleet command tests failed:', err);
  process.exit(1);
});
