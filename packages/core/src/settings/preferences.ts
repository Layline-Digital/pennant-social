/**
 * Workstation preferences for the Pennant deck.
 *
 * appendAttributionBadge defaults on for free tiers and for a single account.
 * A saved value wins over that default until the operator changes it in Settings.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

export const PREFERENCES_STORAGE_KEY = 'pennant_preferences';
export const LICENSE_TIER_KEY = 'pennant_license_tier';
export const ACCOUNTS_KEY = 'pennant_accounts';

const FREE_TIERS = new Set([
  '',
  'free',
  'community',
  'community_open_core',
  'open',
  'open_core',
  'none',
]);

export interface PennantPreferences {
  appendAttributionBadge: boolean;
}

export interface PreferenceContext {
  tier?: string;
  accountCount?: number;
}

export interface PreferenceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function defaultAppendAttributionBadge(context: PreferenceContext = {}): boolean {
  const tier = String(context.tier ?? 'free').trim().toLowerCase();
  const accountCount = context.accountCount ?? 1;
  if (FREE_TIERS.has(tier)) return true;
  return accountCount <= 1;
}

export function preferenceContextFromStorage(storage: PreferenceStorage): PreferenceContext {
  const tier = storage.getItem(LICENSE_TIER_KEY) || 'free';
  let accountCount = 1;
  const rawAccounts = storage.getItem(ACCOUNTS_KEY);
  if (rawAccounts) {
    try {
      const parsed = JSON.parse(rawAccounts) as unknown;
      if (Array.isArray(parsed)) accountCount = parsed.length;
    } catch {
      accountCount = 1;
    }
  }
  return { tier, accountCount };
}

export function createMemoryStorage(seed?: Record<string, string>): PreferenceStorage & {
  snapshot(): Record<string, string>;
} {
  const data: Record<string, string> = { ...seed };
  return {
    getItem(key: string): string | null {
      return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : null;
    },
    setItem(key: string, value: string): void {
      data[key] = value;
    },
    snapshot(): Record<string, string> {
      return { ...data };
    },
  };
}

export class PreferencesStore {
  private readonly storage: PreferenceStorage;
  private readonly context: PreferenceContext;

  constructor(storage: PreferenceStorage, context: PreferenceContext = { tier: 'free', accountCount: 1 }) {
    this.storage = storage;
    this.context = context;
  }

  public load(): PennantPreferences {
    const fallback = defaultAppendAttributionBadge(this.context);
    const raw = this.storage.getItem(PREFERENCES_STORAGE_KEY);
    if (!raw) return { appendAttributionBadge: fallback };
    try {
      const parsed = JSON.parse(raw) as { appendAttributionBadge?: unknown };
      if (typeof parsed.appendAttributionBadge === 'boolean') {
        return { appendAttributionBadge: parsed.appendAttributionBadge };
      }
    } catch {
      return { appendAttributionBadge: fallback };
    }
    return { appendAttributionBadge: fallback };
  }

  public save(next: Partial<PennantPreferences>): PennantPreferences {
    const merged: PennantPreferences = { ...this.load(), ...next };
    const raw = this.storage.getItem(PREFERENCES_STORAGE_KEY);
    let existing: Record<string, unknown> = {};
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          existing = parsed as Record<string, unknown>;
        }
      } catch {
        existing = {};
      }
    }
    this.storage.setItem(PREFERENCES_STORAGE_KEY, JSON.stringify({
      ...existing,
      appendAttributionBadge: merged.appendAttributionBadge,
    }));
    return merged;
  }

  public setAppendAttributionBadge(enabled: boolean): PennantPreferences {
    return this.save({ appendAttributionBadge: enabled });
  }
}
