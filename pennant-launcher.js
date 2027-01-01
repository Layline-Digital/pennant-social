#!/usr/bin/env node
function getMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.js':
    case '.mjs': return 'application/javascript; charset=utf-8';
    case '.css': return 'text/css; charset=utf-8';
    case '.json': return 'application/json; charset=utf-8';
    case '.png': return 'image/png';
    case '.jpg':
    case '.jpeg': return 'image/jpeg';
    case '.svg': return 'image/svg+xml';
    case '.html': return 'text/html; charset=utf-8';
    default: return 'application/octet-stream';
  }
}
import http from 'http';
import crypto from 'crypto';
import { spawn } from 'child_process';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { fileURLToPath } from 'url';
import Database from 'better-sqlite3';
import { globalSessionVault } from './packages/core/src/crypto/session-vault.ts';
import { MediaAirlock } from './packages/core/src/adapters/media-airlock.ts';
import { BroadcastDaemon } from './packages/core/src/queue/broadcast-daemon.ts';
import { globalStreamHub } from './packages/core/src/adapters/stream-hub.ts';
import { handleFleetIngestRequest } from './packages/core/src/adapters/fleet-ingest.ts';
import {
  handleFleetHttp,
  runFleetCli,
  transitionQueueStatus,
  ensureFleetQueueStatuses,
  QUAD_PROTOCOLS,
} from './packages/core/src/fleet/fleet-command.ts';
import {
  syncJobToEdge,
  syncJobToHostedRelay,
  reconcileEdgeJob,
  ensureBroadcastQueueEdgeSchema,
  DEFAULT_RELAY_URL,
  HostedRelayError,
} from './packages/core/src/scheduler/edge-bridge.ts';
import { redactSecrets, scanForSecretLeaks } from './packages/core/src/security/ssrf-guard.ts';
import {
  encryptBackupAes256Gcm,
  decryptBackupAes256Gcm,
  exportAccountConfigEnvelope,
  importAccountConfigEnvelope,
  redactProfileForExport,
} from './packages/core/src/security/encrypted-backup.ts';
import {
  CURRENT_PENNANT_VERSION,
  extractMastodonInstance,
  verifyBlueskySession,
  deriveNpubFromNsec,
  generateNostrIdentity,
  discoverMatrixHomeserver,
  exchangeMatrixPasswordForToken,
  revokeAccountRemote,
  validateBatchImport,
  fetchUpdateNotice,
  RELEASES_URL,
} from './packages/core/src/onboarding/protocol-onboarding.ts';
import {
  createDefaultPushPreferences,
  updatePushAnnouncementPreferences,
  unsubscribePushAnnouncements,
} from './packages/core/src/notifications/push-announcements.ts';


const APP_ROOT = path.dirname(fileURLToPath(import.meta.url));
let pushAnnouncementState = createDefaultPushPreferences();

// Command-line flag parsing
export function parseLauncherFlags(args = process.argv.slice(2), env = process.env) {
  const isTui = args.includes('--tui');
  const isDaemon = args.includes('--daemon');
  const isStatusCheck = args.includes('--status') || args.includes('--health');
  const isQueueSyncEdge = args[0] === 'queue' && args[1] === 'sync-edge';
  const noBrowser = args.includes('--no-browser') || env.NO_BROWSER === '1' || env.HEADLESS === '1' || env.NODE_ENV === 'test';
  const port = Number(env.PORT || 7420);

  let customHost = null;
  const hostEq = args.find(a => typeof a === 'string' && a.startsWith('--host='));
  if (hostEq) {
    customHost = hostEq.split('=')[1];
  } else {
    const hostIdx = args.indexOf('--host');
    if (hostIdx !== -1 && args[hostIdx + 1]) {
      customHost = args[hostIdx + 1];
    }
  }

  const host = customHost || env.HOST || (isDaemon ? '127.0.0.1' : 'localhost');

  return {
    isTui,
    isDaemon,
    isStatusCheck,
    isQueueSyncEdge,
    noBrowser,
    port,
    host,
  };
}

const flags = parseLauncherFlags();
const FLEET_CLI_MODE = ['draft', 'schedule', 'blast'].includes(process.argv[2]);

function bootLog(message) {
  if (FLEET_CLI_MODE) console.error(message);
  else console.log(message);
}

const IS_TUI_MODE = flags.isTui;
const IS_DAEMON_MODE = flags.isDaemon;
const NO_BROWSER = flags.noBrowser;
const PORT = flags.port;
const HOST = flags.host;
const MAX_SCHEDULE_REQUEST_BYTES = 1024 * 1024;
const LAUNCH_SESSION_TOKEN = crypto.randomBytes(24).toString('base64url');

export function isValidLoopbackHost(hostHeader, port = PORT) {
  if (!hostHeader || typeof hostHeader !== 'string') return false;
  const normalized = hostHeader.trim().toLowerCase();
  const allowed = new Set([
    `127.0.0.1:${port}`,
    `localhost:${port}`,
    '127.0.0.1',
    'localhost',
  ]);
  return allowed.has(normalized);
}

