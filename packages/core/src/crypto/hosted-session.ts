/**
 * Hosted login sessions.
 *
 * The browser receives a session id and a token. The vault stores only the
 * token hash. Public views omit the token, upstream bearer secrets, and nsec keys.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import crypto from 'node:crypto';

export const HOSTED_SESSION_TTL_MS = 12 * 60 * 60 * 1000;

/** SHA-256 digest of a hosted login token. The vault stores this digest, never the token. */
export function hashHostedSessionToken(token: string): Buffer {
  return crypto.createHash('sha256').update(token, 'utf8').digest();
}

export interface PublicHostedSession {
  sessionId: string;
  profileId: string;
  deployment: 'hosted';
  issuedAt: string;
  expiresAt: string;
}

interface HostedRecord {
  profileId: string;
  tokenHash: Buffer;
  issuedAt: number;
  expiresAt: number;
}

export class HostedSessionBoundary {
  private records = new Map<string, HostedRecord>();

  public issue(profileId: string, options?: { ttlMs?: number; nowMs?: number }): {
    sessionId: string;
    token: string;
    expiresAt: string;
  } {
    const now = options?.nowMs ?? Date.now();
    const ttl = options?.ttlMs ?? HOSTED_SESSION_TTL_MS;
    const cleanId = profileId.trim().toLowerCase();
    if (!cleanId) {
      throw new Error('Profile must contain a unique profileId');
    }
    const sessionId = crypto.randomBytes(16).toString('hex');
    const token = crypto.randomBytes(32).toString('base64url');
    this.records.set(sessionId, {
      profileId: cleanId,
      tokenHash: hashHostedSessionToken(token),
      issuedAt: now,
      expiresAt: now + ttl,
    });
    return {
      sessionId,
      token,
      expiresAt: new Date(now + ttl).toISOString(),
    };
  }

  public authenticate(
    sessionId: string,
    token: string,
    nowMs = Date.now(),
  ): { ok: true; profileId: string } | { ok: false; reason: string } {
    const record = this.records.get(sessionId);
    if (!record) return { ok: false, reason: 'Unknown session' };
    if (nowMs > record.expiresAt) {
      this.records.delete(sessionId);
      return { ok: false, reason: 'Session expired' };
    }
    const hash = hashHostedSessionToken(token);
    if (hash.length !== record.tokenHash.length || !crypto.timingSafeEqual(hash, record.tokenHash)) {
      return { ok: false, reason: 'Session token rejected' };
    }
    return { ok: true, profileId: record.profileId };
  }

  public publicView(sessionId: string, nowMs = Date.now()): PublicHostedSession | null {
    const record = this.records.get(sessionId);
    if (!record || nowMs > record.expiresAt) return null;
    return {
      sessionId,
      profileId: record.profileId,
      deployment: 'hosted',
      issuedAt: new Date(record.issuedAt).toISOString(),
      expiresAt: new Date(record.expiresAt).toISOString(),
    };
  }

  public listPublic(nowMs = Date.now()): PublicHostedSession[] {
    const views: PublicHostedSession[] = [];
    for (const sessionId of this.records.keys()) {
      const view = this.publicView(sessionId, nowMs);
      if (view) views.push(view);
    }
    return views;
  }

  public revokeProfile(profileId: string): void {
    const cleanId = profileId.trim().toLowerCase();
    for (const [sessionId, record] of this.records.entries()) {
      if (record.profileId === cleanId) this.records.delete(sessionId);
    }
  }
}

export function parseHostedAuthorization(header: string | undefined): { sessionId: string; token: string } | null {
  if (!header) return null;
  const match = header.match(/^Bearer\s+([0-9a-f]{32})\.(.+)$/i);
  if (!match) return null;
  return { sessionId: match[1].toLowerCase(), token: match[2] };
}
