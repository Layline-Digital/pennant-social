/**
 * Optional Push Announcements (Mobile/iOS) Contract for Pennant Social.
 *
 * Opt-in only, zero ad tracking, rate-limited Worker/APNs topic contract,
 * and clean unsubscribe with device token removal when toggled off.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

export const PUSH_ANNOUNCEMENT_CATEGORIES = [
  'releases_new_features',
  'tester_perks_feedback',
] as const;

export type PushAnnouncementCategory = (typeof PUSH_ANNOUNCEMENT_CATEGORIES)[number];

export const PUSH_RATE_LIMIT = {
  maxPerTopicPerDay: 1,
  maxTotalPerWeek: 3,
  minIntervalSeconds: 21600,
} as const;

export const PUSH_APNS_TOPICS: Record<PushAnnouncementCategory, string> = {
  releases_new_features: 'com.laylinedigital.pennant.announcements.releases',
  tester_perks_feedback: 'com.laylinedigital.pennant.announcements.tester-perks',
};

export interface PushAnnouncementPreferences {
  releases_new_features: boolean;
  tester_perks_feedback: boolean;
  adTracking: false;
  deviceToken: string | null;
  topics: string[];
  updatedAt: string;
}

export interface PushWorkerContractPayload {
  action: 'subscribe' | 'unsubscribe';
  product: 'pennant-social';
  adTracking: false;
  deviceToken: string | null;
  categories: {
    releases_new_features: boolean;
    tester_perks_feedback: boolean;
  };
  topics: string[];
  rateLimit: typeof PUSH_RATE_LIMIT;
}

/**
 * Normalizes and validates a push device token. Returns null when absent or invalid.
 */
export function sanitizePushDeviceToken(rawToken?: string | null): string | null {
  if (typeof rawToken !== 'string') return null;
  const trimmed = rawToken.trim();
  if (!trimmed) return null;
  // APNs hex token (64+ hex chars) or opaque test token (alphanumeric, -, _, :)
  if (!/^[a-zA-Z0-9:_-]{16,256}$/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

/**
 * Creates default opt-in-off push preferences with zero ad tracking.
 */
export function createDefaultPushPreferences(nowIso = new Date().toISOString()): PushAnnouncementPreferences {
  return {
    releases_new_features: false,
    tester_perks_feedback: false,
    adTracking: false,
    deviceToken: null,
    topics: [],
    updatedAt: nowIso,
  };
}

/**
 * Updates push preferences and enforces clean token/topic removal when both
 * categories are toggled off or when unsubscribing.
 */
export function updatePushAnnouncementPreferences(
  current: PushAnnouncementPreferences,
  patch: {
    releases_new_features?: boolean;
    tester_perks_feedback?: boolean;
    deviceToken?: string | null;
  },
  nowIso = new Date().toISOString(),
): {
  preferences: PushAnnouncementPreferences;
  workerPayload: PushWorkerContractPayload;
} {
  const releases = typeof patch.releases_new_features === 'boolean'
    ? patch.releases_new_features
    : current.releases_new_features;
  const tester = typeof patch.tester_perks_feedback === 'boolean'
    ? patch.tester_perks_feedback
    : current.tester_perks_feedback;

  const anyEnabled = releases || tester;
  const nextToken = anyEnabled
    ? sanitizePushDeviceToken(patch.deviceToken !== undefined ? patch.deviceToken : current.deviceToken)
    : null;

  const topics: string[] = [];
  if (releases) topics.push(PUSH_APNS_TOPICS.releases_new_features);
  if (tester) topics.push(PUSH_APNS_TOPICS.tester_perks_feedback);

  const preferences: PushAnnouncementPreferences = {
    releases_new_features: releases,
    tester_perks_feedback: tester,
    adTracking: false,
    deviceToken: nextToken,
    topics,
    updatedAt: nowIso,
  };

  const workerPayload: PushWorkerContractPayload = {
    action: anyEnabled ? 'subscribe' : 'unsubscribe',
    product: 'pennant-social',
    adTracking: false,
    deviceToken: nextToken,
    categories: {
      releases_new_features: releases,
      tester_perks_feedback: tester,
    },
    topics,
    rateLimit: PUSH_RATE_LIMIT,
  };

  return { preferences, workerPayload };
}

/**
 * Cleanly unsubscribes from all push announcement categories and removes any stored device token.
 */
export function unsubscribePushAnnouncements(
  current: PushAnnouncementPreferences,
  nowIso = new Date().toISOString(),
): {
  preferences: PushAnnouncementPreferences;
  workerPayload: PushWorkerContractPayload;
  removedToken: boolean;
} {
  const hadToken = Boolean(current.deviceToken);
  const { preferences, workerPayload } = updatePushAnnouncementPreferences(
    current,
    {
      releases_new_features: false,
      tester_perks_feedback: false,
      deviceToken: null,
    },
    nowIso,
  );
  return {
    preferences,
    workerPayload,
    removedToken: hadToken,
  };
}