export function verifyLaunchSessionToken(providedToken, expectedToken = LAUNCH_SESSION_TOKEN) {
  if (typeof providedToken !== 'string' || !providedToken) return false;
  const a = crypto.createHash('sha256').update(expectedToken, 'utf8').digest();
  const b = crypto.createHash('sha256').update(providedToken, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

export function validateApiCsrf(req, port = PORT, options = {}) {
  if (!isValidLoopbackHost(req.headers.host, port)) {
    return { ok: false, status: 403, error: 'Host header rejected.' };
  }
  if (req.headers['sec-fetch-site'] === 'cross-site') {
    return { ok: false, status: 403, error: 'Cross-site request rejected.' };
  }
  if (req.headers.origin) {
    try {
      const originHost = new URL(req.headers.origin).host.toLowerCase();
      if (originHost !== String(req.headers.host || '').trim().toLowerCase()) {
        return { ok: false, status: 403, error: 'Origin header rejected.' };
      }
    } catch {
      return { ok: false, status: 403, error: 'Malformed Origin header.' };
    }
  }
  const provided = req.headers['x-pennant-token'];
  const expected = options.expectedToken || LAUNCH_SESSION_TOKEN;
  const requireToken = options.requireToken === true || process.env.PENNANT_REQUIRE_SESSION_TOKEN === '1';
  if (provided !== undefined) {
    if (!verifyLaunchSessionToken(String(provided), expected)) {
      return { ok: false, status: 403, error: 'Session token rejected.' };
    }
  } else if (requireToken) {
    return { ok: false, status: 403, error: 'Missing X-Pennant-Token header.' };
  }
  return { ok: true };
}

const DEFAULT_PROFILE_ROOT = path.join(os.homedir(), '.pennant', 'profiles');
const PROFILE_ROOT = path.resolve(process.env.PROFILE_ROOT || DEFAULT_PROFILE_ROOT);
fs.mkdirSync(PROFILE_ROOT, { recursive: true });

export function openDefaultBrowser(targetUrl, spawnFn = spawn) {
  const platform = os.platform();
  try {
    if (platform === 'win32') {
      spawnFn('cmd.exe', ['/c', 'start', '', targetUrl], { detached: true, stdio: 'ignore' })?.unref?.();
    } else if (platform === 'darwin') {
      spawnFn('open', [targetUrl], { detached: true, stdio: 'ignore' })?.unref?.();
    } else {
      spawnFn('xdg-open', [targetUrl], { detached: true, stdio: 'ignore' })?.unref?.();
    }
    return true;
  } catch (e) {
    console.warn('[-] Could not auto-open default browser:', e.message);
    return false;
  }
}

function detectBrowser() {
  for (const configuredPath of [process.env.ZEN_PATH, process.env.FIREFOX_PATH]) {
    if (configuredPath && fs.existsSync(configuredPath)) return configuredPath;
  }

  const platform = os.platform();
  const candidates = [];

  if (platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || '';
    const progFiles = process.env['ProgramFiles'] || 'C:\\Program Files';
    const progFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';

    candidates.push(
      path.join(localAppData, 'Zen', 'zen.exe'),
      path.join(progFiles, 'Zen', 'zen.exe'),
      path.join(progFiles, 'Zen Browser', 'zen.exe'),
      path.join(progFilesX86, 'Zen', 'zen.exe'),
      path.join(progFiles, 'Mozilla Firefox', 'firefox.exe'),
      path.join(progFilesX86, 'Mozilla Firefox', 'firefox.exe')
    );
  } else if (platform === 'darwin') {
    candidates.push(
      '/Applications/Zen Browser.app/Contents/MacOS/zen',
      '/Applications/Zen.app/Contents/MacOS/zen',
      '/Applications/Firefox.app/Contents/MacOS/firefox'
    );
  } else {
    // Linux
    candidates.push(
      '/usr/bin/zen',
      '/usr/local/bin/zen',
      '/usr/bin/zen-browser',
      '/usr/bin/firefox',
      '/snap/bin/firefox'
    );
  }

  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

const BROWSER_PATH = detectBrowser();

const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(os.homedir(), '.pennant'));
fs.mkdirSync(DATA_DIR, { recursive: true });
const DB_PATH = process.env.PENNANT_DB_PATH || (fs.existsSync(path.resolve(APP_ROOT, 'pennant.db')) ? path.resolve(APP_ROOT, 'pennant.db') : path.join(DATA_DIR, 'pennant_schedule.db'));
const PROFILES_PATH = path.resolve(process.env.PROFILES_FILE || path.join(APP_ROOT, 'profiles.json'));
const BROADCAST_SCRIPT = path.join(APP_ROOT, 'Publish-FleetBroadcast.ps1');

let db;
try {
  db = new Database(DB_PATH);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  db.exec(`
    CREATE TABLE IF NOT EXISTS broadcast_queue (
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
  ensureBroadcastQueueEdgeSchema(db);
} catch (e) {
  console.error("[-] Failed to open SQLite database:", e.message);
}

// Initialize Pennant Hoist Session Vault from broadcaster configuration
const broadcasterEnvPath = [
  path.join(APP_ROOT, '.env.broadcaster'),
  path.join(APP_ROOT, '..', '.env.broadcaster'),
  path.resolve('.env.broadcaster'),
].find(p => fs.existsSync(p));

if (broadcasterEnvPath) {
  try {
    const envLines = fs.readFileSync(broadcasterEnvPath, 'utf-8').split('\n');
    for (const line of envLines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#') || !trimmed.includes('=')) continue;
      const idx = trimmed.indexOf('=');
      const k = trimmed.substring(0, idx).trim();
      const v = trimmed.substring(idx + 1).trim();
      if (process.env[k] === undefined) {
        process.env[k] = v;
      }
    }
    globalSessionVault.loadFromEnv(broadcasterEnvPath);
    bootLog(`[VAULT] Hydrated in-memory session vault from ${path.basename(broadcasterEnvPath)} (${globalSessionVault.getProfileCount()} profiles)`);
  } catch (e) {
    console.warn('[VAULT] Could not load .env.broadcaster:', e.message);
  }
}

const UI_VAULT_PATH = path.resolve(
  process.env.PENNANT_UI_VAULT_PATH || path.join(DATA_DIR, 'ui-session-vault.json'),
);
const uiVaultProfiles = new Map();

function readJsonBody(req, maxBytes = MAX_SCHEDULE_REQUEST_BYTES) {
  return new Promise((resolve, reject) => {
    let body = '';
    let bodyLength = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      if (tooLarge) return;
      bodyLength += chunk.length;
      if (bodyLength > maxBytes) {
        tooLarge = true;
        reject(Object.assign(new Error('Request body exceeds the 1 MiB limit.'), { statusCode: 413 }));
        return;
      }
      body += chunk;
    });
    req.on('end', () => {
      if (tooLarge) return;
      if (!body.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(body));
      } catch (parseError) {
        reject(Object.assign(new Error('Request body must be JSON.'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function textField(value, maxLen = 4096) {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLen);
}

function profileFromVaultPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw Object.assign(new Error('Vault profile payload must be a JSON object.'), { statusCode: 400 });
  }

  const bus = textField(payload.bus || payload.protocol, 32).toLowerCase();
  const handle = textField(payload.handle || payload.name, 300);
  const secret = textField(payload.secret || payload.token || payload.password || payload.nsec, 4096);
  const instanceUrl = textField(payload.instanceUrl || payload.instance, 500) || 'https://mastodon.social';
  const homeserver = textField(payload.homeserver, 500) || 'https://matrix.org';
  let profileId = textField(payload.profileId, 300).toLowerCase();

  const profile = {
    profileId: '',
    name: handle || profileId,
  };

  if (payload.mastodon && typeof payload.mastodon === 'object') {
    const token = textField(payload.mastodon.token, 4096);
    const instance = textField(payload.mastodon.instance || payload.mastodon.instanceUrl, 500) || instanceUrl;
    if (!token) {
      throw Object.assign(new Error('Mastodon profiles require an access token.'), { statusCode: 400 });
    }
    profile.mastodon = { token, instance };
    if (!profileId) profileId = handle.toLowerCase() || 'mastodon';
  } else if (payload.atproto && typeof payload.atproto === 'object') {
    const atHandle = textField(payload.atproto.handle, 300) || handle;
    const password = textField(payload.atproto.password || payload.atproto.accessJwt, 4096);
    if (!atHandle || !password) {
      throw Object.assign(new Error('Bluesky profiles require a handle and app password.'), { statusCode: 400 });
    }
    profile.atproto = {
      handle: atHandle,
      password,
      pdsUrl: textField(payload.atproto.pdsUrl, 500) || 'https://bsky.social',
    };
    if (!profileId) profileId = atHandle.toLowerCase();
    profile.name = atHandle;
  } else if (payload.nostr && typeof payload.nostr === 'object') {
    const nsec = textField(payload.nostr.nsec || payload.nostr.hexPrivateKey, 4096);
    const pubkey = textField(payload.nostr.pubkey, 128);
    const npub = textField(payload.nostr.npub, 128);
    if (!nsec && !pubkey && !npub) {
      throw Object.assign(new Error('Nostr profiles require a secret key or public key.'), { statusCode: 400 });
    }
    profile.nostr = {};
    if (nsec) {
      if (nsec.startsWith('nsec')) profile.nostr.nsec = nsec;
      else profile.nostr.hexPrivateKey = nsec;
    }
    if (pubkey) profile.nostr.pubkey = pubkey;
    if (npub) profile.nostr.npub = npub;
    if (!profileId) profileId = (handle || npub || pubkey || 'nostr').toLowerCase();
    profile.name = handle || npub || pubkey || profileId;
  } else if (payload.matrix && typeof payload.matrix === 'object') {
    const token = textField(payload.matrix.token, 4096);
    if (!token) {
      throw Object.assign(new Error('Matrix profiles require an access token.'), { statusCode: 400 });
    }
    profile.matrix = {
      token,
      homeserver: textField(payload.matrix.homeserver, 500) || homeserver,
    };
    const roomId = textField(payload.matrix.roomId, 300);
    const userId = textField(payload.matrix.userId, 300);
    if (roomId) profile.matrix.roomId = roomId;
    if (userId) profile.matrix.userId = userId;
    if (!profileId) profileId = (handle || userId || 'matrix').toLowerCase();
  } else if (bus === 'mastodon' || bus === 'activitypub' || bus === 'gotosocial') {
    if (!secret) {
      throw Object.assign(new Error('Mastodon profiles require an access token.'), { statusCode: 400 });
    }
    profile.mastodon = { token: secret, instance: instanceUrl };
    if (!profileId) profileId = (handle || 'mastodon').toLowerCase();
    profile.name = handle || profileId;
  } else if (bus === 'bluesky' || bus === 'atproto') {
    if (!handle || !secret) {
      throw Object.assign(new Error('Bluesky profiles require a handle and app password.'), { statusCode: 400 });
    }
    profile.atproto = { handle, password: secret, pdsUrl: 'https://bsky.social' };
    if (!profileId) profileId = handle.toLowerCase();
    profile.name = handle;
  } else if (bus === 'nostr') {
    if (!secret) {
      throw Object.assign(new Error('Nostr profiles require a secret key.'), { statusCode: 400 });
    }
    profile.nostr = secret.startsWith('nsec') ? { nsec: secret } : { hexPrivateKey: secret };
    if (!profileId) profileId = (handle || 'nostr').toLowerCase();
    profile.name = handle || profileId;
  } else if (bus === 'matrix') {
    if (!secret) {
      throw Object.assign(new Error('Matrix profiles require an access token.'), { statusCode: 400 });
    }
    profile.matrix = { token: secret, homeserver };
    const roomId = textField(payload.roomId, 300);
    const userId = textField(payload.userId || handle, 300);
    if (roomId) profile.matrix.roomId = roomId;
    if (userId) profile.matrix.userId = userId;
    if (!profileId) profileId = (handle || 'matrix').toLowerCase();
    profile.name = handle || profileId;
  } else {
    throw Object.assign(new Error('Vault profiles require a supported protocol bus.'), { statusCode: 400 });
  }

  profile.profileId = profileId;
  if (!profile.name) profile.name = profileId;
  return profile;
}

function persistUiVault() {
  const records = Array.from(uiVaultProfiles.values());
  fs.mkdirSync(path.dirname(UI_VAULT_PATH), { recursive: true });
  fs.writeFileSync(UI_VAULT_PATH, JSON.stringify({ profiles: records }, null, 2), { encoding: 'utf-8', mode: 0o600 });
}

function loadUiVault() {
  if (!fs.existsSync(UI_VAULT_PATH)) return;
  try {
    const parsed = JSON.parse(fs.readFileSync(UI_VAULT_PATH, 'utf-8'));
    const records = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.profiles) ? parsed.profiles : []);
    for (const record of records) {
      if (!record || typeof record !== 'object' || !record.profileId) continue;
      globalSessionVault.registerProfile(record);
      uiVaultProfiles.set(String(record.profileId).trim().toLowerCase(), record);
    }
    bootLog(`[VAULT] Hydrated UI-connected profiles from ${path.basename(UI_VAULT_PATH)} (${uiVaultProfiles.size} profiles)`);
  } catch (e) {
    console.warn('[VAULT] Could not load UI session vault:', e.message);
  }
}

loadUiVault();

// Initialize Pennant Hoist Adaptive Media Airlock with WAL SQLite cache
const mediaAirlock = new MediaAirlock({
  db,
  sessionVault: globalSessionVault,
});

// Initialize Pennant Hoist Broadcast Daemon with WAL SQLite schema
let broadcastDaemon;
if (db) {
  try {
    broadcastDaemon = new BroadcastDaemon({
      db,
      sessionVault: globalSessionVault,
      mediaAirlock,
    });
    ensureFleetQueueStatuses(db);
    bootLog('[DAEMON] SQLite Broadcast Queue & Ledger Daemon active');
  } catch (e) {
    console.warn('[DAEMON] Failed to initialize BroadcastDaemon:', e.message);
  }
}

function getProfiles() {
  if (fs.existsSync(PROFILES_PATH)) {
    try {
      return JSON.parse(fs.readFileSync(PROFILES_PATH, 'utf-8'));
    } catch (e) {
      console.error("[-] Corrupt profiles.json:", e.message);
    }
  }
  return [];
}

// === CLI Status & Healthcheck Handler ===
if (flags.isStatusCheck) {
  const probePort = flags.port || 7420;
  let onlineData = null;
  try {
    const res = await fetch(`http://127.0.0.1:${probePort}/status`);
    if (res.ok) {
      onlineData = await res.json();
    }
  } catch (_) {
    // Daemon is offline or unreachable via HTTP
  }

  const dbPath = path.resolve(process.cwd(), 'pennant.db');
  const sqliteDbExists = fs.existsSync(dbPath);
  const profilesCount = getProfiles().length;
  const vaultCount = globalSessionVault ? globalSessionVault.getProfileCount() : 0;

  if (onlineData) {
    console.log(JSON.stringify({
      healthy: true,
      daemonState: 'ONLINE',
      port: probePort,
      browserDetected: onlineData.browserDetected,
      platform: onlineData.platform,
      identitiesCount: onlineData.identitiesCount,
      vaultProfilesCount: onlineData.vaultProfilesCount,
      activeStreamsCount: onlineData.activeStreamsCount
    }, null, 2));
    process.exit(0);
  } else {
    // Offline local telemetry
    console.log(JSON.stringify({
      healthy: sqliteDbExists,
      daemonState: 'OFFLINE',
      targetPort: probePort,
      sqliteDbExists,
      identitiesCount: profilesCount,
      vaultProfilesCount: vaultCount,
      note: 'Pennant daemon is stopped; local WAL database and profile store verified'
    }, null, 2));
    process.exit(sqliteDbExists ? 0 : 1);
  }
}

function isSameOriginRequest(req) {
  if (req.headers['sec-fetch-site'] === 'cross-site') return false;
  if (!req.headers.origin) return true;
  try {
    return new URL(req.headers.origin).host.toLowerCase() === (req.headers.host || '').toLowerCase();
  } catch {
    return false;
  }
}

// 4. Background Dispatch Worker & Edge Relay Synchronization (Runs every 30 seconds)
let lastEdgePollTime = 0;

export function resolveQueuePollOwner(daemonReady) {
  return daemonReady ? 'broadcast-daemon' : 'launcher-scheduler';
}

export function resolveLauncherBroadcastRunner(platform = os.platform()) {
  if (platform === 'win32') {
    return { ok: true, command: 'powershell.exe' };
  }
  return {
    ok: false,
    error: {
      code: 'BROADCAST_RUNNER_UNAVAILABLE',
      platform,
      command: null,
      message: 'Launcher broadcast uses powershell.exe on Windows only. BroadcastDaemon owns queue dispatch on this host.',
    },
  };
}

function applyQueueStatus(id, fromStatus, toStatus, extraSql = '', extraParams = []) {
  const gate = transitionQueueStatus(fromStatus, toStatus);
  if (!gate.ok) return gate;
  try {
    db.prepare(`UPDATE broadcast_queue SET status = ?${extraSql} WHERE id = ?`).run(toStatus, ...extraParams, id);
    return { ok: true, from: fromStatus, to: toStatus };
  } catch (err) {
    return { ok: false, from: fromStatus, to: toStatus, error: err.message };
  }
}

async function runSchedulerTick() {
  if (!db) return;
  try {
    const nowIso = new Date().toISOString();
    const pollOwner = resolveQueuePollOwner(Boolean(broadcastDaemon));
    const pending = pollOwner === 'launcher-scheduler'
      ? db.prepare(
        "SELECT * FROM broadcast_queue WHERE status = 'pending' AND (scheduled_at <= ? OR (scheduled_at IS NULL AND scheduled_for <= ?)) ORDER BY COALESCE(scheduled_at, scheduled_for) ASC LIMIT 3"
      ).all(nowIso, nowIso)
      : [];

    for (const item of pending) {
      console.log(`[PENNANT SCHEDULER] Dispatching post #${item.id} for [${item.account}]...`);
      const fromStatus = item.status || 'pending';
      let workingStatus = 'processing';
      let started = applyQueueStatus(item.id, fromStatus, 'processing');
      if (!started.ok) {
        workingStatus = 'staging';
        started = applyQueueStatus(item.id, fromStatus, 'staging');
      }
      if (!started.ok) {
        console.error(`[PENNANT SCHEDULER] Post #${item.id} cannot leave ${fromStatus}: ${started.error}`);
        continue;
      }

      const runnerPlan = resolveLauncherBroadcastRunner();
      if (!runnerPlan.ok) {
        const structuredError = JSON.stringify(runnerPlan.error);
        console.error(`[PENNANT SCHEDULER] Post #${item.id} skipped: ${runnerPlan.error.message}`);
        applyQueueStatus(item.id, workingStatus, 'failed', ', last_error = ?', [structuredError]);
        continue;
      }
      const cmd = runnerPlan.command;
      const args = [
        "-NoProfile",
        "-ExecutionPolicy", "Bypass",
        "-File", BROADCAST_SCRIPT,
        "-Account", item.account,
        "-Message", item.message,
        "-Targets", item.targets
      ];

      if (item.url && item.url.trim() !== "") args.push("-Url", item.url);
      let resolvedImagePath = item.image_path || "";
        if (resolvedImagePath.startsWith('data:image/')) {
          try {
            const cacheDir = path.join(APP_ROOT, '.cache', 'staged_media');
            if (!fs.existsSync(cacheDir)) fs.mkdirSync(cacheDir, { recursive: true });
            const commaIdx = resolvedImagePath.indexOf(',');
            if (commaIdx !== -1) {
              const header = resolvedImagePath.slice(0, commaIdx);
              const b64Data = resolvedImagePath.slice(commaIdx + 1);
              const mimePart = (header.split(';')[0] || '').split('/')[1] || 'png';
              const ext = mimePart.toLowerCase() === 'jpeg' ? 'jpg' : mimePart.toLowerCase();
              const filePath = path.join(cacheDir, `staged_${item.id}.${ext}`);
              fs.writeFileSync(filePath, Buffer.from(b64Data, 'base64'));
              resolvedImagePath = filePath;
            }
          } catch (e) {
            console.error('[IMAGE STAGING ERROR]', e.message);
          }
        }
        if (resolvedImagePath && resolvedImagePath.trim() !== "") args.push("-ImagePath", resolvedImagePath);

      let runner;
        try {
          runner = spawn(cmd, args);
        } catch (spawnErr) {
          console.error('[SPAWN SYNC ERROR]', spawnErr.message);
          applyQueueStatus(item.id, workingStatus, 'failed', ', last_error = ?', [spawnErr.message]);
          continue;
        }
      let stdout = "";
      let stderr = "";

      runner.stdout.on("data", (d) => { stdout += d.toString(); });
      runner.stderr.on("data", (d) => { stderr += d.toString(); });

      let runnerError = '';
      runner.on("error", (err) => {
        runnerError = err.message;
        applyQueueStatus(item.id, workingStatus, 'failed', ', last_error = ?', [runnerError]);
      });

      runner.on("close", (code) => {
        if (code === 0) {
          console.log(`[PENNANT SCHEDULER] Post #${item.id} dispatched successfully.`);
          const publishedAt = new Date().toISOString();
          const finished = applyQueueStatus(
            item.id,
            workingStatus,
            'dispatched',
            ', published_at = ?, receipts = ?',
            [publishedAt, stdout.trim()]
          );
          if (!finished.ok) {
            applyQueueStatus(item.id, workingStatus, 'dispatched');
          }
        } else {
          console.error(`[PENNANT SCHEDULER] Post #${item.id} exit code ${code}`);
          applyQueueStatus(
            item.id,
            workingStatus,
            'failed',
            ', last_error = ?',
            [runnerError || stderr.trim() || stdout.trim()]
          );
        }
      });
    }

    // Unattended Cloud Edge Relay handoff and reconciliation
    const relayUrl = process.env.PENNANT_RELAY_URL || (process.env.RELAY_AUTH_SECRET ? DEFAULT_RELAY_URL : undefined);
    const authSecret = process.env.RELAY_AUTH_SECRET;

    if (relayUrl && authSecret) {
      // 1. Hand off any status = 'pending' future posts to edge-bridge
      const futurePending = db.prepare(
        "SELECT id, account, targets FROM broadcast_queue WHERE status = 'pending' AND (scheduled_at > ? OR (scheduled_at IS NULL AND scheduled_for > ?)) ORDER BY COALESCE(scheduled_at, scheduled_for) ASC LIMIT 5"
      ).all(nowIso, nowIso);

      for (const item of futurePending) {
        try {
          const targets = String(item.targets || '').toLowerCase();
          if (targets.includes('nostr') || targets.includes('bluesky') || targets.includes('atproto')) {
            const edgeJobId = await syncJobToEdge(item.id, {
              db,
              sessionVault: globalSessionVault,
              relayUrl,
              authSecret,
            });
            console.log(`[EDGE RELAY] Post #${item.id} handed off to edge relay (edge_job_id: ${edgeJobId})`);
          }
        } catch (edgeErr) {
          console.warn(`[EDGE RELAY] Failed to sync post #${item.id} to edge:`, edgeErr.message);
        }
      }

      // 2. Poll jobs with status = 'synced_edge' every 60s
      if (Date.now() - lastEdgePollTime >= 60000) {
        lastEdgePollTime = Date.now();
        const syncedJobs = db.prepare(
          "SELECT id, edge_job_id FROM broadcast_queue WHERE status = 'synced_edge' AND edge_job_id IS NOT NULL LIMIT 20"
        ).all();

        for (const job of syncedJobs) {
          try {
            const res = await reconcileEdgeJob(job.id, {
              db,
              relayUrl,
              authSecret,
            });
            if (res.reconciled) {
              console.log(`[EDGE RELAY] Reconciled post #${job.id} (${job.edge_job_id}) -> ${res.status}`);
            }
          } catch (pollErr) {
            console.warn(`[EDGE RELAY] Polling job ${job.edge_job_id} failed:`, pollErr.message);
          }
        }
      }
    }
  } catch (err) {
    console.error("[SCHEDULER ERROR]", err.message);
  }
}

setInterval(runSchedulerTick, 30000).unref();

// 5. HTTP API & Dashboard Server
const server = http.createServer((req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  // Enforce loopback Host / Origin / session-token CSRF defense on all /api/* routes
  if (parsedUrl.pathname.startsWith('/api/')) {
    const csrf = validateApiCsrf(req, PORT);
    if (!csrf.ok) {
      res.writeHead(csrf.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: csrf.error }));
      return;
    }
  }

  // System Status & Browser Capabilities
  if (parsedUrl.pathname === '/status' || parsedUrl.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      status: 'ONLINE',
      version: CURRENT_PENNANT_VERSION,
      port: PORT,
      browserDetected: !!BROWSER_PATH,
      platform: os.platform(),
      identitiesCount: getProfiles().length,
      vaultProfilesCount: globalSessionVault.getProfileCount(),
      activeStreamsCount: globalSessionVault.getActiveStreamCount(),
      quadProtocols: QUAD_PROTOCOLS,
      fleet: {
        draft: '/api/fleet/draft',
        schedule: '/api/fleet/schedule',
        blast: '/api/fleet/blast',
        status: '/api/fleet/status'
      }
    }));
    return;
  }

  // v0.5.0 Static Update Check (pinned latest.json, plain-text release notes only)
  if (parsedUrl.pathname === '/api/update/check' && req.method === 'GET') {
    fetchUpdateNotice(CURRENT_PENNANT_VERSION).then((notice) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(notice));
    }).catch((err) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: false,
        currentVersion: CURRENT_PENNANT_VERSION,
        latestVersion: CURRENT_PENNANT_VERSION,
        updateAvailable: false,
        releaseNotes: '',
        releasesUrl: RELEASES_URL,
        error: redactSecrets(err.message),
      }));
    });
    return;
  }

  // v0.5.0 Redacted 1-click Support Info
  if (parsedUrl.pathname === '/api/support/info' && req.method === 'GET') {
    const info = {
      product: 'Pennant Social',
      version: CURRENT_PENNANT_VERSION,
      platform: os.platform(),
      arch: os.arch(),
      node: process.version,
      daemon: 'ONLINE',
      port: PORT,
      vaultProfilesCount: globalSessionVault.getProfileCount(),
      activeStreamsCount: globalSessionVault.getActiveStreamCount(),
      secretsIncluded: false,
    };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(info));
    return;
  }

  // v0.5.0 Optional Push Announcements (Mobile/iOS, zero ad tracking, clean token removal)
  if (parsedUrl.pathname === '/api/push/preferences') {
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        preferences: {
          ...pushAnnouncementState,
          deviceToken: pushAnnouncementState.deviceToken ? '[REDACTED]' : null,
        },
      }));
      return;
    }
    if (req.method === 'POST') {
      if (!isSameOriginRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Cross-origin push preference requests are not allowed.' }));
        return;
      }
      readJsonBody(req).then((payload) => {
        const result = updatePushAnnouncementPreferences(pushAnnouncementState, {
          releases_new_features: payload.releases_new_features,
          tester_perks_feedback: payload.tester_perks_feedback,
          deviceToken: payload.deviceToken,
        });
        pushAnnouncementState = result.preferences;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          preferences: {
            ...result.preferences,
            deviceToken: result.preferences.deviceToken ? '[REDACTED]' : null,
          },
          workerPayload: {
            ...result.workerPayload,
            deviceToken: result.workerPayload.deviceToken ? '[REDACTED]' : null,
          },
        }));
      }).catch((err) => {
        res.writeHead(err.statusCode || 400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: redactSecrets(err.message) }));
      });
      return;
    }
    res.writeHead(405, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Method not allowed' }));
    return;
  }

  if (parsedUrl.pathname === '/api/push/unsubscribe' && req.method === 'POST') {
    if (!isSameOriginRequest(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Cross-origin push unsubscribe requests are not allowed.' }));
      return;
    }
    const result = unsubscribePushAnnouncements(pushAnnouncementState);
    pushAnnouncementState = result.preferences;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      removedToken: result.removedToken,
      preferences: result.preferences,
      workerPayload: result.workerPayload,
    }));
    return;
  }

  // v0.5.0 Protocol Onboarding Shortcuts
  if (parsedUrl.pathname === '/api/onboarding/mastodon/extract' && req.method === 'POST') {
    readJsonBody(req).then((payload) => {
      const result = extractMastodonInstance(payload.handle || payload.input || '');
      res.writeHead(result.ok ? 200 : 400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    }).catch((err) => {
      res.writeHead(err.statusCode || 400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: redactSecrets(err.message) }));
    });
    return;
  }

  if (parsedUrl.pathname === '/api/onboarding/bluesky/verify' && req.method === 'POST') {
    readJsonBody(req).then(async (payload) => {
      const result = await verifyBlueskySession(payload.handle, payload.password, payload.pdsUrl);
      res.writeHead(result.ok ? 200 : 400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    }).catch((err) => {
      res.writeHead(err.statusCode || 400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: redactSecrets(err.message) }));
    });
    return;
  }

  if (parsedUrl.pathname === '/api/onboarding/nostr/derive' && req.method === 'POST') {
    readJsonBody(req).then((payload) => {
      const result = deriveNpubFromNsec(payload.nsec || '');
      res.writeHead(result.ok ? 200 : 400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    }).catch((err) => {
      res.writeHead(err.statusCode || 400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: redactSecrets(err.message) }));
    });
    return;
  }

  if (parsedUrl.pathname === '/api/onboarding/nostr/generate' && req.method === 'POST') {
    const identity = generateNostrIdentity();
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: true, ...identity }));
    return;
  }

  if (parsedUrl.pathname === '/api/onboarding/matrix/discover' && req.method === 'POST') {
    readJsonBody(req).then(async (payload) => {
      const result = await discoverMatrixHomeserver(payload.userId || payload.domain || '');
      res.writeHead(result.ok ? 200 : 400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    }).catch((err) => {
      res.writeHead(err.statusCode || 400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: redactSecrets(err.message) }));
    });
    return;
  }

  if (parsedUrl.pathname === '/api/onboarding/matrix/login' && req.method === 'POST') {
    readJsonBody(req).then(async (payload) => {
      const password = String(payload.password || '');
      const result = await exchangeMatrixPasswordForToken(payload.homeserver, payload.user, password);
      if (!result.ok || !result.accessToken) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: result.error || 'Matrix login failed.' }));
        return;
      }
      // Password is never persisted or returned; only the revocable device token is stored.
      const profileId = String(payload.profileId || result.userId || payload.user || 'matrix').trim().toLowerCase();
      const profile = {
        profileId,
        name: String(result.userId || profileId),
        matrix: {
          token: result.accessToken,
          homeserver: String(payload.homeserver).replace(/\/$/, ''),
          userId: result.userId,
          roomId: payload.roomId ? String(payload.roomId).trim() : undefined,
        },
      };
      globalSessionVault.registerProfile(profile);
      uiVaultProfiles.set(profileId, profile);
      persistUiVault();
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({
        ok: true,
        profileId,
        userId: result.userId,
        deviceId: result.deviceId,
        deviceName: result.deviceName,
        profile: globalSessionVault.getPublicProfile(profileId),
      }));
    }).catch((err) => {
      res.writeHead(err.statusCode || 400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: redactSecrets(err.message) }));
    });
    return;
  }

  // v0.5.0 Batch Import Preview (JSON/CSV)
  if (parsedUrl.pathname === '/api/onboarding/import/preview' && req.method === 'POST') {
    readJsonBody(req).then((payload) => {
      const format = payload.format === 'csv' ? 'csv' : 'json';
      const existing = globalSessionVault.listPublicProfiles().map((p) => p.profileId);
      const preview = validateBatchImport(String(payload.content || ''), format, existing);
      res.writeHead(preview.ok ? 200 : 400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(preview));
    }).catch((err) => {
      res.writeHead(err.statusCode || 400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: redactSecrets(err.message) }));
    });
    return;
  }

  // v0.5.0 Test All Health Status (green / amber / red)
  if (parsedUrl.pathname === '/api/onboarding/health/test-all' && req.method === 'POST') {
    const profiles = globalSessionVault.listPublicProfiles();
    const results = profiles.map((p) => {
      const hasAny = Boolean(
        p.protocols?.bluesky || p.protocols?.atproto ||
        p.protocols?.mastodon || p.protocols?.nostr || p.protocols?.matrix
      );
      return {
        profileId: p.profileId,
        name: p.name,
        status: hasAny ? 'green' : 'amber',
        summary: hasAny ? 'Credentials loaded in local vault' : 'Missing protocol credentials',
      };
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, results }));
    return;
  }

  // v0.6.0 Credential Storage Indicator (OS Keychain/Keystore vs Encrypted Local Vault)
  if (parsedUrl.pathname === '/api/security/storage-status' && req.method === 'GET') {
    const hasTauriRuntime = Boolean(process.env.TAURI_ENV_PLATFORM || process.env.PENNANT_OS_KEYCHAIN === '1');
    const backend = hasTauriRuntime ? 'os-keychain' : 'encrypted-vault';
    const label = hasTauriRuntime ? 'OS Keychain / Keystore' : 'Encrypted Local Vault';
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      ok: true,
      backend,
      label,
      platform: process.platform,
    }));
    return;
  }

  // v0.5.0 Backup Export (default redacted; AES-256-GCM when passphrase provided)
  if (parsedUrl.pathname === '/api/backup/export' && req.method === 'POST') {
    readJsonBody(req).then((payload) => {
      const vaultProfiles = Array.from(uiVaultProfiles.values());
      const clientProfiles = Array.isArray(payload.profiles) ? payload.profiles : [];
      const rawProfiles = vaultProfiles.length > 0 ? vaultProfiles : clientProfiles;
      const presets = Array.isArray(payload.presets) ? payload.presets : [];
      const columns = Array.isArray(payload.columns) ? payload.columns : [];
      const passphrase = typeof payload.passphrase === 'string' ? payload.passphrase : '';
      if (passphrase) {
        const envelope = (presets.length > 0 || columns.length > 0 || clientProfiles.length > 0)
          ? exportAccountConfigEnvelope({ profiles: rawProfiles, presets, columns }, passphrase)
          : encryptBackupAes256Gcm({ profiles: rawProfiles }, passphrase);
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: true, encrypted: true, backup: envelope }));
        return;
      }
      const redacted = rawProfiles.map((p) => redactProfileForExport(p));
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true, encrypted: false, redacted: true, backup: { format: 'pennant-redacted-v1', profiles: redacted } }));
    }).catch((err) => {
      res.writeHead(err.statusCode || 400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: redactSecrets(err.message) }));
    });
    return;
  }

  if (parsedUrl.pathname === '/api/backup/import' && req.method === 'POST') {
    readJsonBody(req).then((payload) => {
      const passphrase = String(payload.passphrase || '');
      const decrypted = payload.backup?.format === 'pennant-backup-v1' && Array.isArray(payload.backup?.profiles) === false
        ? importAccountConfigEnvelope(payload.backup, passphrase)
        : decryptBackupAes256Gcm(payload.backup, passphrase);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({
        ok: true,
        decrypted: true,
        count: Array.isArray(decrypted?.profiles) ? decrypted.profiles.length : 0,
        config: decrypted,
      }));
    }).catch((err) => {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: redactSecrets(err.message) }));
    });
    return;
  }


    if (handleFleetHttp(req, res, db, parsedUrl.pathname, { port: PORT })) {
      return;
    }

    // Downstream Fleet Ingestion Harness Route
    if (parsedUrl.pathname === '/api/ingest/fleet' || parsedUrl.pathname === '/api/ingest/broadcast') {
      try {
        handleFleetIngestRequest(req, res, db, broadcastDaemon);
      } catch (err) {
        console.error('[-] Fleet ingest error:', err);
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
      }
      return;
    }

  // Stream API - Dynamic multi-identity upstream authorization proxy
  if (parsedUrl.pathname === '/api/stream') {
    globalSessionVault.handleStreamRequest(req, res).catch((err) => {
      console.error('[-] Stream error:', err);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // StreamHub Unified SSE Endpoint (Single connection multiplexer for all columns)
  if (parsedUrl.pathname === '/api/events/live') {
    globalStreamHub.handleLiveEventsRoute(req, res).catch((err) => {
      console.error('[-] StreamHub live events error:', err);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // Sanitized public profiles in Session Vault (zero-knowledge view)
  if (parsedUrl.pathname === '/api/vault/profiles') {
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(globalSessionVault.listPublicProfiles()));
      return;
    }

    if (req.method === 'POST') {
      if (!isSameOriginRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Cross-origin vault requests are not allowed.' }));
        return;
      }
      const contentType = (req.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase();
      if (contentType !== 'application/json') {
        res.writeHead(415, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Vault profile requests must use application/json.' }));
        return;
      }
      readJsonBody(req).then((payload) => {
        try {
          const profile = profileFromVaultPayload(payload);
          globalSessionVault.registerProfile(profile);
          uiVaultProfiles.set(profile.profileId, profile);
          persistUiVault();
          const publicProfile = globalSessionVault.getPublicProfile(profile.profileId);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, profile: publicProfile }));
        } catch (err) {
          const status = err.statusCode || 400;
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
      }).catch((err) => {
        const status = err.statusCode || 400;
        if (!res.headersSent) {
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
      });
      return;
    }

    res.writeHead(405, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Method not allowed' }));
    return;
  }

  if (parsedUrl.pathname.startsWith('/api/vault/profiles/')) {
    const rawSuffix = parsedUrl.pathname.slice('/api/vault/profiles/'.length);
    const isRevoke = rawSuffix.endsWith('/revoke');
    const profileId = decodeURIComponent(isRevoke ? rawSuffix.slice(0, -'/revoke'.length) : rawSuffix).trim();
    if (!profileId) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Profile id is required.' }));
      return;
    }
    if (isRevoke) {
      if (req.method !== 'POST') {
        res.writeHead(405, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Method not allowed' }));
        return;
      }
      if (!isSameOriginRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Cross-origin vault requests are not allowed.' }));
        return;
      }
      const cleanId = profileId.toLowerCase();
      const internal = globalSessionVault.getInternalCredentials(cleanId) || uiVaultProfiles.get(cleanId) || {};
      revokeAccountRemote(internal).then((revocation) => {
        const removed = globalSessionVault.removeProfile(cleanId);
        uiVaultProfiles.delete(cleanId);
        persistUiVault();
        res.writeHead(removed ? 200 : 404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(removed ? { ok: true, deleted: cleanId, revocation } : { error: 'Profile not found.' }));
      }).catch((err) => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: redactSecrets(err.message) }));
      });
      return;
    }
    if (req.method !== 'DELETE') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Method not allowed' }));
      return;
    }
    if (!isSameOriginRequest(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Cross-origin vault requests are not allowed.' }));
      return;
    }
    const cleanId = profileId.toLowerCase();
    const removed = globalSessionVault.removeProfile(cleanId);
    uiVaultProfiles.delete(cleanId);
    persistUiVault();
    res.writeHead(removed ? 200 : 404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(removed ? { ok: true, deleted: cleanId } : { error: 'Profile not found.' }));
    return;
  }

  // Pennant Hoist Broadcast Queue API (Enqueue & Ledger Inspection)
  if (parsedUrl.pathname === '/api/broadcast/queue') {
    if (!broadcastDaemon) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Broadcast Daemon is offline' }));
      return;
    }

    if (req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', async () => {
        try {
          const payload = JSON.parse(body);
          const queueId = broadcastDaemon.enqueueBroadcast(payload, payload.scheduledFor);

          const relayUrl = process.env.PENNANT_RELAY_URL || (process.env.RELAY_AUTH_SECRET ? DEFAULT_RELAY_URL : undefined);
          const authSecret = process.env.RELAY_AUTH_SECRET;
          const isFuture = payload.scheduledFor && new Date(payload.scheduledFor).getTime() > Date.now();

          if ((payload.sync_to_edge || payload.syncToEdge) && isFuture && relayUrl && authSecret && db) {
            syncJobToEdge(queueId, {
              db,
              sessionVault: globalSessionVault,
              relayUrl,
              authSecret,
            }).catch((e) => {
              console.warn(`[EDGE RELAY] Immediate edge sync failed for broadcast #${queueId}:`, e.message);
            });
          }

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ queueId, status: 'pending', scheduledFor: payload.scheduledFor }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
      });
      return;
    }

    if (req.method === 'GET') {
      const id = parsedUrl.searchParams.get('id');
      if (id) {
        const job = broadcastDaemon.getJob(Number(id));
        if (!job) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Job not found' }));
          return;
        }
        const ledger = broadcastDaemon.getLedgerEntries(Number(id));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ...job, ledger }));
        return;
      }

      if (!db) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'The schedule database is unavailable.' }));
        return;
      }
      const jobs = db.prepare('SELECT * FROM broadcast_queue ORDER BY id DESC LIMIT 100').all();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, jobs }));
      return;
    }

    res.writeHead(405, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Method not allowed' }));
    return;
  }

  // v0.6.0 Per-Destination Send States for a Queue Job
  const statesMatch = parsedUrl.pathname.match(/^\/api\/broadcast\/queue\/(\d+)\/states$/);
  if (statesMatch && req.method === 'GET') {
    if (!broadcastDaemon) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Broadcast Daemon is offline' }));
      return;
    }
    const jobId = Number(statesMatch[1]);
    const states = broadcastDaemon.getDestinationStates(jobId);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, queueId: jobId, states }));
    return;
  }

  // v0.5.0 Retry Failed Targets Only (never resend succeeded targets)
  const retryMatch = parsedUrl.pathname.match(/^\/api\/broadcast\/queue\/(\d+)\/retry-failed$/);
  if (retryMatch && req.method === 'POST') {
    if (!broadcastDaemon) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Broadcast Daemon is offline' }));
      return;
    }
    const jobId = Number(retryMatch[1]);
    broadcastDaemon.retryFailedTargets(jobId).then((result) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    }).catch((err) => {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: redactSecrets(err.message) }));
    });
    return;
  }

  if (parsedUrl.pathname === '/api/broadcast/ledger' && req.method === 'GET') {
    if (!broadcastDaemon) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Broadcast Daemon is offline' }));
      return;
    }
    const id = parsedUrl.searchParams.get('id');
    const entries = broadcastDaemon.getLedgerEntries(Number(id || 0));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(entries));
    return;
  }

  // Adaptive Background Media Airlock Staging
  if (parsedUrl.pathname === '/api/media/stage' && req.method === 'POST') {
    const contentType = (req.headers['content-type'] || '').toLowerCase();
    const chunks = [];
    let length = 0;
    const maxMediaBytes = 50 * 1024 * 1024;
    let tooLarge = false;

    req.on('data', chunk => {
      if (tooLarge) return;
      length += chunk.length;
      if (length > maxMediaBytes) {
        tooLarge = true;
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'File size exceeds 50MB limit' }));
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', async () => {
      if (tooLarge) return;
      const buffer = Buffer.concat(chunks);
      try {
        let fileBuffer = buffer;
        let mimeType = contentType.split(';')[0].trim() || 'image/png';
        let profileId = parsedUrl.searchParams.get('profile') || 'default';
        let targets = (parsedUrl.searchParams.get('targets') || 'atproto,mastodon,nostr').split(',');

        if (contentType.includes('application/json')) {
          const payload = JSON.parse(buffer.toString('utf-8'));
          if (payload.dataBase64) {
            fileBuffer = Buffer.from(payload.dataBase64, 'base64');
          }
          if (payload.mimeType) mimeType = payload.mimeType;
          if (payload.profileId) profileId = payload.profileId;
          if (payload.targets) targets = payload.targets;
        }

        const staged = await mediaAirlock.stageMediaAsset(fileBuffer, mimeType, {
          profileId,
          targets,
          altText: parsedUrl.searchParams.get('alt') || undefined,
        });

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(staged));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // Profiles List
  if (parsedUrl.pathname === '/profiles') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(getProfiles()));
    return;
  }

  // Launch Zen / Firefox Isolated Profile
  if (parsedUrl.pathname === '/launch') {
    if (!isSameOriginRequest(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Cross-origin browser launches are not allowed.' }));
      return;
    }

    const profileKey = parsedUrl.searchParams.get('profile');
    if (!profileKey || !/^[a-zA-Z0-9_-]+$/.test(profileKey)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Profile key must contain only letters, numbers, underscores, or hyphens.' }));
      return;
    }

    const profiles = getProfiles();
    const config = profiles.find(p => p.id === profileKey);

    if (!config) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid profile identity key.' }));
      return;
    }

    if (!BROWSER_PATH) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'No compatible browser detected. Install Zen or Firefox, or set ZEN_PATH or FIREFOX_PATH.' }));
      return;
    }

    const profileDir = path.join(PROFILE_ROOT, profileKey);
    const targetUrl = config.url || 'about:blank';

    try {
      fs.mkdirSync(profileDir, { recursive: true });
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `Unable to prepare browser profile: ${err.message}` }));
      return;
    }

    const browser = spawn(BROWSER_PATH, ['-profile', profileDir, '--no-remote', targetUrl], {
      detached: true,
      stdio: 'ignore'
    });
    browser.once('error', (err) => {
      console.error(`[ERROR] Spawning browser for ${profileKey}:`, err);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unable to launch the detected browser.' }));
      }
    });
    browser.once('spawn', () => {
      browser.unref();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ launched: profileKey, url: targetUrl }));
    });

    return;
  }

  // Queue Endpoints: GET, POST, DELETE /schedule
  if (parsedUrl.pathname === '/schedule') {
    if (req.method === 'GET') {
      if (!db) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'The schedule database is unavailable.' }));
        return;
      }
      const items = db.prepare("SELECT * FROM broadcast_queue ORDER BY scheduled_at ASC LIMIT 100").all();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(items));
      return;
    }

    if (req.method === 'POST') {
      if (!db) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'The schedule database is unavailable.' }));
        return;
      }
      if (!isSameOriginRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Cross-origin schedule requests are not allowed.' }));
        return;
      }
      const contentType = (req.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase();
      if (contentType !== 'application/json') {
        res.writeHead(415, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Schedule requests must use application/json.' }));
        return;
      }

      let body = '';
      let bodyLength = 0;
      let bodyTooLarge = false;
      req.on('data', chunk => {
        if (bodyTooLarge) return;
        bodyLength += chunk.length;
        if (bodyLength > MAX_SCHEDULE_REQUEST_BYTES) {
          bodyTooLarge = true;
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Schedule request exceeds the 1 MiB limit.' }));
          return;
        }
        body += chunk;
      });
      req.on('end', () => {
        if (bodyTooLarge) return;
        void (async () => {
        try {
          const payload = JSON.parse(body);
          const entries = Array.isArray(payload) ? payload : [payload];

          // v0.6.0 Safe Preview Send (Dry-Run Mode): validate without queuing or dispatching
          const isDryRun = Boolean((!Array.isArray(payload) && (payload.dry_run || payload.dryRun)) || entries.some((e) => e && (e.dry_run || e.dryRun)));
          if (isDryRun) {
            const plan = entries.filter((e) => e && e.message).map((item) => {
              const targetList = Array.isArray(item.targets)
                ? item.targets
                : (typeof item.targets === 'string' ? item.targets.split(',').map((t) => t.trim().toLowerCase()).filter(Boolean) : ['bluesky', 'mastodon']);
              return {
                account: String(item.account || 'pennant').trim() || 'pennant',
                targets: targetList,
                secretWarnings: scanForSecretLeaks(String(item.message || '')),
                scheduledAt: item.scheduled_at || item.scheduled_for || new Date().toISOString(),
              };
            });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ status: 'DRY_RUN', dryRun: true, count: plan.length, plan }));
            return;
          }

          const insertStmt = db.prepare(`
            INSERT INTO broadcast_queue (account, message, url, image_path, targets, scheduled_at, scheduled_for, status, payload_json)
            VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)
          `);

          let count = 0;
          const queueIds = [];
          const hostedJobs = [];
          for (const item of entries) {
            if (!item.message) continue;
              const submittedAccount = typeof item.account === 'string' ? item.account.trim() : '';
              item.account = submittedAccount || 'pennant';
                          const schedTime = item.scheduled_at || item.scheduled_for || new Date().toISOString();
              const info = insertStmt.run(
                item.account,
                item.message,
                item.url || '',
                item.image_path || '',
                item.targets || 'mastodon,bluesky',
                schedTime,
                schedTime,
                JSON.stringify({
                    ...item,
                    targets: Array.isArray(item.targets) 
                      ? item.targets 
                      : (typeof item.targets === 'string' ? item.targets.split(',').map(t => t.trim().toLowerCase()).filter(Boolean) : ['bluesky', 'mastodon'])
                  })
              );
            count++;

            const queueId = Number(info.lastInsertRowid);
            queueIds.push(queueId);
            if (item.hosted_relay || item.hostedRelay || item.sendViaHostedRelay) {
              hostedJobs.push({ id: queueId, item });
              continue;
            }

            const relayUrl = process.env.PENNANT_RELAY_URL || (process.env.RELAY_AUTH_SECRET ? DEFAULT_RELAY_URL : undefined);
            const authSecret = process.env.RELAY_AUTH_SECRET;
            const isFuture = new Date(item.scheduled_at).getTime() > Date.now();

            if ((item.sync_to_edge || item.syncToEdge) && isFuture && relayUrl && authSecret) {
              syncJobToEdge(queueId, {
                db,
                sessionVault: globalSessionVault,
                relayUrl,
                authSecret,
              }).then((edgeId) => {
                console.log(`[EDGE RELAY] Post #${queueId} synced immediately to edge (ID: ${edgeId})`);
              }).catch((e) => {
                console.warn(`[EDGE RELAY] Immediate edge sync failed for post #${queueId}:`, e.message);
              });
            }
          }

          for (const job of hostedJobs) {
            try {
              await syncJobToHostedRelay(job.id, {
                db,
                sessionVault: globalSessionVault,
                tier: job.item.tier,
                expiresAt: job.item.relayExpiresAt || job.item.expiresAt,
                authSecret: process.env.RELAY_AUTH_SECRET || process.env.PENNANT_HOSTED_SESSION,
              });
            } catch (hostedErr) {
              const message = hostedErr instanceof Error ? hostedErr.message : 'Hosted relay schedule failed.';
              const marked = applyQueueStatus(job.id, 'pending', 'failed', ', last_error = ?', [message]);
              if (!marked.ok) {
                try {
                  db.prepare("UPDATE broadcast_queue SET status = 'failed', last_error = ? WHERE id = ?").run(message, job.id);
                } catch {}
              }
              const code = hostedErr instanceof HostedRelayError ? hostedErr.code : 'rejected';
              const status = code === 'auth-missing' || code === 'auth-expired' ? 401 : code === 'tier-denied' ? 403 : code === 'unreachable' ? 502 : 400;
              res.writeHead(status, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: message, status: 'FAILED' }));
              return;
            }
          }

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'QUEUED', count: count, queueIds }));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: e.message }));
        }
        })();
      });
      return;
    }

    if (req.method === 'DELETE') {
      if (!isSameOriginRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Cross-origin schedule requests are not allowed.' }));
        return;
      }
      const id = parsedUrl.searchParams.get('id');
      if (!id) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Query parameter id is required.' }));
        return;
      }
      if (!db) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'The schedule database is unavailable.' }));
        return;
      }
      db.prepare("DELETE FROM broadcast_queue WHERE id = ?").run(id);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ deleted: id }));
      return;
    }

    res.writeHead(405, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Method not allowed' }));
    return;
  }

  // Serve built production web app from apps/hoist-web/dist if present, or dashboard.html fallback
  if (parsedUrl.pathname === '/' || parsedUrl.pathname === '/index.html') {
    const distPath = path.join(APP_ROOT, 'apps', 'hoist-web', 'dist', 'index.html');
    const dashPath = path.join(APP_ROOT, 'dashboard.html');
    const targetFile = fs.existsSync(distPath) ? distPath : dashPath;

    if (fs.existsSync(targetFile)) {
      let html = fs.readFileSync(targetFile, 'utf-8');
      const metaTag = `<meta name="pennant-session-token" content="${LAUNCH_SESSION_TOKEN}" />`;
      if (html.includes('</head>')) {
        html = html.replace('</head>', `  ${metaTag}\n</head>`);
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
      return;
    }
  }

  // Serve static assets from apps/hoist-web/dist
  if (parsedUrl.pathname.startsWith('/assets/')) {
    const assetPath = path.join(APP_ROOT, 'apps', 'hoist-web', 'dist', parsedUrl.pathname);
    if (fs.existsSync(assetPath)) {
      const ext = path.extname(assetPath).toLowerCase();
      const mimeTypes = {
        '.js': 'application/javascript',
        '.css': 'text/css',
        '.svg': 'image/svg+xml',
        '.png': 'image/png',
        '.woff2': 'font/woff2',
      };
      res.writeHead(200, {
        'Content-Type': mimeTypes[ext] || 'application/octet-stream',
        'Cache-Control': 'public, max-age=31536000, immutable',
      });
      res.end(fs.readFileSync(assetPath));
      return;
    }
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Endpoint not found' }));
});

