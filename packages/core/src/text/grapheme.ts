/**
 * Shared grapheme counter for composer limits and protocol checks.
 *
 * Extended grapheme clusters use the same counts as the desktop counter
 * for the vectors in packages/core/fixtures/canonical-vectors.json.
 * Bluesky length is graphemes. Mastodon, Nostr, and Matrix length is
 * UTF-16 code units, matching JavaScript string length.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

export function countGraphemes(text: string): number {
  if (!text) return 0;
  if (typeof Intl !== 'undefined' && 'Segmenter' in Intl) {
    const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });
    let count = 0;
    for (const _segment of segmenter.segment(text)) count += 1;
    return count;
  }
  return Array.from(text).length;
}

export function countGraphemeBatch(texts: readonly string[]): number[] {
  return texts.map((text) => countGraphemes(text));
}

export function payloadLength(text: string, unit: 'grapheme' | 'char'): number {
  if (unit === 'grapheme') return countGraphemes(text);
  return text.length;
}

export const LOCAL_POST_LIMITS = {
  bluesky: { limit: 300, unit: 'grapheme' as const },
  mastodon: { limit: 500, unit: 'char' as const },
  nostr: { limit: 1000, unit: 'char' as const },
  matrix: { limit: 4000, unit: 'char' as const },
};

const POST_ALIASES: Record<string, keyof typeof LOCAL_POST_LIMITS> = {
  bluesky: 'bluesky',
  bsky: 'bluesky',
  atproto: 'bluesky',
  mastodon: 'mastodon',
  activitypub: 'mastodon',
  nostr: 'nostr',
  matrix: 'matrix',
};

export type LocalPostMeasure = {
  protocol: keyof typeof LOCAL_POST_LIMITS | null;
  length: number;
  limit: number | null;
  unit: 'grapheme' | 'char' | null;
  overLimit: boolean;
  empty: boolean;
};

export function measureLocalPost(protocol: string, text: string): LocalPostMeasure {
  const canonical = POST_ALIASES[protocol.trim().toLowerCase()] ?? null;
  const empty = text.trim().length === 0;
  if (!canonical) {
    return {
      protocol: null,
      length: payloadLength(text, 'char'),
      limit: null,
      unit: null,
      overLimit: false,
      empty,
    };
  }
  const spec = LOCAL_POST_LIMITS[canonical];
  const length = payloadLength(text, spec.unit);
  return {
    protocol: canonical,
    length,
    limit: spec.limit,
    unit: spec.unit,
    overLimit: length > spec.limit,
    empty,
  };
}
