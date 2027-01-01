/**
 * Pennant Hoist - SSRF Guard, Transport Safety, HTML Escaping, and Secret Redaction
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import dns from 'node:dns/promises';
import net from 'node:net';

export const MAX_DISCOVERY_BYTES = 64 * 1024;
export const DEFAULT_DISCOVERY_TIMEOUT_MS = 5000;
export const DEFAULT_MAX_REDIRECTS = 3;

export interface DiscoveryFetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  fetchImpl?: typeof fetch;
  lookupImpl?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
}

export interface DiscoveryFetchResult {
  ok: boolean;
  status: number;
  url: string;
  contentType: string;
  text: string;
  json?: unknown;
}

function parseIpv4Octets(ip: string): number[] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return nums;
}

function isBlockedIpv4(ip: string): boolean {
  const octets = parseIpv4Octets(ip);
  if (!octets) return false;
  const [a, b] = octets;
  // 0.0.0.0/8
  if (a === 0) return true;
  // 127.0.0.0/8 loopback
  if (a === 127) return true;
  // 10.0.0.0/8 private
  if (a === 10) return true;
  // 172.16.0.0/12 private
  if (a === 172 && b >= 16 && b <= 31) return true;
  // 192.168.0.0/16 private
  if (a === 192 && b === 168) return true;
  // 169.254.0.0/16 link-local including 169.254.169.254 metadata
  if (a === 169 && b === 254) return true;
  // 100.64.0.0/10 carrier-grade NAT
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

/**
 * Returns true if an IPv4 or IPv6 address falls in loopback, private, link-local,
 * unique-local, unspecified, or IPv4-mapped reserved space.
 */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = String(rawIp || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!ip) return true;

  const zoneIdx = ip.indexOf('%');
  const clean = zoneIdx >= 0 ? ip.slice(0, zoneIdx) : ip;

  const family = net.isIP(clean);
  if (family === 4) {
    return isBlockedIpv4(clean);
  }
  if (family === 6) {
    // :: unspecified and ::1 loopback
    if (clean === '::' || clean === '::1') return true;
    // Expanded forms of ::1 or ::
    if (/^(0+:){7}0*1$/.test(clean) || /^(0+:){7}0+$/.test(clean)) return true;
    // IPv4-mapped IPv6 ::ffff:a.b.c.d
    const v4Mapped = clean.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (v4Mapped) return isBlockedIpv4(v4Mapped[1]);
    // Hex form of IPv4-mapped IPv6 ::ffff:7f00:1
    const v4MappedHex = clean.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (v4MappedHex) {
      const hi = parseInt(v4MappedHex[1], 16);
      const lo = parseInt(v4MappedHex[2], 16);
      const dotted = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isBlockedIpv4(dotted);
    }
    // fc00::/7 unique local addresses (fc00..fdff)
    const firstHextet = clean.split(':')[0];
    if (firstHextet && /^[0-9a-f]{1,4}$/.test(firstHextet)) {
      const firstVal = parseInt(firstHextet, 16);
      if ((firstVal & 0xfe00) === 0xfc00) return true;
      // fe80::/10 link-local
      if ((firstVal & 0xffc0) === 0xfe80) return true;
    }
    return false;
  }
  return true;
}

/**
 * Validates that a discovery/registration URL is strictly https:// without
 * embedded credentials or private/loopback IP literals.
 */
export function validateDiscoveryUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error('Discovery URL is invalid.');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('Discovery requests require https:// URLs only.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Discovery URLs must not contain embedded credentials.');
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!hostname) {
    throw new Error('Discovery URL hostname is empty.');
  }
  if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local')) {
    throw new Error('Discovery requests to loopback or local hosts are blocked.');
  }
  if (net.isIP(hostname) !== 0 && isPrivateOrReservedIp(hostname)) {
    throw new Error(`Discovery request blocked for reserved IP address.`);
  }
  return parsed;
}

async function defaultLookup(hostname: string): Promise<Array<{ address: string; family: number }>> {
  const results = await dns.lookup(hostname, { all: true, verbatim: true });
  return Array.isArray(results) ? results : [results];
}

