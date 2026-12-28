#!/usr/bin/env node
/**
 * Sign a NIP-01 kind 1 note and publish it to the relay pool.
 *
 * NOSTR_NSEC is read from the environment. The command line accepts the
 * message, an optional URL, and --dry-run. Dry-run prints the event id
 * and pubkey after the local signature. A live publish exits 0 when at
 * least one relay accepts the note.
 * V4V_LIGHTNING_ADDRESS or --zap-address adds a NIP-57 zap tag. An enable
 * token or an empty --zap selects pennant@laylinedigital.com. Omitting both
 * leaves the tag list empty.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { attributionLine } from '../packages/core/src/attribution/protocol-badge.ts';
import { preSignNostrNote, resolveV4VLightningAddress } from '../packages/core/src/scheduler/edge-bridge.ts';

export const NOSTR_ATTRIBUTION_LINE = attributionLine('nostr');
export const RELAY_URLS = [
  'wss://relay.damus.io',
  'wss://nos.lol',
  'wss://relay.primal.net',
];
const RELAY_TIMEOUT_MS = 15000;

export function composeNostrContent(message, url, includeAttribution = true) {
  let body = String(message ?? '').trim();
  if (body.endsWith(NOSTR_ATTRIBUTION_LINE)) {
    body = body.slice(0, -NOSTR_ATTRIBUTION_LINE.length).trim();
  }
  const link = String(url ?? '').trim();
  if (link && !body.includes(link)) {
    body = body ? `${body}\n\n${link}` : link;
  }
  if (!includeAttribution) return body;
  if (!body) return NOSTR_ATTRIBUTION_LINE;
  return `${body}\n\n${NOSTR_ATTRIBUTION_LINE}`;
}

export function signBroadcastNote({ message, url, nsec, createdAt, zapAddress, env, includeAttribution = true }) {
  const secret = String(nsec ?? '').trim();
  if (!secret) {
    throw new Error('NOSTR_NSEC is not set.');
  }
  if (createdAt && Number.isNaN(Date.parse(createdAt))) {
    throw new Error('created-at must be an ISO timestamp.');
  }
  const content = composeNostrContent(message, url, includeAttribution);
  const when = createdAt || new Date().toISOString();
  const source = env || process.env;
  const lightning = resolveV4VLightningAddress(
    zapAddress,
    zapAddress === undefined ? source.V4V_LIGHTNING_ADDRESS : undefined,
  );
  return preSignNostrNote(content, secret, when, RELAY_URLS, lightning);
}

function defaultOpenSocket(url) {
  if (process.env.PENNANT_NOSTR_BLOCK_SOCKETS === '1') {
    throw new Error('relay socket blocked');
  }
  if (typeof WebSocket !== 'function') {
    throw new Error('WebSocket is not available in this Node runtime.');
  }
  return new WebSocket(url);
}

function readFrame(data, onText) {
  if (typeof data === 'string') {
    onText(data);
    return;
  }
  if (data && typeof data.text === 'function') {
    data.text().then(onText).catch(() => {});
    return;
  }
  try {
    onText(Buffer.from(data).toString('utf8'));
  } catch {
    // Ignore frames that are not UTF-8 text.
  }
}

function finishReceipt(state, receipt) {
  if (state.settled) return;
  state.settled = true;
  clearTimeout(state.timer);
  try {
    state.socket?.close();
  } catch {
    // Closing a failed socket can throw. The receipt already records the outcome.
  }
  state.resolve(receipt);
}

export function publishToRelay(relay, event, openSocket = defaultOpenSocket, timeoutMs = RELAY_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const state = { settled: false, timer: null, socket: null, resolve };
    state.timer = setTimeout(() => {
      finishReceipt(state, {
        relay,
        ok: false,
        frame: null,
        message: 'timed out waiting for relay OK',
      });
    }, timeoutMs);

    try {
      state.socket = openSocket(relay);
    } catch {
      finishReceipt(state, {
        relay,
        ok: false,
        frame: null,
        message: 'socket open failed',
      });
      return;
    }

    const socket = state.socket;
    socket.addEventListener('open', () => {
      try {
        socket.send(JSON.stringify(['EVENT', event]));
      } catch {
        finishReceipt(state, {
          relay,
          ok: false,
          frame: null,
          message: 'failed to send EVENT',
        });
      }
    });
    socket.addEventListener('message', (ev) => {
      readFrame(ev.data, (text) => {
        let frame;
        try {
          frame = JSON.parse(text);
        } catch {
          return;
        }
        if (!Array.isArray(frame) || frame[0] !== 'OK' || frame[1] !== event.id) return;
        const accepted = frame[2] === true;
        finishReceipt(state, {
          relay,
          ok: accepted,
          frame,
          message: typeof frame[3] === 'string' ? frame[3] : '',
        });
      });
    });
    socket.addEventListener('error', () => {
      finishReceipt(state, {
        relay,
        ok: false,
        frame: null,
        message: 'websocket error',
      });
    });
    socket.addEventListener('close', () => {
      finishReceipt(state, {
        relay,
        ok: false,
        frame: null,
        message: 'socket closed before OK',
      });
    });
  });
}

function formatReceipt(receipt, event) {
  const frame = receipt.frame || ['OK', event.id, false, receipt.message];
  return `${receipt.relay} ${JSON.stringify(frame)}`;
}

function relayAccepted(receipt, eventId) {
  const frame = receipt.frame;
  return Array.isArray(frame)
    && frame[0] === 'OK'
    && frame[1] === eventId
    && frame[2] === true;
}

export async function runNostrBroadcast(options, hooks = {}) {
  const nsec = options.nsec ?? hooks.env?.NOSTR_NSEC ?? process.env.NOSTR_NSEC;
  const env = hooks.env || process.env;
  const signed = signBroadcastNote({
    message: options.message,
    url: options.url,
    nsec,
    createdAt: options.createdAt,
    zapAddress: options.zapAddress,
    env,
    includeAttribution: options.includeAttribution !== false,
  });
  const event = signed.signedEvent;
  const write = hooks.write || ((text) => { console.log(text); });
  write(`event_id: ${event.id}`);
  write(`pubkey: ${event.pubkey}`);
  if (options.dryRun) {
    write(JSON.stringify({
      dryRun: true,
      id: event.id,
      pubkey: event.pubkey,
      kind: event.kind,
      created_at: event.created_at,
      content: event.content,
      tags: event.tags,
      zapAddress: signed.zapAddress,
      relays: signed.relays,
    }));
    return { dryRun: true, event, relays: signed.relays, receipts: [] };
  }
  const relays = Array.isArray(options.relays) && options.relays.length > 0
    ? options.relays
    : signed.relays;
  const openSocket = hooks.openSocket || defaultOpenSocket;
  const warn = hooks.warn || ((text) => { console.warn(text); });
  const receipts = await Promise.all(
    relays.map((relay) => publishToRelay(relay, event, openSocket)),
  );
  for (const receipt of receipts) {
    const line = formatReceipt(receipt, event);
    write(line);
    if (!relayAccepted(receipt, event.id)) warn(line);
  }
  return {
    dryRun: false,
    event,
    relays,
    receipts,
  };
}

function refuseCliSecret(argv) {
  const valueFlags = new Set(['--message', '--url', '--created-at', '--zap-address']);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] ?? '');
    const flag = arg.split('=')[0];
    if (/nsec/i.test(flag) || /private/i.test(flag) || flag === '--secret' || flag === '--key') {
      console.error('Refusing a secret on the command line. Set NOSTR_NSEC in the environment.');
      return true;
    }
    if (valueFlags.has(flag)) {
      if (!arg.includes('=')) i += 1;
      continue;
    }
    if (/nsec1/i.test(arg) || /^[0-9a-f]{64}$/i.test(arg)) {
      console.error('Refusing a secret on the command line. Set NOSTR_NSEC in the environment.');
      return true;
    }
  }
  return false;
}

export function parseBroadcastArgs(argv) {
  const parsed = { dryRun: false, message: '', url: '', createdAt: '', zap: false, includeAttribution: true };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] ?? '');
    if (arg === '--dry-run') {
      parsed.dryRun = true;
      continue;
    }
    if (arg === '--no-attribution') {
      parsed.includeAttribution = false;
      continue;
    }
    if (arg === '--message' || arg.startsWith('--message=')) {
      parsed.message = arg.startsWith('--message=') ? arg.slice('--message='.length) : String(argv[++i] ?? '');
      continue;
    }
    if (arg === '--url' || arg.startsWith('--url=')) {
      parsed.url = arg.startsWith('--url=') ? arg.slice('--url='.length) : String(argv[++i] ?? '');
      continue;
    }
    if (arg === '--created-at' || arg.startsWith('--created-at=')) {
      parsed.createdAt = arg.startsWith('--created-at=')
        ? arg.slice('--created-at='.length)
        : String(argv[++i] ?? '');
      continue;
    }
    if (arg === '--zap') {
      parsed.zap = true;
      continue;
    }
    if (arg === '--zap-address' || arg.startsWith('--zap-address=')) {
      parsed.zapAddress = arg.startsWith('--zap-address=')
        ? arg.slice('--zap-address='.length)
        : String(argv[++i] ?? '');
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  return parsed;
}

export async function cli(argv, env = process.env, hooks = {}) {
  if (refuseCliSecret(argv)) return 2;
  const parsed = parseBroadcastArgs(argv);
  if (!String(parsed.message ?? '').trim()) {
    console.error('A message is required.');
    return 1;
  }
  if (/^nsec1/i.test(String(parsed.message).trim()) || /^nsec1/i.test(String(parsed.url).trim())) {
    console.error('Refusing to sign a note that carries a secret key.');
    return 2;
  }
  if (!String(env.NOSTR_NSEC ?? '').trim()) {
    console.error('NOSTR_NSEC is not set.');
    return 1;
  }
  const zapAddress = Object.prototype.hasOwnProperty.call(parsed, 'zapAddress') || parsed.zap
    ? (parsed.zapAddress || '')
    : undefined;
  const result = await runNostrBroadcast({
    message: parsed.message,
    url: parsed.url,
    createdAt: parsed.createdAt || undefined,
    dryRun: parsed.dryRun,
    nsec: env.NOSTR_NSEC,
    zapAddress,
    includeAttribution: parsed.includeAttribution,
    relays: hooks.relays,
  }, { ...hooks, env });
  if (result.dryRun) return 0;
  const accepted = result.receipts.some((receipt) => relayAccepted(receipt, result.event.id));
  return accepted ? 0 : 1;
}

function safeError(err) {
  const message = err instanceof Error ? err.message : 'Nostr broadcast failed.';
  if (/nsec1/i.test(message)) return 'Nostr broadcast failed.';
  return message;
}

async function main() {
  try {
    const code = await cli(process.argv.slice(2), process.env);
    process.exit(code);
  } catch (err) {
    console.error(safeError(err));
    process.exit(1);
  }
}

const entry = process.argv[1] ? path.resolve(process.argv[1]) : '';
const here = fileURLToPath(import.meta.url);
if (entry && path.normalize(entry).toLowerCase() === path.normalize(here).toLowerCase()) {
  main();
}
