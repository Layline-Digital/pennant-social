/**
 * Pennant Hoist - Multi-Identity Deck & Adaptive Media Engine
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 *
 * Dynamic Composer State Machine
 * Manages multi-target state, grapheme counting, auto-facets, thread-splitting,
 * protocol constraint validation, and per-target overrides.
 */

import type { PreStagedMedia } from '../../../../../packages/core/src/adapters/media-airlock.ts';
import {
  appendAttributionFooter,
  ATTRIBUTION_AUTHOR,
  blueskyAttributionFacets,
  linkMatrixUserIds,
  nativePennantLabel,
  NETWORK_LIMITS,
  POSTED_USING_PENNANT,
  type AttributionProtocol,
} from '../../../../../packages/core/src/attribution/protocol-badge.ts';
import {
  PRODUCT_TIERS,
  routeUpgradeCheckout,
} from '../../../../../packages/core/src/licensing/entitlements.ts';
import {
  checkMixedBrands,
  resolveActiveWorkspace,
  type BrandWorkspace,
  type MixedBrandCheck,
} from '../../../../../packages/core/src/onboarding/brand-workspaces.ts';
import { countGraphemes } from '../../../../../packages/core/src/text/grapheme.ts';
import { scanForSecretLeaks, type SecretLeakMatch } from '../../../../../packages/core/src/security/ssrf-guard.ts';

export { countGraphemes };

const HOSTED_RELAY_TIER_ALIASES: Record<string, string> = {
  studio: 'pennant-studio',
  'pennant-studio': 'pennant-studio',
  agency: 'pennant-agency',
  'pennant-agency': 'pennant-agency',
  'full-mast': 'pennant-full-mast',
  'full mast': 'pennant-full-mast',
  'pennant-full-mast': 'pennant-full-mast',
  fleet: 'pennant-fleet',
  'pennant-fleet': 'pennant-fleet',
};

export function canonicalHostedRelayTier(tier: string | undefined | null): string | null {
  const raw = String(tier || '').trim().toLowerCase();
  return HOSTED_RELAY_TIER_ALIASES[raw] || null;
}

export function hostedRelayTierAllowed(tier: string | undefined | null): boolean {
  return canonicalHostedRelayTier(tier) !== null;
}

export type TargetProtocol = 'bluesky' | 'mastodon' | 'nostr' | 'matrix' | 'x';

export interface TargetProfile {
  profileId: string;
  protocol: TargetProtocol;
  customTextOverride?: string;
  contentWarning?: string;
}

