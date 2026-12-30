/**
 * Pennant Hoist - Loopback OAuth 2.0 + PKCE (S256) Listener
 *
 * Binds strictly to 127.0.0.1, verifies state with constant-time compare,
 * enforces single-use callback handling with a 2-minute TTL, and never logs secrets.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import crypto from 'node:crypto';
import http from 'node:http';

export const OAUTH_LOOPBACK_HOST = '127.0.0.1';
export const OAUTH_LISTENER_TTL_MS = 2 * 60 * 1000;

export interface PkcePair {
  codeVerifier: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
}

export function generatePkcePair(): PkcePair {
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto
    .createHash('sha256')
    .update(codeVerifier, 'ascii')
    .digest('base64url');
  return {
    codeVerifier,
    codeChallenge,
    codeChallengeMethod: 'S256',
  };
}

export function generateOAuthState(): string {
  return crypto.randomBytes(24).toString('base64url');
}

/**
 * Constant-time comparison of OAuth state values via SHA-256 digests.
 */
export function verifyOAuthState(expected: string, received: string): boolean {
  if (typeof expected !== 'string' || typeof received !== 'string') return false;
  if (!expected || !received) return false;
  const a = crypto.createHash('sha256').update(expected, 'utf8').digest();
  const b = crypto.createHash('sha256').update(received, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

export interface LoopbackOAuthListenerOptions {
  expectedState: string;
  port?: number;
  callbackPath?: string;
  ttlMs?: number;
}

export interface LoopbackOAuthResult {
  ok: boolean;
  code?: string;
  state?: string;
  error?: string;
}

export interface LoopbackOAuthListener {
  callbackUrl: string;
  port: number;
  waitForCallback: () => Promise<LoopbackOAuthResult>;
  close: () => Promise<void>;
}

/**
 * Starts a single-use HTTP listener bound strictly to 127.0.0.1.
 * Automatically closes on the first callback or after the TTL expires.
 */
export async function startLoopbackOAuthListener(
  options: LoopbackOAuthListenerOptions,
): Promise<LoopbackOAuthListener> {
  const callbackPath = options.callbackPath || '/oauth/callback';
  const ttlMs = options.ttlMs ?? OAUTH_LISTENER_TTL_MS;
  let handled = false;
  let closed = false;
  let ttlTimer: ReturnType<typeof setTimeout> | null = null;
  let resolveCallback: ((result: LoopbackOAuthResult) => void) | null = null;

  const callbackPromise = new Promise<LoopbackOAuthResult>((resolve) => {
    resolveCallback = resolve;
  });

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', `http://${OAUTH_LOOPBACK_HOST}`);
    if (reqUrl.pathname !== callbackPath) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }

    if (handled) {
      res.writeHead(410, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Callback already consumed.');
      return;
    }

    handled = true;
    const state = reqUrl.searchParams.get('state') || '';
    const code = reqUrl.searchParams.get('code') || '';
    const error = reqUrl.searchParams.get('error') || '';

    if (error) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body><p>Authorization declined. You may close this tab.</p></body></html>');
      finish({ ok: false, error: 'OAuth authorization was declined.' });
      return;
    }

    if (!verifyOAuthState(options.expectedState, state)) {
      res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body><p>Invalid state parameter. Authorization rejected.</p></body></html>');
      finish({ ok: false, error: 'OAuth state verification failed.' });
      return;
    }

    if (!code) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body><p>Missing authorization code.</p></body></html>');
      finish({ ok: false, error: 'OAuth callback missing authorization code.' });
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><body><p>Authorization complete. You may return to Pennant Social.</p></body></html>');
    finish({ ok: true, code, state });
  });

  function finish(result: LoopbackOAuthResult): void {
    if (ttlTimer) {
      clearTimeout(ttlTimer);
      ttlTimer = null;
    }
    if (resolveCallback) {
      const done = resolveCallback;
      resolveCallback = null;
      done(result);
    }
    void closeServer();
  }

  function closeServer(): Promise<void> {
    if (closed) return Promise.resolve();
    closed = true;
    if (ttlTimer) {
      clearTimeout(ttlTimer);
      ttlTimer = null;
    }
    return new Promise((resolve) => {
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, OAUTH_LOOPBACK_HOST, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const boundPort = typeof addr === 'object' && addr ? addr.port : 0;
  const callbackUrl = `http://${OAUTH_LOOPBACK_HOST}:${boundPort}${callbackPath}`;

  ttlTimer = setTimeout(() => {
    if (!handled) {
      handled = true;
      finish({ ok: false, error: 'OAuth listener timed out.' });
    }
  }, ttlMs);
  ttlTimer.unref?.();

  return {
    callbackUrl,
    port: boundPort,
    waitForCallback: () => callbackPromise,
    close: async () => {
      if (!handled) {
        handled = true;
        finish({ ok: false, error: 'OAuth listener closed.' });
      }
      await closeServer();
    },
  };
}