export function startServer(customPort = PORT, customHost = HOST) {
  return new Promise((resolve, reject) => {
    server.listen(customPort, customHost, () => {
      if (broadcastDaemon) {
        broadcastDaemon.start();
      }

      if (IS_DAEMON_MODE) {
        console.log(`[PENNANT DAEMON] Headless Background Queue Daemon + StreamHub active on loopback: http://${customHost}:${customPort}/`);
        console.log(`                 Database: ${DB_PATH}`);
        console.log(`                 StreamHub live SSE: http://${customHost}:${customPort}/api/events/live`);
        resolve(server);
        return;
      }

      if (IS_TUI_MODE) {
        console.log(`[PENNANT TUI] Starting interactive ASCII terminal dashboard on http://${customHost}:${customPort}/`);
        import('./apps/hoist-cli/src/tui.ts').then(({ HoistTUI }) => {
          const tui = new HoistTUI(globalSessionVault, db);
          tui.startInteractive();
          resolve(server);
        }).catch(reject);
        return;
      }

      // Default mode: boot web console and open default browser
      const webUrl = `http://${customHost === '0.0.0.0' ? 'localhost' : customHost}:${customPort}/`;
      console.log(`[PENNANT] Fleet Console Active: ${webUrl}`);
      console.log(`          Browser Path: ${BROWSER_PATH || 'System Default'}`);
      console.log(`          Profile Root: ${PROFILE_ROOT}`);
      console.log(`          Database:     ${DB_PATH}`);

      if (!NO_BROWSER) {
        console.log(`[PENNANT] Launching default browser to ${webUrl}...`);
        openDefaultBrowser(webUrl);
      }
      resolve(server);
    });
    server.on('error', reject);
  });
}

export { server };

const isDirectExecution = process.argv[1] && (
  path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase() ||
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(APP_ROOT, 'pennant-launcher.js').toLowerCase()
);

if (isDirectExecution) {
  const cliArgs = process.argv.slice(2);
  if (cliArgs[0] === 'queue' && cliArgs[1] === 'sync-edge') {
    import('./apps/hoist-cli/src/queue-edge-cli.ts').then(({ runQueueSyncEdgeCli }) => {
      runQueueSyncEdgeCli(cliArgs.slice(2)).catch((err) => {
        console.error('[-] Queue Sync-Edge CLI Error:', err.message);
        process.exit(1);
      });
    });
  } else if (cliArgs[0] === 'draft' || cliArgs[0] === 'schedule' || cliArgs[0] === 'blast') {
    const result = runFleetCli(cliArgs, db || null);
    console.log(JSON.stringify(result));
    process.exit(result.ok ? 0 : 1);
  } else {
    startServer();
  }
}