async function assertHostnameNotPrivate(
  hostname: string,
  lookupImpl: (h: string) => Promise<Array<{ address: string; family: number }>>,
): Promise<void> {
  const cleanHost = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (net.isIP(cleanHost) !== 0) {
    if (isPrivateOrReservedIp(cleanHost)) {
      throw new Error('Discovery request blocked for reserved IP address.');
    }
    return;
  }
  const records = await lookupImpl(cleanHost);
  if (!records || records.length === 0) {
    throw new Error('Discovery hostname did not resolve.');
  }
  for (const record of records) {
    if (isPrivateOrReservedIp(record.address)) {
      throw new Error('Discovery request blocked after DNS resolution to private or reserved IP.');
    }
  }
}

async function readBodyWithCap(response: Response, maxBytes: number): Promise<string> {
  const contentLength = response.headers.get('content-length');
  if (contentLength && Number(contentLength) > maxBytes) {
    throw new Error(`Discovery response exceeds the ${maxBytes} byte limit.`);
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error(`Discovery response exceeds the ${maxBytes} byte limit.`);
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch { /* ignore cancel errors */ }
        throw new Error(`Discovery response exceeds the ${maxBytes} byte limit.`);
      }
      chunks.push(value);
    }
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}

/**
 * Performs an SSRF-guarded HTTPS fetch for discovery and OAuth registration.
 * Enforces https:// only, DNS resolution checks, redirect re-validation,
 * 5 second timeout, and 64 KiB response cap.
 */
export async function safeDiscoveryFetch(
  rawUrl: string,
  options: DiscoveryFetchOptions = {},
): Promise<DiscoveryFetchResult> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const lookupImpl = options.lookupImpl ?? defaultLookup;
  const timeoutMs = options.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? MAX_DISCOVERY_BYTES;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;

  let currentUrl = validateDiscoveryUrl(rawUrl).toString();
  let redirects = 0;

  while (true) {
    const parsed = validateDiscoveryUrl(currentUrl);
    await assertHostnameNotPrivate(parsed.hostname, lookupImpl);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
      response = await fetchImpl(currentUrl, {
        method: options.method ?? 'GET',
        headers: options.headers,
        body: options.body,
        redirect: 'manual',
        signal: controller.signal,
      });
    } catch (err: unknown) {
      clearTimeout(timer);
      const isAbort = err instanceof Error && err.name === 'AbortError';
      if (isAbort) {
        throw new Error(`Discovery request timed out after ${timeoutMs}ms.`);
      }
      const msg = err instanceof Error ? err.message : 'Discovery fetch failed.';
      throw new Error(redactSecrets(msg));
    }

    try {
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (!location) {
          throw new Error('Redirect response missing Location header.');
        }
        redirects += 1;
        if (redirects > maxRedirects) {
          throw new Error('Discovery request exceeded maximum redirect count.');
        }
        const nextUrl = new URL(location, currentUrl);
        currentUrl = validateDiscoveryUrl(nextUrl.toString()).toString();
        continue;
      }

      const text = await readBodyWithCap(response, maxBytes);
      const contentType = response.headers.get('content-type') || '';
      let json: unknown;
      if (contentType.toLowerCase().includes('json') || text.trim().startsWith('{') || text.trim().startsWith('[')) {
        try { json = JSON.parse(text); } catch { /* leave undefined */ }
      }
      return {
        ok: response.ok,
        status: response.status,
        url: currentUrl,
        contentType,
        text,
        json,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Enforces wss:// transport for Nostr relays by default.
 * Insecure ws:// is rejected unless explicitly allowed for local loopback testing.
 */
export function validateNostrRelayUrl(
  relayUrl: string,
  options: { allowInsecureLocalWs?: boolean } = {},
): { valid: boolean; url?: string; error?: string } {
  const raw = String(relayUrl || '').trim();
  if (!raw) return { valid: false, error: 'Relay URL is required.' };
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { valid: false, error: 'Relay URL is malformed.' };
  }
  if (parsed.protocol === 'wss:') {
    return { valid: true, url: parsed.toString() };
  }
  if (parsed.protocol === 'ws:') {
    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
    if (options.allowInsecureLocalWs === true && isLoopback) {
      return { valid: true, url: parsed.toString() };
    }
    return { valid: false, error: 'Insecure ws:// relay rejected. Use wss:// transport.' };
  }
  return { valid: false, error: 'Nostr relay URL must use wss://.' };
}

/**
 * Escapes untrusted external text for safe HTML rendering.
 */
