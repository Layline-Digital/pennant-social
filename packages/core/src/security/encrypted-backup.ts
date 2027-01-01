/**
 * Pennant Hoist - Encrypted Backup (AES-256-GCM + scrypt KDF) and Redacted Export
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import crypto from 'node:crypto';

export const BACKUP_FORMAT = 'pennant-backup-v1';
export const BACKUP_SCRYPT_N = 16384;
export const BACKUP_SCRYPT_R = 8;
export const BACKUP_SCRYPT_P = 1;
export const BACKUP_KEY_LEN = 32;

export interface EncryptedBackupEnvelope {
  format: typeof BACKUP_FORMAT;
  cipher: 'aes-256-gcm';
  kdf: 'scrypt';
  params: { N: number; r: number; p: number; keyLen: number };
  salt: string;
  iv: string;
  tag: string;
  ciphertext: string;
  createdAt: string;
}

export function encryptBackupAes256Gcm(data: unknown, passphrase: string): EncryptedBackupEnvelope {
  const secret = String(passphrase || '');
  if (secret.length < 8) {
    throw new Error('Backup passphrase must be at least 8 characters.');
  }
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(secret, salt, BACKUP_KEY_LEN, {
    N: BACKUP_SCRYPT_N,
    r: BACKUP_SCRYPT_R,
    p: BACKUP_SCRYPT_P,
  });

  try {
    const plaintext = Buffer.from(JSON.stringify(data), 'utf8');
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();

    return {
      format: BACKUP_FORMAT,
      cipher: 'aes-256-gcm',
      kdf: 'scrypt',
      params: {
        N: BACKUP_SCRYPT_N,
        r: BACKUP_SCRYPT_R,
        p: BACKUP_SCRYPT_P,
        keyLen: BACKUP_KEY_LEN,
      },
      salt: salt.toString('base64'),
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ciphertext: encrypted.toString('base64'),
      createdAt: new Date().toISOString(),
    };
  } finally {
    key.fill(0);
  }
}

export function decryptBackupAes256Gcm<T = unknown>(
  envelope: EncryptedBackupEnvelope,
  passphrase: string,
): T {
  if (!envelope || typeof envelope !== 'object') {
    throw new Error('Encrypted backup payload must be an object.');
  }
  if (envelope.format !== BACKUP_FORMAT || envelope.cipher !== 'aes-256-gcm' || envelope.kdf !== 'scrypt') {
    throw new Error('Unsupported backup envelope format.');
  }
  const secret = String(passphrase || '');
  if (!secret) {
    throw new Error('Passphrase is required to decrypt backup.');
  }
  const salt = Buffer.from(String(envelope.salt || ''), 'base64');
  const iv = Buffer.from(String(envelope.iv || ''), 'base64');
  const tag = Buffer.from(String(envelope.tag || ''), 'base64');
  const ciphertext = Buffer.from(String(envelope.ciphertext || ''), 'base64');
  if (salt.length < 16 || iv.length !== 12 || tag.length !== 16) {
    throw new Error('Malformed encrypted backup parameters.');
  }

  const N = Number(envelope.params?.N || BACKUP_SCRYPT_N);
  const r = Number(envelope.params?.r || BACKUP_SCRYPT_R);
  const p = Number(envelope.params?.p || BACKUP_SCRYPT_P);
  const key = crypto.scryptSync(secret, salt, BACKUP_KEY_LEN, { N, r, p });

  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return JSON.parse(decrypted.toString('utf8')) as T;
  } catch {
    throw new Error('Backup decryption failed. Check passphrase or file integrity.');
  } finally {
    key.fill(0);
  }
}

/**
 * Strips all secret material from a profile record before exporting in redacted mode.
 */
export function redactProfileForExport(profile: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {
    profileId: String(profile.profileId || ''),
    name: String(profile.name || profile.profileId || ''),
    redacted: true,
  };
  if (profile.mastodon && typeof profile.mastodon === 'object') {
    const m = profile.mastodon as Record<string, unknown>;
    out.mastodon = { instance: String(m.instance || ''), token: '[REDACTED]' };
  }
  if (profile.atproto && typeof profile.atproto === 'object') {
    const a = profile.atproto as Record<string, unknown>;
    out.atproto = {
      handle: String(a.handle || ''),
      pdsUrl: String(a.pdsUrl || 'https://bsky.social'),
      password: '[REDACTED]',
    };
  }
  if (profile.nostr && typeof profile.nostr === 'object') {
    const n = profile.nostr as Record<string, unknown>;
    out.nostr = {
      npub: n.npub ? String(n.npub) : undefined,
      pubkey: n.pubkey ? String(n.pubkey) : undefined,
      relays: Array.isArray(n.relays) ? n.relays : [],
      nsec: '[REDACTED]',
    };
  }
  if (profile.matrix && typeof profile.matrix === 'object') {
    const mx = profile.matrix as Record<string, unknown>;
    out.matrix = {
      homeserver: String(mx.homeserver || ''),
      userId: mx.userId ? String(mx.userId) : undefined,
      roomId: mx.roomId ? String(mx.roomId) : undefined,
      token: '[REDACTED]',
    };
  }
  return out;
}

export interface AccountConfigBackup {
  schema: 'pennant-account-config-v1';
  exportedAt: string;
  profiles: Record<string, unknown>[];
  presets?: Array<{ id: string; name: string; targets: string[]; createdAt?: string }>;
  columns?: Array<Record<string, unknown>>;
}

/**
 * Packages full local account-config (profiles, presets, and columns) into
 * an AES-256-GCM + scrypt encrypted envelope for moving between machines.
 */
export function exportAccountConfigEnvelope(
  config: Omit<AccountConfigBackup, 'schema' | 'exportedAt'>,
  passphrase: string,
): EncryptedBackupEnvelope {
  const payload: AccountConfigBackup = {
    schema: 'pennant-account-config-v1',
    exportedAt: new Date().toISOString(),
    profiles: Array.isArray(config.profiles) ? config.profiles : [],
    presets: Array.isArray(config.presets) ? config.presets : [],
    columns: Array.isArray(config.columns) ? config.columns : [],
  };
  return encryptBackupAes256Gcm(payload, passphrase);
}

/**
 * Decrypts and validates an encrypted local account-config envelope.
 */
export function importAccountConfigEnvelope(
  envelope: EncryptedBackupEnvelope,
  passphrase: string,
): AccountConfigBackup {
  const decoded = decryptBackupAes256Gcm<Record<string, unknown>>(envelope, passphrase);
  if (!decoded || typeof decoded !== 'object' || !Array.isArray(decoded.profiles)) {
    throw new Error('Decrypted backup does not contain a valid profiles list.');
  }
  return {
    schema: 'pennant-account-config-v1',
    exportedAt: typeof decoded.exportedAt === 'string' ? decoded.exportedAt : new Date().toISOString(),
    profiles: decoded.profiles as Record<string, unknown>[],
    presets: Array.isArray(decoded.presets) ? decoded.presets as AccountConfigBackup['presets'] : [],
    columns: Array.isArray(decoded.columns) ? decoded.columns as Record<string, unknown>[] : [],
  };
}