export interface TextFacet {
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

export interface ThreadPost {
  index: number;
  total: number;
  text: string;
  facets?: TextFacet[];
  media?: PreStagedMedia[];
  contentWarning?: string;
  renderedHtml?: string;
}

export interface TargetValidation {
  profileId: string;
  protocol: TargetProtocol;
  length: number;
  limit: number;
  remaining: number;
  isValid: boolean;
  isOverLimit: boolean;
  needsSplit: boolean;
  threadCount: number;
  effectiveText: string;
  renderedHtml?: string;
  facets?: TextFacet[];
}

export interface AttributionHandle {
  protocol: 'bluesky' | 'mastodon' | 'nostr' | 'matrix';
  name: string;
  label: string;
}

export interface CheckoutRoutePreview {
  channel: 'safari' | 'web' | 'store';
  commissionRate: number | null;
  webLinked: boolean;
  url: string | null;
}

export interface CheckoutOffer {
  tier: 'pennant-studio' | 'pennant-agency';
  label: string;
  priceLabel: string;
  seats: number;
  linkText: string;
  href: string;
  iosUs: CheckoutRoutePreview;
  iosUsa: CheckoutRoutePreview;
}

export interface LinkCardPreview {
  url: string;
  domain: string;
  title: string;
}

export interface NetworkPreview {
  profileId: string;
  protocol: TargetProtocol;
  label: string;
  limit: number;
  length: number;
  remaining: number;
  isOverLimit: boolean;
  text: string;
  linkCard?: LinkCardPreview;
  contentWarning?: string;
  renderedHtml?: string;
  threadParts?: ThreadPost[];
}

export interface LocalDraft {
  id: string;
  title: string;
  text: string;
  targets: TargetProfile[];
  contentWarning?: string;
  scheduledFor?: string;
  savedAt: string;
}

export interface DestinationPreset {
  id: string;
  name: string;
  targets: TargetProfile[];
  createdAt: string;
}

export interface MediaResizePlan {
  protocol: TargetProtocol;
  needsResize: boolean;
  targetWidth: number;
  targetHeight: number;
  maxBytes: number;
  quality: number;
}

export interface DestinationSignalResult {
  protocol: string;
  profileId: string;
  state: 'pending' | 'sending' | 'succeeded' | 'failed';
  liveUrl?: string;
  reason?: string;
}

export interface ComposerSnapshot {
  baseText: string;
  media: PreStagedMedia[];
  targets: TargetProfile[];
  splitThread: boolean;
  dryRun: boolean;
  stripExif: boolean;
  contentWarning: string;
  scheduledFor?: string;
  syncToEdge: boolean;
  hostedRelayWhenOffline: boolean;
  hostedRelayAllowed: boolean;
  hostedRelayTier: string | null;
  validations: TargetValidation[];
  previews: NetworkPreview[];
  secretWarnings: SecretLeakMatch[];
  isSubmittable: boolean;
  appendAttributionBadge: boolean;
  attributionDismissed: boolean;
  attributionIncluded: boolean;
  attributionLabel: string;
  attributionAuthor: string;
  attributionHandles: AttributionHandle[];
  checkoutOffers: CheckoutOffer[];
  activeWorkspaceId: string;
  activeWorkspaceName: string;
  mixedBrandCheck: MixedBrandCheck;
  missingAltTextCount: number;
  hasMissingAltText: boolean;
  preSendSummary: string;
}

const ATTRIBUTION_HANDLE_ORDER = ['bluesky', 'mastodon', 'nostr', 'matrix'] as const;

const ATTRIBUTION_HANDLE_NAMES: Record<(typeof ATTRIBUTION_HANDLE_ORDER)[number], string> = {
  bluesky: 'Bluesky',
  mastodon: 'Mastodon',
  nostr: 'Nostr',
  matrix: 'Matrix',
};

export const COMPOSER_ATTRIBUTION_HANDLES: AttributionHandle[] = ATTRIBUTION_HANDLE_ORDER.map((protocol) => ({
  protocol,
  name: ATTRIBUTION_HANDLE_NAMES[protocol],
  label: nativePennantLabel(protocol),
}));

const LIVE_SEAT_CHECKOUT = {
  'pennant-studio': 'https://pennant.laylinedigital.com/mcp/#pricing',
  'pennant-agency': 'https://pennant.laylinedigital.com/mcp/#pricing',
} as const;

function checkoutPreview(tier: 'pennant-studio' | 'pennant-agency', storefront: 'US' | 'USA'): CheckoutRoutePreview {
  const route = routeUpgradeCheckout({ platform: 'ios', storefront, tier });
  return {
    channel: route.channel,
    commissionRate: route.commissionRate,
    webLinked: route.webLinked,
    url: LIVE_SEAT_CHECKOUT[tier],
  };
}

function checkoutLinkText(label: string, priceLabel: string, seats: number): string {
  if (seats > 1) return `${label} (${priceLabel}, ${seats} seats)`;
  return `${label} (${priceLabel})`;
}

export const COMPOSER_CHECKOUT_OFFERS: CheckoutOffer[] = (['pennant-studio', 'pennant-agency'] as const).map((tier) => {
  const catalog = PRODUCT_TIERS[tier];
  const label = tier === 'pennant-studio' ? 'Studio' : 'Agency';
  const priceLabel = `$${catalog.priceUsdPerMonth}/mo or $${catalog.priceUsdPerYear}/yr`;
  return {
    tier,
    label,
    priceLabel,
    seats: catalog.maxSeats,
    linkText: checkoutLinkText(label, priceLabel, catalog.maxSeats),
    href: LIVE_SEAT_CHECKOUT[tier],
    iosUs: checkoutPreview(tier, 'US'),
    iosUsa: checkoutPreview(tier, 'USA'),
  };
});

/**
 * Calculates UTF-8 byte length and UTF-8 byte offsets for ATProto facets
 */
function getUtf8ByteOffsets(fullText: string, charStart: number, charEnd: number): { byteStart: number; byteEnd: number } {
  const enc = new TextEncoder();
  const leadingText = fullText.slice(0, charStart);
  const targetText = fullText.slice(charStart, charEnd);
  const byteStart = enc.encode(leadingText).length;
  const byteEnd = byteStart + enc.encode(targetText).length;
  return { byteStart, byteEnd };
}

/**
 * Detects URL and mention facets for ATProto records
 */
export function detectFacets(text: string): TextFacet[] {
  const facets: TextFacet[] = [];
  if (!text) return facets;

  // 1. Detect URLs
  const urlRegex = /https?:\/\/[^\s]+/g;
  let match: RegExpExecArray | null;
  while ((match = urlRegex.exec(text)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    const { byteStart, byteEnd } = getUtf8ByteOffsets(text, start, end);
    facets.push({
      index: { byteStart, byteEnd },
      features: [{
        $type: 'app.bsky.richtext.facet#link',
        uri: match[0],
      }],
    });
  }

  // 2. Detect Mentions (@handle.domain)
  const mentionRegex = /(^|\s)@([a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/g;
  while ((match = mentionRegex.exec(text)) !== null) {
    const leadingSpace = match[1].length;
    const handle = match[2];
    const start = match.index + leadingSpace;
    const end = start + handle.length + 1; // including '@'
    const { byteStart, byteEnd } = getUtf8ByteOffsets(text, start, end);
    facets.push({
      index: { byteStart, byteEnd },
      features: [{
        $type: 'app.bsky.richtext.facet#mention',
        did: `did:plc:${handle}`, // Staged DID placeholder
      }],
    });
  }

  return facets;
}

/**
 * Maps Nostr NIP-27 mentions (@npub1... -> nostr:npub1...)
 */
export function mapNostrMentions(text: string): string {
  if (!text) return '';
  return text.replace(/(^|\s)@(npub1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58})/g, '$1nostr:$2');
}

/**
 * Renders Markdown-lite plaintext into Matrix-compliant HTML
 */
export function renderMatrixHtml(text: string): string {
  if (!text) return '';
  let escaped = text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

  // Bold **text**
  escaped = escaped.replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>');
  // Italic *text*
  escaped = escaped.replace(/\*(.*?)\*/g, '<em>$1</em>');
  escaped = linkMatrixUserIds(escaped);

  // Linebreaks to <br/>
  escaped = escaped.replace(/\n/g, '<br/>');

  return `<p>${escaped}</p>`;
}

/**
 * Intelligent thread split calculator
 * Breaks long text across word boundaries while appending numbered thread markers (e.g. "1/3 ")
 */
export function calculateThreadSplit(
  text: string,
  limit: number,
  media: PreStagedMedia[] = [],
  contentWarning?: string
): ThreadPost[] {
  const graphemeLen = countGraphemes(text);
  if (graphemeLen <= limit) {
    return [{
      index: 1,
      total: 1,
      text,
      facets: detectFacets(text),
      media,
      contentWarning,
    }];
  }

  const reservedGraphemes = 7;
  const chunkLimit = limit - reservedGraphemes;
  const rawChunks: string[] = [];

  const words = text.split(/(\s+)/);
  let currentChunk = '';

  for (let part of words) {
    // If a single word itself exceeds chunkLimit, split it
    while (countGraphemes(part) > chunkLimit) {
      if (currentChunk.trim().length > 0) {
        rawChunks.push(currentChunk.trim());
        currentChunk = '';
      }
      const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });
      const graphemes = Array.from(segmenter.segment(part)).map((s) => s.segment);
      const head = graphemes.slice(0, chunkLimit).join('');
      part = graphemes.slice(chunkLimit).join('');
      rawChunks.push(head);
    }

    if (countGraphemes(currentChunk + part) <= chunkLimit) {
      currentChunk += part;
    } else {
      if (currentChunk.trim().length > 0) {
        rawChunks.push(currentChunk.trim());
      }
      currentChunk = part;
    }
  }

  if (currentChunk.trim().length > 0) {
    rawChunks.push(currentChunk.trim());
  }

  const total = rawChunks.length;
  return rawChunks.map((chunk, idx) => {
    const threadPrefix = `${idx + 1}/${total} `;
    const postText = `${threadPrefix}${chunk}`;
    return {
      index: idx + 1,
      total,
      text: postText,
      facets: detectFacets(postText),
      // Assign media to the first post of the thread
      media: idx === 0 ? media : [],
      contentWarning: idx === 0 ? contentWarning : undefined,
    };
  });
}

/**
 * Composer State Machine
 */
export function extractFirstLinkCard(text: string): LinkCardPreview | undefined {
  const match = String(text || '').match(/https?:\/\/[^\s<>"']+/i);
  if (!match) return undefined;
  try {
    const parsed = new URL(match[0]);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return {
      url: parsed.href,
      domain: parsed.hostname,
      title: parsed.pathname && parsed.pathname !== '/' ? `${parsed.hostname}${parsed.pathname}` : parsed.hostname,
    };
  } catch {
    return undefined;
  }
}

const MEDIA_PROTOCOL_LIMITS: Record<TargetProtocol, { maxDim: number; maxBytes: number }> = {
  bluesky: { maxDim: 2000, maxBytes: 976 * 1024 },
  mastodon: { maxDim: 2048, maxBytes: 8 * 1024 * 1024 },
  nostr: { maxDim: 2048, maxBytes: 10 * 1024 * 1024 },
  matrix: { maxDim: 2048, maxBytes: 10 * 1024 * 1024 },
  x: { maxDim: 2048, maxBytes: 5 * 1024 * 1024 },
};

export function computeMediaResizeTarget(
  width: number,
  height: number,
  byteSize: number,
  protocol: TargetProtocol,
): MediaResizePlan {
  const limits = MEDIA_PROTOCOL_LIMITS[protocol] || MEDIA_PROTOCOL_LIMITS.mastodon;
  const safeW = Math.max(1, Math.round(Number(width) || 1));
  const safeH = Math.max(1, Math.round(Number(height) || 1));
  const maxSide = Math.max(safeW, safeH);
  const scale = maxSide > limits.maxDim ? limits.maxDim / maxSide : 1;
  const targetWidth = Math.max(1, Math.round(safeW * scale));
  const targetHeight = Math.max(1, Math.round(safeH * scale));
  const needsResize = scale < 1 || Number(byteSize) > limits.maxBytes;
  return {
    protocol,
    needsResize,
    targetWidth,
    targetHeight,
    maxBytes: limits.maxBytes,
    quality: byteSize > limits.maxBytes ? 0.82 : 0.9,
  };
}

export function formatSignalSummary(
  results: readonly DestinationSignalResult[],
  timestamp: string = new Date().toISOString(),
): string {
  const succeeded = results.filter((r) => r.state === 'succeeded');
  const lines = [`Signal Summary (${timestamp})`];
  if (succeeded.length === 0) {
    lines.push('No live mirror URLs recorded yet.');
    return lines.join('\n');
  }
  for (const item of succeeded) {
    const label = item.protocol.toUpperCase();
    lines.push(`- ${label} (${item.profileId}): ${item.liveUrl || 'Delivered'}`);
  }
  return lines.join('\n');
}

export class ComposerStateMachine {
  private baseText = '';
  private media: PreStagedMedia[] = [];
  private targets: TargetProfile[] = [];
  private splitThread = false;
  private dryRun = false;
  private stripExif = true;
  private contentWarning = '';
  private scheduledFor?: string;
  private syncToEdge = true;
  private hostedRelayWhenOffline = false;
  private licenseTier = 'free';
  private licenseActive = true;
  private appendAttributionBadge = true;
  private attributionDismissed = false;
  private workspaces: BrandWorkspace[] = [];
  private activeWorkspaceId = 'default';
  private listeners: Array<(snapshot: ComposerSnapshot) => void> = [];

  constructor(initial?: {
    baseText?: string;
    media?: PreStagedMedia[];
    targets?: TargetProfile[];
    appendAttributionBadge?: boolean;
    licenseTier?: string;
    licenseActive?: boolean;
  }) {
    if (initial?.baseText) this.baseText = initial.baseText;
    if (initial?.media) this.media = [...initial.media];
    if (initial?.targets) this.targets = [...initial.targets];
    if (initial?.appendAttributionBadge === false) this.appendAttributionBadge = false;
    if (initial?.licenseTier) this.licenseTier = initial.licenseTier;
    if (initial?.licenseActive === false) this.licenseActive = false;
  }

  public subscribe(listener: (snapshot: ComposerSnapshot) => void): () => void {
    this.listeners.push(listener);
    listener(this.getSnapshot());
    return () => {
      this.listeners = this.listeners.filter((l) => l !== listener);
    };
  }

  private notify(): void {
    const snap = this.getSnapshot();
    for (const listener of this.listeners) {
      listener(snap);
    }
  }

  public setBaseText(text: string): void {
    this.baseText = text;
    this.notify();
  }

  public getBaseText(): string {
    return this.baseText;
  }

  public setContentWarning(cw: string): void {
    this.contentWarning = cw;
    this.notify();
  }

  public getContentWarning(): string {
    return this.contentWarning;
  }

  public setScheduledFor(dateTimeIso?: string): void {
    this.scheduledFor = dateTimeIso;
    this.notify();
  }

  public getScheduledFor(): string | undefined {
    return this.scheduledFor;
  }

  public toggleSplitThread(enabled?: boolean): void {
    this.splitThread = enabled !== undefined ? enabled : !this.splitThread;
    this.notify();
  }

  public isSplitThread(): boolean {
    return this.splitThread;
  }

  public addTarget(target: TargetProfile): void {
    const exists = this.targets.find(
      (t) => t.profileId === target.profileId && t.protocol === target.protocol
    );
    if (!exists) {
      this.targets.push({ ...target });
      this.notify();
    }
  }

  public removeTarget(profileId: string, protocol: TargetProtocol): void {
    this.targets = this.targets.filter(
      (t) => !(t.profileId === profileId && t.protocol === protocol)
    );
    this.notify();
  }

  public setTargets(targets: TargetProfile[]): void {
    this.targets = [...targets];
    this.notify();
  }

  public getTargets(): TargetProfile[] {
    return [...this.targets];
  }

  public setCustomOverride(profileId: string, protocol: TargetProtocol, text: string): void {
    const target = this.targets.find(
      (t) => t.profileId === profileId && t.protocol === protocol
    );
    if (target) {
      target.customTextOverride = text;
      this.notify();
    }
  }

  public clearCustomOverride(profileId: string, protocol: TargetProtocol): void {
    const target = this.targets.find(
      (t) => t.profileId === profileId && t.protocol === protocol
    );
    if (target) {
      delete target.customTextOverride;
      this.notify();
    }
  }

  public addMedia(asset: PreStagedMedia): void {
    if (!this.media.some((m) => m.hash === asset.hash)) {
      this.media.push(asset);
      this.notify();
    }
  }

  public removeMedia(idOrHash: string): void {
    this.media = this.media.filter((m) => m.id !== idOrHash && m.hash !== idOrHash);
    this.notify();
  }

  public getMedia(): PreStagedMedia[] {
    return [...this.media];
  }

  public clearMedia(): void {
    this.media = [];
    this.notify();
  }

  public setSyncToEdge(enabled: boolean): void {
    this.syncToEdge = enabled;
    this.notify();
  }

  public getSyncToEdge(): boolean {
    return this.syncToEdge;
  }

  public setLicenseState(tier: string, active = true): void {
    this.licenseTier = String(tier || 'free').trim().toLowerCase() || 'free';
    this.licenseActive = active !== false;
    if (!this.isHostedRelayAllowed()) this.hostedRelayWhenOffline = false;
    this.notify();
  }

  public isHostedRelayAllowed(): boolean {
    return this.licenseActive && hostedRelayTierAllowed(this.licenseTier);
  }

  public setHostedRelayWhenOffline(enabled: boolean): void {
    this.hostedRelayWhenOffline = Boolean(enabled) && this.isHostedRelayAllowed();
    this.notify();
  }

  public getHostedRelayWhenOffline(): boolean {
    return this.hostedRelayWhenOffline && this.isHostedRelayAllowed();
  }

  public isAppendAttributionBadgeEnabled(): boolean {
    return this.appendAttributionBadge;
  }

  public isAttributionIncluded(): boolean {
    return this.appendAttributionBadge && !this.attributionDismissed;
  }

  /**
   * Drops the footer on this draft only. The saved Settings value stays as it is.
   */
  public dismissAttribution(): void {
    if (this.attributionDismissed) return;
    this.attributionDismissed = true;
    this.notify();
  }

  private resolveOutboundText(target: TargetProfile): string {
    const raw = target.customTextOverride !== undefined
      ? target.customTextOverride
      : this.baseText;
    const protocol = target.protocol as AttributionProtocol;
    const withBadge = this.isAttributionIncluded()
      ? appendAttributionFooter(raw, protocol)
      : raw;
    return target.protocol === 'nostr' ? mapNostrMentions(withBadge) : withBadge;
  }

  /**
   * Calculates per-target constraints, character counts, and validity
   */
  public getValidationForTarget(target: TargetProfile): TargetValidation {
    const effectiveText = this.resolveOutboundText(target);
    const spec = NETWORK_LIMITS[target.protocol];

    let limit = spec.limit;
    let length = spec.unit === 'grapheme' ? countGraphemes(effectiveText) : effectiveText.length;
    let renderedHtml: string | undefined;
    let facets: TextFacet[] | undefined;

    if (target.protocol === 'bluesky') {
      const detected = detectFacets(effectiveText);
      const attribution = blueskyAttributionFacets(effectiveText) as TextFacet[];
      facets = detected.length > 0 ? detected : attribution;
    }

    if (target.protocol === 'matrix') {
      renderedHtml = renderMatrixHtml(effectiveText);
    }

    const remaining = limit - length;
    const isOverLimit = remaining < 0;
    const hasContent = length > 0 || this.media.length > 0;
    const needsSplit = isOverLimit && !this.splitThread;

    let threadCount = 1;
    if (isOverLimit && this.splitThread) {
      const thread = calculateThreadSplit(effectiveText, limit, this.media, this.contentWarning);
      threadCount = thread.length;
    }

    const isValid = hasContent && (!isOverLimit || this.splitThread);

    return {
      profileId: target.profileId,
      protocol: target.protocol,
      length,
      limit,
      remaining,
      isValid,
      isOverLimit,
      needsSplit,
      threadCount,
      effectiveText,
      renderedHtml,
      facets,
    };
  }

  /**
   * Generates the multi-protocol broadcast payload ready for queueing or dispatch
   */
  public getBroadcastPayloads(): Array<{
    profileId: string;
    protocol: TargetProtocol;
    posts: ThreadPost[];
    media: PreStagedMedia[];
    scheduledFor?: string;
    sync_to_edge: boolean;
    hosted_relay: boolean;
    tier: string | null;
  }> {
    const payloads = [];

    for (const target of this.targets) {
      const validation = this.getValidationForTarget(target);
      const effectiveText = validation.effectiveText;

      const posts = this.splitThread && validation.isOverLimit
        ? calculateThreadSplit(effectiveText, validation.limit, this.media, this.contentWarning)
        : [{
            index: 1,
            total: 1,
            text: effectiveText,
            facets: validation.facets,
            media: this.media,
            contentWarning: target.contentWarning || this.contentWarning || undefined,
            renderedHtml: validation.renderedHtml,
          }];

      if (target.protocol === 'matrix') {
        for (const post of posts) {
          post.renderedHtml = renderMatrixHtml(post.text);
        }
      }

      payloads.push({
        profileId: target.profileId,
        protocol: target.protocol,
        posts,
        media: this.media,
        scheduledFor: this.scheduledFor,
        sync_to_edge: this.syncToEdge && Boolean(this.scheduledFor),
        hosted_relay: this.getHostedRelayWhenOffline() && Boolean(this.scheduledFor),
        tier: canonicalHostedRelayTier(this.licenseTier),
      });
    }

    return payloads;
  }

  public setWorkspaces(workspaces: BrandWorkspace[], activeId?: string): void {
    this.workspaces = Array.isArray(workspaces) ? [...workspaces] : [];
    const active = resolveActiveWorkspace({ workspaces: this.workspaces, activeWorkspaceId: activeId || this.activeWorkspaceId });
    if (active) this.activeWorkspaceId = active.id;
    this.notify();
  }

  public getWorkspaces(): BrandWorkspace[] {
    return [...this.workspaces];
  }

  public setActiveWorkspace(workspaceId: string, preselectTargets = false): void {
    const active = resolveActiveWorkspace({ workspaces: this.workspaces, activeWorkspaceId: workspaceId });
    if (!active) return;
    this.activeWorkspaceId = active.id;
    if (preselectTargets && this.targets.length > 0) {
      const allowed = new Set(active.accountIds.map((id) => id.toLowerCase()));
      this.targets = this.targets.filter((t) => allowed.has(t.profileId.toLowerCase()));
    }
    this.notify();
  }

  public getActiveWorkspace(): BrandWorkspace | null {
    return resolveActiveWorkspace({ workspaces: this.workspaces, activeWorkspaceId: this.activeWorkspaceId });
  }

  public getMixedBrandCheck(): MixedBrandCheck {
    return checkMixedBrands(
      this.targets.map((t) => t.profileId),
      this.workspaces,
    );
  }

  public getMissingAltTextCount(): number {
    return this.media.filter((item) => {
      const alt = (item as unknown as { altText?: string }).altText;
      return !alt || !String(alt).trim();
    }).length;
  }

  public formatCopyFallbackText(protocol?: TargetProtocol): string {
    const target = protocol
      ? this.targets.find((t) => t.protocol === protocol)
      : this.targets[0];
    if (target) {
      return this.resolveOutboundText(target);
    }
    return this.baseText;
  }

  public getPreSendSummary(): string {
    const active = this.getActiveWorkspace();
    const brandLabel = active ? active.name : 'Default';
    const targetCount = this.targets.length;
    const protocolList = [...new Set(this.targets.map((t) => t.protocol))].join(', ');
    const mixed = this.getMixedBrandCheck();
    const validations = this.targets.map((t) => this.getValidationForTarget(t));
    const countSummary = validations.length > 0
      ? validations.map((v) => `${v.protocol}: ${v.length}/${v.limit}${v.threadCount > 1 ? ` (${v.threadCount} posts)` : ''}`).join(', ')
      : `draft: ${countGraphemes(this.baseText)} chars`;
    const parts = [
      `Brand: ${brandLabel}`,
      `${targetCount} target${targetCount === 1 ? '' : 's'}${protocolList ? ` (${protocolList})` : ''}`,
      countSummary,
    ];
    if (mixed.mixed && mixed.warning) parts.push(mixed.warning);
    const missingAlt = this.getMissingAltTextCount();
    if (this.media.length === 0) {
      parts.push('Media: none');
    } else if (missingAlt > 0) {
      parts.push(`${missingAlt} image${missingAlt === 1 ? '' : 's'} missing alt text`);
    } else {
      parts.push(`Media: ${this.media.length} ready (alt text OK)`);
    }
    return parts.join(' | ');
  }

  public setDryRun(enabled: boolean): void {
    this.dryRun = Boolean(enabled);
    this.notify();
  }

  public setStripExif(enabled: boolean): void {
    this.stripExif = Boolean(enabled);
    this.notify();
  }

  public applyOneClickThreadSplit(): boolean {
    const validations = this.targets.map((t) => this.getValidationForTarget(t));
    const needs = validations.some((v) => v.isOverLimit);
    if (!needs) return false;
    this.splitThread = true;
    this.notify();
    return true;
  }

  public exportDraft(title?: string): LocalDraft {
    const trimmed = this.baseText.trim();
    const fallbackTitle = trimmed ? trimmed.slice(0, 48) : 'Untitled Draft';
    return {
      id: `draft_${Date.now()}`,
      title: (title || fallbackTitle).trim(),
      text: this.baseText,
      targets: this.targets.map((t) => ({ ...t })),
      contentWarning: this.contentWarning || undefined,
      scheduledFor: this.scheduledFor,
      savedAt: new Date().toISOString(),
    };
  }

  public loadDraft(draft: LocalDraft): void {
    this.baseText = String(draft.text || '');
    this.targets = Array.isArray(draft.targets) ? draft.targets.map((t) => ({ ...t })) : [];
    this.contentWarning = String(draft.contentWarning || '');
    this.scheduledFor = draft.scheduledFor;
    this.notify();
  }

  public applyPreset(preset: DestinationPreset): void {
    this.targets = Array.isArray(preset.targets) ? preset.targets.map((t) => ({ ...t })) : [];
    this.notify();
  }

  public getNetworkPreviews(): NetworkPreview[] {
    const labels: Record<TargetProtocol, string> = {
      bluesky: 'Bluesky',
      mastodon: 'Mastodon / GoToSocial',
      nostr: 'Nostr',
      matrix: 'Matrix Room',
      x: 'X',
    };
    return this.targets.map((target) => {
      const validation = this.getValidationForTarget(target);
      const effectiveText = validation.effectiveText;
      const preview: NetworkPreview = {
        profileId: target.profileId,
        protocol: target.protocol,
        label: labels[target.protocol] || target.protocol,
        limit: validation.limit,
        length: validation.length,
        remaining: validation.remaining,
        isOverLimit: validation.isOverLimit,
        text: target.protocol === 'nostr' ? mapNostrMentions(effectiveText) : effectiveText,
      };
      if (target.protocol === 'bluesky') {
        preview.linkCard = extractFirstLinkCard(effectiveText);
      }
      if (target.protocol === 'mastodon') {
        const cw = (target.contentWarning ?? this.contentWarning).trim();
        if (cw) preview.contentWarning = cw;
      }
      if (target.protocol === 'matrix') {
        preview.renderedHtml = validation.renderedHtml || renderMatrixHtml(effectiveText);
      }
      if (this.splitThread && validation.isOverLimit) {
        preview.threadParts = calculateThreadSplit(effectiveText, validation.limit);
      }
      return preview;
    });
  }

  public getSnapshot(): ComposerSnapshot {
    const validations = this.targets.map((t) => this.getValidationForTarget(t));
    const isSubmittable = this.targets.length > 0 &&
      validations.every((v) => v.isValid) &&
      (this.baseText.trim().length > 0 || this.media.length > 0);
    const activeWs = this.getActiveWorkspace();
    const mixedBrandCheck = this.getMixedBrandCheck();
    const missingAltTextCount = this.getMissingAltTextCount();

    return {
      baseText: this.baseText,
      media: [...this.media],
      targets: [...this.targets],
      splitThread: this.splitThread,
      dryRun: this.dryRun,
      stripExif: this.stripExif,
      contentWarning: this.contentWarning,
      scheduledFor: this.scheduledFor,
      syncToEdge: this.syncToEdge,
      hostedRelayWhenOffline: this.getHostedRelayWhenOffline(),
      hostedRelayAllowed: this.isHostedRelayAllowed(),
      hostedRelayTier: canonicalHostedRelayTier(this.licenseTier),
      validations,
      previews: this.getNetworkPreviews(),
      secretWarnings: scanForSecretLeaks(this.baseText),
      isSubmittable,
      appendAttributionBadge: this.appendAttributionBadge,
      attributionDismissed: this.attributionDismissed,
      attributionIncluded: this.isAttributionIncluded(),
      attributionLabel: POSTED_USING_PENNANT,
      attributionAuthor: ATTRIBUTION_AUTHOR,
      attributionHandles: COMPOSER_ATTRIBUTION_HANDLES,
      checkoutOffers: COMPOSER_CHECKOUT_OFFERS,
      activeWorkspaceId: activeWs?.id || this.activeWorkspaceId,
      activeWorkspaceName: activeWs?.name || 'Primary Brand',
      mixedBrandCheck,
      missingAltTextCount,
      hasMissingAltText: missingAltTextCount > 0,
      preSendSummary: this.getPreSendSummary(),
    };
  }
}