export function escapeHtmlText(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Strips HTML tags and normalizes plain text for safe display (e.g. update notices).
 */
export function stripHtmlToPlainText(value: unknown, maxLen = 1000): string {
  return String(value ?? '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

/**
 * Redacts tokens, passwords, Nostr secret keys, and bearer headers from logs and error text.
 */
export function redactSecrets(input: unknown): string {
  let text = String(input ?? '');
  if (!text) return '';
  text = text.replace(/nsec1[02-9ac-hj-np-z]{20,}/gi, '[REDACTED_NSEC]');
  text = text.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]');
  text = text.replace(/\bsyt_[A-Za-z0-9._-]{10,}\b/g, '[REDACTED_MATRIX_TOKEN]');
  text = text.replace(/\b[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}\b/gi, '[REDACTED_APP_PASSWORD]');
  text = text.replace(/("(?:password|token|accessJwt|refreshJwt|access_token|secret|nsec|hexPrivateKey|client_secret)"\s*:\s*")[^"]*(")/gi, '$1[REDACTED]$2');
  text = text.replace(/((?:password|token|secret|client_secret)=)[^&\s]+/gi, '$1[REDACTED]');
  text = text.replace(/\b[0-9a-f]{64}\b/gi, (match) => match.slice(0, 6) + '...[REDACTED]');
  return text;
}

export interface SecretLeakMatch {
  kind: 'api_key' | 'bearer_token' | 'private_key' | 'env_line' | 'high_entropy_token';
  label: string;
  preview: string;
}

function shannonEntropy(value: string): number {
  if (!value) return 0;
  const counts = new Map<string, number>();
  for (const ch of value) {
    counts.set(ch, (counts.get(ch) || 0) + 1);
  }
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function maskPreview(raw: string): string {
  const clean = String(raw || '').trim();
  if (clean.length <= 10) return '[REDACTED]';
  return `${clean.slice(0, 4)}...${clean.slice(-4)}`;
}

/**
 * Scans outbound composer text for accidental API keys, bearer tokens,
 * private keys, .env assignment lines, or high-entropy token-like strings.
 */
export function scanForSecretLeaks(text: string): SecretLeakMatch[] {
  const input = String(text || '');
  if (!input.trim()) return [];

  const matches: SecretLeakMatch[] = [];
  const seen = new Set<string>();
  const addMatch = (kind: SecretLeakMatch['kind'], label: string, raw: string) => {
    const key = `${kind}:${raw}`;
    if (seen.has(key)) return;
    seen.add(key);
    matches.push({ kind, label, preview: maskPreview(raw) });
  };

  const patterns: Array<{ kind: SecretLeakMatch['kind']; label: string; regex: RegExp }> = [
    { kind: 'private_key', label: 'Nostr nsec private key', regex: /\bnsec1[02-9ac-hj-np-z]{20,}\b/gi },
    { kind: 'private_key', label: 'PEM private key block', regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g },
    { kind: 'bearer_token', label: 'Bearer authorization token', regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi },
    { kind: 'api_key', label: 'API key or access token', regex: /\b(?:sk_live_|sk_test_|rk_live_|pk_live_|ghp_|gho_|github_pat_|xoxb-|xoxp-|AKIA|syt_)[A-Za-z0-9._-]{10,}\b/g },
    { kind: 'env_line', label: '.env secret assignment', regex: /^\s*[A-Z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|DSN|AUTH)[A-Z0-9_]*\s*=\s*\S{6,}/gm },
  ];

  for (const { kind, label, regex } of patterns) {
    for (const m of input.matchAll(regex)) {
      if (m[0]) addMatch(kind, label, m[0]);
    }
  }

  // High-entropy token check on standalone non-URL, non-whitespace tokens >= 28 chars
  const tokens = input.split(/\s+/);
  for (const rawTok of tokens) {
    const tok = rawTok.replace(/^["'`([{]+|["'`)\]},.;:!?]+$/g, '');
    if (tok.length < 28 || /^https?:\/\//i.test(tok) || /^nostr:/i.test(tok)) continue;
    if (!/[A-Za-z]/.test(tok) || !/[0-9]/.test(tok)) continue;
    if (/^[A-Za-z0-9._~+/=-]{28,}$/.test(tok) && shannonEntropy(tok) >= 4.2) {
      addMatch('high_entropy_token', 'High-entropy secret-like token', tok);
    }
  }

  return matches;
}

export interface ActionableErrorInfo {
  title: string;
  action: string;
  raw: string;
  code: string;
}

/**
 * Maps HTTP, OAuth, and Nostr/WebSocket relay error codes to plain-English
 * actionable guidance while keeping redacted raw details available.
 */
export function mapActionableError(input: {
  status?: number;
  code?: string;
  message?: string;
  protocol?: string;
}): ActionableErrorInfo {
  const status = Number(input.status || 0);
  const rawMessage = redactSecrets(input.message || '');
  const code = String(input.code || '').trim().toLowerCase();
  const combined = `${code} ${rawMessage}`.toLowerCase();

  if (code === 'invalid_grant' || combined.includes('invalid_grant') || code === 'expired_token' || combined.includes('expired')) {
    return {
      title: 'Session or OAuth token expired',
      action: 'Reconnect this account in Accounts to refresh your sign-in token, then tap Retry Failed Only.',
      raw: rawMessage || `code=${code || status}`,
      code: code || String(status || 'expired_token'),
    };
  }
  if (code === 'access_denied' || combined.includes('access_denied')) {
    return {
      title: 'Authorization was denied',
      action: 'Approve the requested posting permissions in your account settings and reconnect.',
      raw: rawMessage || 'access_denied',
      code: 'access_denied',
    };
  }
  if (code === 'invalid_client' || code === 'pkce_mismatch' || combined.includes('pkce')) {
    return {
      title: 'OAuth client check failed',
      action: 'Restart the sign-in flow from Accounts so a fresh PKCE challenge is created.',
      raw: rawMessage || code,
      code: code || 'oauth_client_error',
    };
  }
  if (status === 401 || combined.includes('unauthorized')) {
    return {
      title: 'Authentication rejected (HTTP 401)',
      action: 'Verify your app password, access token, or session in Accounts and retry.',
      raw: rawMessage || 'HTTP 401 Unauthorized',
      code: '401',
    };
  }
  if (status === 403 || combined.includes('forbidden')) {
    return {
      title: 'Permission denied (HTTP 403)',
      action: 'Confirm this account has write/post scope or room permission on the target server.',
      raw: rawMessage || 'HTTP 403 Forbidden',
      code: '403',
    };
  }
  if (status === 404) {
    return {
      title: 'Endpoint or room not found (HTTP 404)',
      action: 'Check the instance URL, PDS host, or Matrix room ID in Accounts.',
      raw: rawMessage || 'HTTP 404 Not Found',
      code: '404',
    };
  }
  if (status === 413 || combined.includes('too large')) {
    return {
      title: 'Media or payload too large (HTTP 413)',
      action: 'Attach a smaller image or enable client-side media resize before sending.',
      raw: rawMessage || 'HTTP 413 Payload Too Large',
      code: '413',
    };
  }
  if (status === 429 || combined.includes('rate-limited') || combined.includes('rate limit')) {
    return {
      title: 'Rate limit reached (429)',
      action: 'Wait a minute before tapping Retry Failed Only so the server window resets.',
      raw: rawMessage || 'HTTP 429 Rate Limited',
      code: '429',
    };
  }
  if (combined.includes('pow:')) {
    return {
      title: 'Relay requires Proof-of-Work',
      action: 'Remove the relay or switch to a relay that does not require NIP-13 PoW.',
      raw: rawMessage,
      code: 'relay_pow',
    };
  }
  if (combined.includes('blocked:') || combined.includes('restricted:')) {
    return {
      title: 'Relay rejected this note',
      action: 'Check whether the relay requires registration or paid admission, or try another relay.',
      raw: rawMessage,
      code: 'relay_blocked',
    };
  }
  if (combined.includes('duplicate')) {
    return {
      title: 'Duplicate post rejected',
      action: 'This exact note was already accepted by the server or relay.',
      raw: rawMessage,
      code: 'duplicate',
    };
  }
  if (combined.includes('econnrefused') || combined.includes('etimedout') || status === 502 || status === 503 || status === 504) {
    return {
      title: 'Server or relay unreachable',
      action: 'Check your network connection or remote server status, then tap Retry Failed Only.',
      raw: rawMessage || `HTTP ${status}`,
      code: String(status || 'network_unreachable'),
    };
  }
  if (status >= 500) {
    return {
      title: `Remote server error (HTTP ${status})`,
      action: 'The destination server returned an internal error. Retry failed destinations shortly.',
      raw: rawMessage || `HTTP ${status}`,
      code: String(status),
    };
  }
  return {
    title: input.protocol ? `${input.protocol} delivery failed` : 'Delivery failed',
    action: 'Review the raw error details below, adjust the account or post, and tap Retry Failed Only.',
    raw: rawMessage || 'Unknown error',
    code: code || String(status || 'unknown'),
  };
}
