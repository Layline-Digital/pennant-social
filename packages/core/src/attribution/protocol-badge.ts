/**
 * Protocol-native Pennant attribution line.
 *
 * The brand name resolves to the handle or link each network already understands.
 * The author credit is Alan Woodyard. Length checks include the footer and
 * report overflow without trimming the draft.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

import { countGraphemes } from '../text/grapheme.ts';

export const ATTRIBUTION_AUTHOR = 'Alan Woodyard';
export const POSTED_USING_PENNANT = 'Posted using @Pennant';

export const PENNANT_IDENTITY = {
  bluesky: {
    handle: 'pennant.laylinedigital.com',
    mention: '@pennant.laylinedigital.com',
    profileUrl: 'https://bsky.app/profile/pennant.laylinedigital.com',
  },
  mastodon: {
    acct: '@pennant@pennant-social.laylinedigital.com',
    profileUrl: 'https://pennant-social.laylinedigital.com/@pennant',
  },
  nostr: {
    npub: 'npub1trdkj868kv87hhdkdf6wpku7lm7tacafvdmcy6y2zhj7k2vdee5qy4s70m',
    nip27: 'nostr:npub1trdkj868kv87hhdkdf6wpku7lm7tacafvdmcy6y2zhj7k2vdee5qy4s70m',
  },
  matrix: {
    userId: '@pennant:laylinedigital.com',
    link: 'https://matrix.to/#/@pennant:laylinedigital.com',
  },
  x: {
    handle: '@pennant',
  },
} as const;

export type AttributionProtocol = 'bluesky' | 'mastodon' | 'nostr' | 'matrix' | 'x';

export const NETWORK_LIMITS: Record<AttributionProtocol, { limit: number; unit: 'grapheme' | 'char' }> = {
  bluesky: { limit: 300, unit: 'grapheme' },
  mastodon: { limit: 500, unit: 'char' },
  nostr: { limit: 1000, unit: 'char' },
  matrix: { limit: 4000, unit: 'char' },
  x: { limit: 280, unit: 'char' },
};

export interface RichTextFacet {
  index: {
    byteStart: number;
    byteEnd: number;
  };
  features: Array<{
    $type: string;
    uri?: string;
    did?: string;
    tag?: string;
  }>;
}

export interface ProtocolLimitResult {
  protocol: AttributionProtocol;
  text: string;
  footer: string;
  length: number;
  limit: number;
  unit: 'grapheme' | 'char';
  remaining: number;
  isOverLimit: boolean;
  included: boolean;
}

export function nativePennantLabel(protocol: AttributionProtocol): string {
  switch (protocol) {
    case 'bluesky':
      return PENNANT_IDENTITY.bluesky.mention;
    case 'mastodon':
      return PENNANT_IDENTITY.mastodon.acct;
    case 'nostr':
      return PENNANT_IDENTITY.nostr.nip27;
    case 'matrix':
      return PENNANT_IDENTITY.matrix.userId;
    case 'x':
      return PENNANT_IDENTITY.x.handle;
    default: {
      const unreachable: never = protocol;
      return unreachable;
    }
  }
}

export function attributionLine(protocol: AttributionProtocol): string {
  return `via ${nativePennantLabel(protocol)} by ${ATTRIBUTION_AUTHOR}`;
}

export function isPennantAccount(account: unknown): boolean {
  return typeof account === 'string' && account.trim().toLowerCase() === 'pennant';
}

export function appendAttributionFooter(body: string, protocol: AttributionProtocol): string {
  const line = attributionLine(protocol);
  if (!body) return line;
  if (body.endsWith(line)) return body;
  return `${body}\n\n${line}`;
}

const LEGACY_MASTODON_ATTRIBUTION = 'via @pennant@social.pennant.laylinedigital.com by Alan Woodyard';

function stripKnownFooter(body: string, line: string): string {
  if (!body) return body;
  if (body === line) return '';
  const suffix = `\n\n${line}`;
  if (body.endsWith(suffix)) return body.slice(0, body.length - suffix.length);
  return body;
}

export function stripAttributionFooter(body: string, protocol: AttributionProtocol): string {
  let text = stripKnownFooter(body, attributionLine(protocol));
  if (protocol === 'mastodon') {
    text = stripKnownFooter(text, LEGACY_MASTODON_ATTRIBUTION);
  }
  return text;
}

export function measureProtocolText(protocol: AttributionProtocol, text: string): number {
  const spec = NETWORK_LIMITS[protocol];
  return spec.unit === 'grapheme' ? countGraphemes(text) : text.length;
}

export function evaluateProtocolText(
  body: string,
  protocol: AttributionProtocol,
  includeBadge: boolean,
): ProtocolLimitResult {
  const spec = NETWORK_LIMITS[protocol];
  const footer = includeBadge ? attributionLine(protocol) : '';
  const text = includeBadge ? appendAttributionFooter(body, protocol) : body;
  const length = measureProtocolText(protocol, text);
  const remaining = spec.limit - length;
  return {
    protocol,
    text,
    footer,
    length,
    limit: spec.limit,
    unit: spec.unit,
    remaining,
    isOverLimit: remaining < 0,
    included: includeBadge,
  };
}

export function blueskyAttributionFacets(text: string): RichTextFacet[] {
  const mention = PENNANT_IDENTITY.bluesky.mention;
  const start = text.indexOf(mention);
  if (start < 0) return [];
  const enc = new TextEncoder();
  const byteStart = enc.encode(text.slice(0, start)).length;
  const byteEnd = byteStart + enc.encode(mention).length;
  return [{
    index: { byteStart, byteEnd },
    features: [{
      $type: 'app.bsky.richtext.facet#mention',
      did: `did:plc:${PENNANT_IDENTITY.bluesky.handle}`,
    }],
  }];
}

export function matrixToUrl(userId: string): string {
  return `https://matrix.to/#/${userId}`;
}

export function linkMatrixUserIds(escaped: string): string {
  return escaped.replace(
    /(^|[\s>(])(@[A-Za-z0-9._=\-]+:[A-Za-z0-9.\-]+)(?=$|[\s<])/g,
    (_match, lead: string, userId: string) => `${lead}<a href="${matrixToUrl(userId)}">${userId}</a>`,
  );
}

export function matrixAttributionHtml(text: string): string {
  const escaped = text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
  const linked = linkMatrixUserIds(escaped).replace(/\n/g, '<br/>');
  return `<p>${linked}</p>`;
}
