<!--
  Pennant Hoist - Multi-Identity Deck & Adaptive Media Engine

  Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
  Licensed under the MIT License.

  Adaptive Composer Component
  Features:
  - Multi-target live character/grapheme counters (BSKY 300, MASTO 500, NOSTR, MATRIX)
  - Instant background media airlock dropzone with BlurHash zero-CLS pre-allocation
  - Action drawer: Content Warnings, scheduled date/time picker, Split-Thread toggle
  - Per-target custom text overrides
  Svelte-only: HoistDeck.svelte imports this file. The live deck in apps/hoist-web/index.html and dist/index.html uses the HTML composer drawer.
-->
<script lang="ts">
  import { onDestroy, tick, createEventDispatcher } from 'svelte';
  import {
    ComposerStateMachine,
    type TargetProfile,
    type TargetProtocol,
    type ComposerSnapshot,
  } from './composer-state.ts';
  import type { PreStagedMedia } from '../../../../../packages/core/src/adapters/media-airlock.ts';
  import {
    PreferencesStore,
    preferenceContextFromStorage,
  } from '../../../../../packages/core/src/settings/preferences.ts';
  import {
    exportSessionQr,
    importSessionQr,
    qrTransferSecondsLeft,
    renderPairingQrSvg,
    QrTransferError,
    type DeviceSnapshot,
    type QrSessionVault,
  } from '../../../../../packages/core/src/crypto/qr-transfer.ts';

  export let availableProfiles: Array<{ id: string; name: string; protocols: string[] }> = [];
  export let initialTargets: TargetProfile[] = [];
  export let stageMediaFn: ((file: File) => Promise<PreStagedMedia>) | null = null;
  export let licenseTier = 'free';
  export let licenseActive = true;
  export let hostedRelayError = '';

  const dispatch = createEventDispatcher<{
    broadcast: { payloads: any[]; scheduledFor?: string; sync_to_edge?: boolean; hosted_relay?: boolean; tier?: string | null };
    cancel: void;
    qrsync: DeviceSnapshot;
  }>();

  function storedAttributionBadge(): boolean {
    if (typeof localStorage === 'undefined') return true;
    const store = new PreferencesStore(localStorage, preferenceContextFromStorage(localStorage));
    return store.load().appendAttributionBadge;
  }

  function blockedMediaType(mime: string): boolean {
    return /^(text\/html|image\/svg\+xml|application\/xhtml\+xml)$/i.test(mime);
  }

  function safePreviewSrc(value: string | undefined): string {
    if (!value) return '';
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return '';
    }
    if (url.protocol !== 'https:' && url.protocol !== 'blob:') return '';
    if (url.username || url.password) return '';
    return url.href;
  }

  function safeAspectRatio(dimensions: { width: number; height: number } | undefined): string {
    const width = Number(dimensions?.width);
    const height = Number(dimensions?.height);
    if (!Number.isFinite(width) || !Number.isFinite(height)) return '16 / 9';
    if (width < 1 || height < 1 || width > 20000 || height > 20000) return '16 / 9';
    return `${Math.round(width)} / ${Math.round(height)}`;
  }

  const composer = new ComposerStateMachine({
    targets: initialTargets.length > 0
      ? initialTargets
      : [
          { profileId: 'default', protocol: 'bluesky' },
          { profileId: 'default', protocol: 'mastodon' },
          { profileId: 'default', protocol: 'nostr' },
          { profileId: 'default', protocol: 'matrix' },
        ],
    appendAttributionBadge: storedAttributionBadge(),
    licenseTier,
    licenseActive,
  });

  let snapshot: ComposerSnapshot = composer.getSnapshot();
  const unsubscribe = composer.subscribe((snap) => {
    snapshot = snap;
  });

  $: composer.setLicenseState(licenseTier, licenseActive);

  let baseInput = '';
  let showDrawer = false;
  let syncToEdge = true;
  let hostedRelayWhenOffline = false;
  let hostedRelayInlineError = '';
  let activeOverrideTarget: TargetProfile | null = null;
  let overrideText = '';
  let isDragging = false;
  let isStagingMedia = false;
  let fileInput: HTMLInputElement;

  export let deviceSnapshot: DeviceSnapshot = {
    deploymentMode: 'local',
    profiles: [],
    columns: [],
  };
  let showQrSync = false;
  let qrPin = '';
  let qrPayload = '';
  let qrStatus = '';
  let qrTab: 'send' | 'receive' = 'send';
  let qrSvg = '';
  let qrExpiresAt = 0;
  let qrSeconds = 0;
  let qrCameraLive = false;
  let qrPasteOpen = false;
  let qrCameraNote = 'Camera scanning uses this device only. If the camera is unavailable, paste the pairing payload.';
  let qrVideo: HTMLVideoElement | undefined;
  let qrFrame: HTMLDivElement | undefined;
  let qrScanTimer: ReturnType<typeof setInterval> | null = null;
  let qrTickTimer: ReturnType<typeof setInterval> | null = null;
  let qrStream: MediaStream | null = null;

  interface PairingBarcode {
    rawValue?: string;
  }

  interface PairingBarcodeDetector {
    detect(source: HTMLVideoElement): Promise<PairingBarcode[]>;
  }

  interface PairingBarcodeDetectorCtor {
    new (options: { formats: string[] }): PairingBarcodeDetector;
    getSupportedFormats?: () => Promise<string[]>;
  }

  function pairingBarcodeDetector(): PairingBarcodeDetectorCtor | null {
    if (!('BarcodeDetector' in globalThis)) return null;
    const host = globalThis as unknown as { BarcodeDetector?: unknown };
    if (typeof host.BarcodeDetector !== 'function') return null;
    return host.BarcodeDetector as PairingBarcodeDetectorCtor;
  }

  function paintQrFrame(): void {
    if (!qrFrame || typeof DOMParser === 'undefined') return;
    qrFrame.replaceChildren();
    if (!qrSvg.startsWith('<svg ') || qrSvg.includes('<script') || qrSvg.includes('http')) return;
    const parsed = new DOMParser().parseFromString(qrSvg, 'image/svg+xml');
    const root = parsed.documentElement;
    if (!root || root.tagName.toLowerCase() !== 'svg') return;
    if (root.querySelector('script, foreignObject')) return;
    qrFrame.appendChild(document.importNode(root, true));
  }

  $: qrSvg, qrFrame, paintQrFrame();

  function stopQrTick(): void {
    if (qrTickTimer) {
      clearInterval(qrTickTimer);
      qrTickTimer = null;
    }
  }

  function stopQrCamera(): void {
    if (qrScanTimer) {
      clearInterval(qrScanTimer);
      qrScanTimer = null;
    }
    if (qrStream) {
      qrStream.getTracks().forEach((track) => track.stop());
      qrStream = null;
    }
    qrCameraLive = false;
    if (qrVideo) qrVideo.srcObject = null;
  }

  function startQrTick(): void {
    stopQrTick();
    const paint = () => {
      qrSeconds = qrTransferSecondsLeft(qrExpiresAt, Date.now());
      if (qrSeconds <= 0) {
        qrSvg = '';
        qrStatus = 'Pairing payload expired';
        stopQrTick();
      }
    };
    paint();
    qrTickTimer = setInterval(paint, 250);
  }

  async function startQrCamera(): Promise<void> {
    stopQrCamera();
    const Detector = pairingBarcodeDetector();
    if (!Detector || !navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      qrCameraNote = 'Camera scanning is unavailable. Paste the pairing payload.';
      qrPasteOpen = true;
      return;
    }
    try {
      if (typeof Detector.getSupportedFormats === 'function') {
        const formats = await Detector.getSupportedFormats();
        if (!formats.includes('qr_code')) {
          qrCameraNote = 'Camera scanning is unavailable. Paste the pairing payload.';
          qrPasteOpen = true;
          return;
        }
      }
      qrStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      if (!qrVideo) {
        stopQrCamera();
        qrCameraNote = 'Camera scanning is unavailable. Paste the pairing payload.';
        qrPasteOpen = true;
        return;
      }
      qrVideo.srcObject = qrStream;
      await qrVideo.play();
      qrCameraLive = true;
      qrCameraNote = 'Point the camera at the pairing QR code.';
      const detector = new Detector({ formats: ['qr_code'] });
      qrScanTimer = setInterval(() => {
        if (!qrVideo) return;
        detector.detect(qrVideo).then((codes) => {
          const value = codes[0]?.rawValue;
          if (!value) return;
          qrPayload = value;
          qrStatus = 'QR code read. Enter the 6 digit PIN and apply the payload.';
          qrPasteOpen = true;
          stopQrCamera();
        }).catch(() => {
          stopQrCamera();
          qrCameraNote = 'Camera scanning is unavailable. Paste the pairing payload.';
          qrPasteOpen = true;
        });
      }, 300);
    } catch {
      stopQrCamera();
      qrCameraNote = 'Camera permission was denied. Paste the pairing payload.';
      qrPasteOpen = true;
    }
  }

  async function selectQrTab(tab: 'send' | 'receive'): Promise<void> {
    qrTab = tab;
    if (tab === 'send') {
      stopQrCamera();
      return;
    }
    await tick();
    await startQrCamera();
  }

  function qrVault(): QrSessionVault {
    return {
      captureDeviceSnapshot(): DeviceSnapshot {
        return {
          deploymentMode: deviceSnapshot.deploymentMode,
          profiles: deviceSnapshot.profiles.map((profile) => ({ ...profile })),
          columns: deviceSnapshot.columns.map((column) => ({ ...column })),
        };
      },
      applyDeviceSnapshot(next: DeviceSnapshot): void {
        deviceSnapshot = {
          deploymentMode: next.deploymentMode,
          profiles: next.profiles.map((profile) => ({ ...profile })),
          columns: next.columns.map((column) => ({ ...column })),
        };
      },
    };
  }

  function qrMessage(err: unknown): string {
    if (err instanceof QrTransferError) return err.message;
    if (err instanceof Error) return err.message;
    return 'Pairing payload schema is malformed';
  }

  async function exportQrPairing(): Promise<void> {
    qrStatus = '';
    try {
      const envelope = await exportSessionQr(qrVault(), qrPin, Date.now());
      qrPayload = JSON.stringify(envelope);
      qrExpiresAt = envelope.expiresAt;
      try {
        const svg = renderPairingQrSvg(qrPayload);
        if (!svg.startsWith('<svg ') || svg.includes('http') || svg.includes('<script')) {
          throw new QrTransferError('malformed', 'Pairing payload is too large for a QR code');
        }
        qrSvg = svg;
        qrSeconds = qrTransferSecondsLeft(qrExpiresAt, Date.now());
        qrStatus = 'Pairing QR ready. Share the code and the 6 digit PIN.';
        startQrTick();
        await selectQrTab('send');
      } catch (svgErr) {
        qrSvg = '';
        stopQrTick();
        qrPasteOpen = true;
        qrStatus = qrMessage(svgErr);
      }
    } catch (err) {
      qrPayload = '';
      qrSvg = '';
      qrExpiresAt = 0;
      stopQrTick();
      qrStatus = qrMessage(err);
    }
  }

  async function importQrPairing(): Promise<void> {
    qrStatus = '';
    let envelope: unknown;
    try {
      envelope = JSON.parse(qrPayload);
    } catch {
      qrStatus = 'Pairing payload schema is malformed';
      return;
    }
    const before = JSON.stringify(deviceSnapshot);
    try {
      const next = await importSessionQr(qrVault(), envelope, qrPin, Date.now());
      qrStatus = 'Credentials and column layout are on this device.';
      dispatch('qrsync', next);
    } catch (err) {
      deviceSnapshot = JSON.parse(before) as DeviceSnapshot;
      qrStatus = qrMessage(err);
    }
  }

  function closeQrSync(): void {
    stopQrCamera();
    stopQrTick();
    showQrSync = false;
  }

  onDestroy(() => {
    unsubscribe();
    stopQrCamera();
    stopQrTick();
  });

  function handleInput(e: Event) {
    const target = e.target as HTMLTextAreaElement;
    baseInput = target.value;
    composer.setBaseText(baseInput);
  }

  function handleCwInput(e: Event) {
    const target = e.target as HTMLInputElement;
    composer.setContentWarning(target.value);
  }

  function handleScheduleInput(e: Event) {
    const target = e.target as HTMLInputElement;
    composer.setScheduledFor(target.value ? new Date(target.value).toISOString() : undefined);
  }

  function handleSplitToggle() {
    composer.toggleSplitThread();
  }

  function toggleTarget(profileId: string, protocol: TargetProtocol) {
    const exists = snapshot.targets.some((t) => t.profileId === profileId && t.protocol === protocol);
    if (exists) {
      composer.removeTarget(profileId, protocol);
      if (activeOverrideTarget?.profileId === profileId && activeOverrideTarget?.protocol === protocol) {
        activeOverrideTarget = null;
      }
    } else {
      composer.addTarget({ profileId, protocol });
    }
  }

  function openOverrideEditor(target: TargetProfile) {
    activeOverrideTarget = target;
    overrideText = target.customTextOverride !== undefined ? target.customTextOverride : snapshot.baseText;
  }

  function saveOverride() {
    if (activeOverrideTarget) {
      if (overrideText === snapshot.baseText || overrideText.trim() === '') {
        composer.clearCustomOverride(activeOverrideTarget.profileId, activeOverrideTarget.protocol);
      } else {
        composer.setCustomOverride(activeOverrideTarget.profileId, activeOverrideTarget.protocol, overrideText);
      }
      activeOverrideTarget = null;
    }
  }

  function clearOverride() {
    if (activeOverrideTarget) {
      composer.clearCustomOverride(activeOverrideTarget.profileId, activeOverrideTarget.protocol);
      activeOverrideTarget = null;
    }
  }

  async function handleFileDrop(files: FileList | null) {
    if (!files || files.length === 0) return;
    isStagingMedia = true;

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      if (blockedMediaType(file.type)) continue;
      try {
        let preStaged: PreStagedMedia;
        if (stageMediaFn) {
          preStaged = await stageMediaFn(file);
        } else {
          // Direct browser POST to Pennant Media Airlock API endpoint
          const formData = new FormData();
          formData.append('file', file);
          const resp = await fetch(`/api/media/stage?profile=default&targets=atproto,mastodon,nostr`, {
            method: 'POST',
            body: await file.arrayBuffer(),
            headers: {
              'Content-Type': file.type || 'application/octet-stream',
            },
          });
          if (!resp.ok) throw new Error(`Media staging failed with HTTP ${resp.status}`);
          preStaged = await resp.json();
        }
        composer.addMedia(preStaged);
      } catch (err: any) {
        console.error('Failed to stage dropped media asset:', err.message);
      }
    }
    isStagingMedia = false;
  }

  function removeMedia(idOrHash: string) {
    composer.removeMedia(idOrHash);
  }

  function dismissAttribution() {
    composer.dismissAttribution();
  }

  function handleHostedRelayToggle() {
    hostedRelayInlineError = '';
    composer.setHostedRelayWhenOffline(hostedRelayWhenOffline);
    hostedRelayWhenOffline = composer.getHostedRelayWhenOffline();
    if (hostedRelayWhenOffline === false && snapshot.hostedRelayAllowed === false) {
      hostedRelayInlineError = 'Hosted relay requires Studio, Agency, Full Mast, or Fleet relay auth.';
    }
  }

  function handleBroadcast() {
    if (!snapshot.isSubmittable) return;
    hostedRelayInlineError = '';
    if (hostedRelayWhenOffline) {
      if (!snapshot.hostedRelayAllowed) {
        hostedRelayInlineError = 'Hosted relay requires Studio, Agency, Full Mast, or Fleet relay auth.';
        return;
      }
      if (!snapshot.scheduledFor) {
        hostedRelayInlineError = 'Hosted relay needs a scheduled dispatch time.';
        return;
      }
    }
    const payloads = composer.getBroadcastPayloads();
    dispatch('broadcast', {
      payloads,
      scheduledFor: snapshot.scheduledFor,
      sync_to_edge: syncToEdge && Boolean(snapshot.scheduledFor),
      hosted_relay: snapshot.hostedRelayWhenOffline && Boolean(snapshot.scheduledFor),
      tier: snapshot.hostedRelayTier,
    });
  }

  let quickStartDismissed = false;
  $: quickStartVisible = !quickStartDismissed && (!deviceSnapshot.profiles || deviceSnapshot.profiles.length === 0) && availableProfiles.length === 0;

  function dismissQuickStart(): void {
    quickStartDismissed = true;
  }

  function getBadgeColor(validation: any): string {
    if (validation.isOverLimit && !snapshot.splitThread) return '#ef4444';
    if (validation.isOverLimit && snapshot.splitThread) return '#f59e0b';
    if (validation.remaining <= 20) return '#f59e0b';
    return '#10b981';
  }
</script>

<div class="hoist-composer-shell" data-composer="svelte">
  <!-- Top Bar: Target Network Selector & Status Counters -->
  <header class="composer-header">
    <div class="target-pills-row">
      <span class="label">Targets:</span>
      {#each snapshot.validations as v}
        <button
          type="button"
          class="target-pill"
          class:has-override={snapshot.targets.find(t => t.profileId === v.profileId && t.protocol === v.protocol)?.customTextOverride !== undefined}
          style="--pill-accent: {getBadgeColor(v)}"
          on:click={() => openOverrideEditor({ profileId: v.profileId, protocol: v.protocol })}
          title="Click to configure custom override for {v.profileId} ({v.protocol})"
        >
          <span class="protocol-name">{v.protocol}</span>
          <span class="counter-badge" style="color: {getBadgeColor(v)};">
            {#if v.needsSplit}
              OVER ({v.remaining})
            {:else if v.threadCount > 1}
              {v.threadCount}p ({v.remaining})
            {:else}
              {v.remaining}
            {/if}
          </span>
        </button>
      {/each}
    </div>

    <!-- Toggle Action Drawer Button -->
    <div class="header-actions">
      <button
        type="button"
        class="icon-btn"
        on:click={() => { showQrSync = true; }}
        title="Sync Device via QR"
      >
        Sync Device via QR
      </button>
      <button
        type="button"
        class="icon-btn"
        class:active={showDrawer || snapshot.contentWarning || snapshot.scheduledFor || snapshot.splitThread}
        on:click={() => { showDrawer = !showDrawer; }}
        title="Options (Content Warnings, Schedule, Split-Thread)"
      >
        ⚙️ Options
      </button>
    </div>
  </header>

  <!-- quick-start-start -->
  {#if quickStartVisible}
    <section class="quick-start-card" id="composer-quick-start" data-session-vault="empty" aria-label="Quick Start">
      <div class="quick-start-head">
        <span>Quick Start</span>
        <button type="button" class="icon-btn" on:click={dismissQuickStart}>Dismiss</button>
      </div>
      <ol>
        <li>Connect an account</li>
        <li>Draft or split a thread</li>
        <li>Post now or schedule</li>
      </ol>
    </section>
  {/if}
  <!-- quick-start-end -->

  <!-- Collapsible Action Drawer -->
  {#if showDrawer}
    <div class="composer-action-drawer">
      <div class="drawer-field">
        <label for="cw-input">Content Warning (CW / Sensitive):</label>
        <input
          id="cw-input"
          type="text"
          placeholder="e.g. Spoilers, sensitive topic"
          value={snapshot.contentWarning}
          on:input={handleCwInput}
        />
      </div>

      <div class="drawer-row precision-scheduler-bay">
        <div class="drawer-field">
          <label for="schedule-input">Schedule Dispatch (T-10m Pre-Staging):</label>
          <input
            id="schedule-input"
            type="datetime-local"
            on:input={handleScheduleInput}
          />
        </div>

        <div class="drawer-field toggle-field">
          <label class="toggle-label edge-sync-toggle">
            <input
              type="checkbox"
              bind:checked={syncToEdge}
            />
            <span>Unattended Edge Sync: Cloudflare Relay keeps future jobs queued while this laptop sleeps</span>
          </label>
        </div>

        {#if snapshot.hostedRelayAllowed}
          <div class="drawer-field toggle-field" id="hosted-relay-gate">
            <label class="toggle-label hosted-relay-toggle">
              <input
                type="checkbox"
                bind:checked={hostedRelayWhenOffline}
                on:change={handleHostedRelayToggle}
              />
              <span>Send via hosted relay when offline</span>
            </label>
          </div>
        {/if}
        {#if hostedRelayInlineError || hostedRelayError}
          <p class="hosted-relay-error" id="hosted-relay-error" role="alert">{hostedRelayInlineError || hostedRelayError}</p>
        {/if}

        <div class="drawer-field toggle-field">
          <label class="toggle-label">
            <input
              type="checkbox"
              checked={snapshot.splitThread}
              on:change={handleSplitToggle}
            />
            <span>Auto Split Long Threads (300 grapheme ceiling)</span>
          </label>
        </div>
      </div>
    </div>
  {/if}

  <!-- Per-Target Override Editor Modal / Overlay -->
  {#if activeOverrideTarget}
    <div class="override-panel">
      <div class="override-header">
        <span>Custom Override for <strong>{activeOverrideTarget.profileId} ({activeOverrideTarget.protocol})</strong></span>
        <button type="button" class="close-btn" on:click={() => (activeOverrideTarget = null)}>✕</button>
      </div>
      <textarea
        class="override-textarea"
        bind:value={overrideText}
        placeholder="Custom text specifically for this target..."
      ></textarea>
      <div class="override-actions">
        <button type="button" class="btn-secondary" on:click={clearOverride}>Revert to Base</button>
        <button type="button" class="btn-primary" on:click={saveOverride}>Apply Override</button>
      </div>
    </div>
  {/if}

  <!-- Main Text Input Area -->
  <div class="textarea-container">
    <textarea
      class="main-textarea"
      placeholder="Compose universal broadcast... (Drop media or paste URLs)"
      value={baseInput}
      on:input={handleInput}
    ></textarea>
  </div>

  {#if snapshot.attributionIncluded}
    <div class="attribution-row" data-attribution="posted-using-pennant">
      <span class="attribution-copy">
        <span>{snapshot.attributionLabel}</span>
        <ul class="attribution-handles">
          {#each snapshot.attributionHandles as handle}
            <li data-protocol={handle.protocol}>
              <span class="handle-name">{handle.name}</span>
              <span class="handle-label">{handle.label}</span>
            </li>
          {/each}
        </ul>
        <span class="attribution-author">{snapshot.attributionAuthor}</span>
      </span>
      <button type="button" class="btn-secondary" on:click={dismissAttribution}>
        Remove from this post
      </button>
    </div>
  {/if}

  <section class="checkout-row" data-baseline="free-local" aria-label="Annual seats">
    <p class="checkout-baseline">Baseline posting stays free on this workstation.</p>
    <div class="checkout-links">
      {#each snapshot.checkoutOffers as offer}
        <a
          class="checkout-link"
          href={offer.href}
          data-checkout-tier={offer.tier}
          data-price={offer.priceLabel}
          data-seats={offer.seats}
          data-channel="web"
          data-commission="0"
          data-ios-us-channel={offer.iosUs.channel}
          data-ios-us-commission={offer.iosUs.commissionRate}
          data-ios-usa-channel={offer.iosUsa.channel}
          data-ios-usa-commission={offer.iosUsa.commissionRate}
          target="_blank"
          rel="noopener noreferrer"
        >{offer.linkText}</a>
      {/each}
    </div>
    <p class="checkout-ios">US iOS checkout for these seats opens in Safari.</p>
  </section>

  <!-- Media Airlock Dropzone & Staged Asset Bounding Boxes (Zero-CLS) -->
  <div
    class="media-airlock-zone"
    class:dragging={isDragging}
    role="region"
    aria-label="Media drop zone"
    on:dragenter|preventDefault={() => (isDragging = true)}
    on:dragover|preventDefault={() => (isDragging = true)}
    on:dragleave|preventDefault={() => (isDragging = false)}
    on:drop|preventDefault={(e) => {
      isDragging = false;
      handleFileDrop(e.dataTransfer?.files || null);
    }}
  >
    {#if snapshot.media.length > 0}
      <div class="staged-assets-grid">
        {#each snapshot.media as asset (asset.hash)}
          <div
            class="staged-asset-card"
            style="aspect-ratio: {safeAspectRatio(asset.dimensions)};"
          >
            <!-- BlurHash or preview placeholder with zero layout shift -->
            {#if safePreviewSrc(asset.mastodon?.previewUrl || asset.nostr?.url)}
              <img
                src={safePreviewSrc(asset.mastodon?.previewUrl || asset.nostr?.url)}
                alt="Staged media preview"
                loading="lazy"
                referrerpolicy="no-referrer"
              />
            {/if}
            <div class="asset-meta-overlay">
              <span class="status-pill status-{asset.status}">{asset.status}</span>
              <button
                type="button"
                class="remove-asset-btn"
                on:click={() => removeMedia(asset.hash)}
                title="Remove asset"
              >
                ✕
              </button>
            </div>
          </div>
        {/each}
      </div>
    {:else}
      <div class="drop-hint" on:click={() => fileInput.click()} role="button" tabindex="0">
        <span>📎 Drop media assets here for instant background airlock staging (ATProto, Mastodon, Nostr, Matrix)</span>
      </div>
    {/if}

    <input
      bind:this={fileInput}
      type="file"
      multiple
      accept="image/*,video/*"
      style="display: none;"
      on:change={(e) => handleFileDrop((e.target as HTMLInputElement).files)}
    />
  </div>

  {#if snapshot.secretWarnings.length > 0}
    <div class="secret-leak-banner" role="alert" style="margin:8px 0; padding:8px 10px; border:1px solid #f59e0b; background:rgba(245,158,11,0.12); border-radius:4px; font-size:12px;">
      <strong>Possible secret or token detected:</strong>
      {#each snapshot.secretWarnings as w}
        <span style="margin-left:6px;">{w.label} ({w.preview})</span>
      {/each}
    </div>
  {/if}

  {#if snapshot.validations.some((v) => v.isOverLimit) && !snapshot.splitThread}
    <div style="margin:6px 0;">
      <button type="button" class="btn-secondary" on:click={() => composer.applyOneClickThreadSplit()}>
        Split into Thread
      </button>
    </div>
  {/if}

  <div style="display:flex; gap:12px; flex-wrap:wrap; margin:6px 0; font-size:12px;">
    <label style="display:flex; align-items:center; gap:6px;">
      <input type="checkbox" checked={snapshot.stripExif} on:change={(e) => composer.setStripExif((e.target as HTMLInputElement).checked)} />
      <span>Strip EXIF/GPS before upload</span>
    </label>
    <label style="display:flex; align-items:center; gap:6px;">
      <input type="checkbox" checked={snapshot.dryRun} on:change={(e) => composer.setDryRun((e.target as HTMLInputElement).checked)} />
      <span>Safe Preview Send (Dry Run)</span>
    </label>
  </div>

  {#if snapshot.previews.length > 0}
    <section class="network-preview-panel" aria-label="Per-network preview" style="display:grid; grid-template-columns:repeat(auto-fit, minmax(220px, 1fr)); gap:8px; margin:8px 0;">
      {#each snapshot.previews as prev}
        <div class="network-preview-card" style="padding:8px; border:1px solid #334155; border-radius:4px;">
          <div style="display:flex; justify-content:space-between; font-size:11px; margin-bottom:4px;">
            <strong>{prev.label}</strong>
            <span>{prev.length}/{prev.limit}</span>
          </div>
          {#if prev.contentWarning}
            <div style="font-size:11px; color:#f59e0b; margin-bottom:4px;">CW: {prev.contentWarning}</div>
          {/if}
          {#if prev.renderedHtml}
            <p style="font-size:12px; margin:0; white-space:pre-wrap;">{prev.text}</p>
          {:else}
            <p style="font-size:12px; margin:0; white-space:pre-wrap;">{prev.text}</p>
          {/if}
          {#if prev.linkCard}
            <div style="margin-top:6px; padding:4px 6px; border:1px solid #475569; border-radius:3px; font-size:11px;">
              <div>{prev.linkCard.domain}</div>
              <div>{prev.linkCard.title}</div>
            </div>
          {/if}
        </div>
      {/each}
    </section>
  {/if}

  <!-- qr-sync-start -->
  {#if showQrSync}
    <div class="qr-sync-root" role="dialog" aria-modal="true" aria-labelledby="qr-sync-title">
      <!-- qr-sync-copy-start -->
      <h2 id="qr-sync-title">Sync Device via QR</h2>
      <p>Move credentials and column layout to another device with a 6 digit PIN. The payload expires in 60 seconds. Nothing is uploaded.</p>
      <p>Local pairing by Alan Woodyard.</p>
      <!-- qr-sync-copy-end -->
      <div class="qr-sync-actions" role="tablist">
        <button type="button" class="btn-secondary" role="tab" aria-selected={qrTab === 'send'} on:click={() => selectQrTab('send')}>Show QR</button>
        <button type="button" class="btn-secondary" role="tab" aria-selected={qrTab === 'receive'} on:click={() => selectQrTab('receive')}>Scan QR</button>
      </div>
      <label for="composer-qr-pin">6 digit pairing PIN</label>
      <input id="composer-qr-pin" type="text" inputmode="numeric" maxlength="6" autocomplete="off" bind:value={qrPin} />
      {#if qrTab === 'send'}
        {#if qrSvg}
          <div class="qr-sync-svg" bind:this={qrFrame}></div>
          <p class="qr-sync-countdown">Expires in {qrSeconds} {qrSeconds === 1 ? 'second' : 'seconds'}</p>
        {:else if qrExpiresAt > 0}
          <p class="qr-sync-countdown">Pairing payload expired</p>
        {:else}
          <p class="qr-sync-countdown">Create a code to start the 60 second timer.</p>
        {/if}
      {:else}
        <video bind:this={qrVideo} class="qr-sync-camera" playsinline muted autoplay hidden={!qrCameraLive}></video>
        <p>{qrCameraNote}</p>
      {/if}
      <details class="qr-sync-spec" open={qrPasteOpen}>
        <summary>Paste pairing payload</summary>
        <label for="composer-qr-payload">Pairing payload</label>
        <textarea id="composer-qr-payload" class="qr-sync-payload" bind:value={qrPayload}></textarea>
      </details>
      <details class="qr-sync-spec">
        <summary>Envelope Spec (AES-256-GCM / PBKDF2-SHA256)</summary>
        <p>AES-256-GCM with PBKDF2-SHA256, 100000 iterations, a 12 byte IV, and additional data pennant-qr-v1:. The sealed payload expires in 60000 ms. Nothing leaves this workstation.</p>
      </details>
      {#if qrStatus}
        <p class="qr-sync-status">{qrStatus}</p>
      {/if}
      <div class="qr-sync-actions">
        <button type="button" class="btn-primary" on:click={exportQrPairing}>Create pairing payload</button>
        <button type="button" class="btn-secondary" on:click={importQrPairing}>Apply pairing payload</button>
        <button type="button" class="btn-secondary" on:click={closeQrSync}>Close</button>
      </div>
    </div>
  {/if}
  <!-- qr-sync-end -->

  <!-- Footer Controls: Cancel and Broadcast Buttons -->
  <footer class="composer-footer">
    <div class="footer-left">
      {#if snapshot.scheduledFor}
        <span class="schedule-tag">⏰ Scheduled: {new Date(snapshot.scheduledFor).toLocaleString()}</span>
      {/if}
      {#if isStagingMedia}
        <span class="staging-indicator">⏳ Staging media across protocol airlocks...</span>
      {/if}
    </div>

    <div class="footer-right">
      <button type="button" class="btn-cancel" on:click={() => dispatch('cancel')}>
        Cancel
      </button>
      <button
        type="button"
        class="btn-broadcast"
        disabled={!snapshot.isSubmittable || isStagingMedia}
        on:click={handleBroadcast}
      >
        {snapshot.scheduledFor ? 'Schedule Broadcast' : 'Broadcast Now'}
      </button>
    </div>
  </footer>
</div>

<style>
  .hoist-composer-shell {
    display: flex;
    flex-direction: column;
    background: #0f172a;
    border: 1px solid #1e293b;
    border-radius: 8px;
    color: #e2e8f0;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    overflow: hidden;
  }

  .composer-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 10px 14px;
    background: #111827;
    border-bottom: 1px solid #1f2937;
  }

  .target-pills-row {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  .target-pills-row .label {
    font-size: 12px;
    color: #94a3b8;
    font-weight: 600;
  }

  .target-pill {
    display: flex;
    align-items: center;
    gap: 6px;
    background: #1e293b;
    border: 1px solid #334155;
    border-radius: 4px;
    padding: 4px 8px;
    font-size: 12px;
    color: #cbd5e1;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .target-pill:hover {
    border-color: #64748b;
  }

  .target-pill.has-override {
    border-color: #38bdf8;
    background: rgba(56, 189, 248, 0.12);
  }

  .protocol-name {
    font-weight: 700;
    text-transform: uppercase;
    font-size: 10px;
    letter-spacing: 0.05em;
  }

  .counter-badge {
    font-weight: 600;
    font-size: 11px;
    font-variant-numeric: tabular-nums;
  }

  .icon-btn {
    background: transparent;
    border: 1px solid #334155;
    color: #94a3b8;
    padding: 4px 10px;
    border-radius: 4px;
    font-size: 12px;
    cursor: pointer;
  }

  .icon-btn.active {
    color: #38bdf8;
    border-color: #38bdf8;
    background: rgba(56, 189, 248, 0.1);
  }

  .composer-action-drawer {
    background: #1e293b;
    border-bottom: 1px solid #334155;
    padding: 12px 16px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .drawer-field {
    display: flex;
    flex-direction: column;
    gap: 4px;
    flex: 1;
  }

  .drawer-field label {
    font-size: 11px;
    font-weight: 600;
    color: #94a3b8;
  }

  .drawer-field input[type="text"],
  .drawer-field input[type="datetime-local"] {
    background: #0f172a;
    border: 1px solid #334155;
    border-radius: 4px;
    padding: 6px 10px;
    color: #f8fafc;
    font-size: 13px;
  }

  .drawer-row {
    display: flex;
    gap: 16px;
    align-items: flex-end;
  }

  .toggle-field {
    justify-content: center;
  }

  .toggle-label {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 12px;
    color: var(--text-main, #cbd5e1);
    cursor: pointer;
  }

  .hosted-relay-toggle input {
    accent-color: var(--signal-green, #2cee88);
  }

  .hosted-relay-error {
    margin: 0;
    font-size: 12px;
    color: var(--accent-orange, #e0562d);
  }

  .override-panel {
    background: #1e293b;
    border: 1px solid #38bdf8;
    margin: 8px 12px;
    border-radius: 6px;
    padding: 10px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .override-header {
    display: flex;
    justify-content: space-between;
    font-size: 12px;
    color: #38bdf8;
  }

  .close-btn {
    background: transparent;
    border: none;
    color: #94a3b8;
    cursor: pointer;
  }

  .override-textarea {
    width: 100%;
    min-height: 70px;
    background: #090d16;
    border: 1px solid #334155;
    border-radius: 4px;
    color: #f8fafc;
    padding: 8px;
    font-size: 13px;
    resize: vertical;
    box-sizing: border-box;
  }

  .override-actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
  }

  .attribution-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin: 0 14px 8px;
    padding: 6px 8px;
    border: 1px solid #1e293b;
    background: #111827;
    border-radius: 4px;
    font-size: 12px;
    color: #cbd5e1;
  }

  .attribution-copy {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .attribution-author {
    color: #94a3b8;
  }

  .attribution-handles {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .handle-name {
    color: #94a3b8;
    margin-right: 6px;
  }

  .handle-label {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    word-break: break-all;
  }

  .checkout-row {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin: 0 14px 8px;
    padding: 8px;
    border: 1px solid #1e293b;
    background: #111827;
    border-radius: 4px;
  }

  .checkout-baseline,
  .checkout-ios {
    margin: 0;
    font-size: 12px;
    color: #94a3b8;
  }

  .checkout-links {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }

  .checkout-link {
    background: #e0562d;
    color: #fff;
    text-decoration: none;
    border-radius: 4px;
    padding: 6px 10px;
    font-size: 12px;
    font-weight: 700;
  }

  .textarea-container {
    padding: 12px 14px;
  }

  .main-textarea {
    width: 100%;
    min-height: 120px;
    background: transparent;
    border: none;
    outline: none;
    color: #f8fafc;
    font-size: 14px;
    line-height: 1.5;
    resize: vertical;
    box-sizing: border-box;
    font-family: inherit;
  }

  .media-airlock-zone {
    margin: 0 14px 12px;
    border: 1px dashed #334155;
    border-radius: 6px;
    padding: 10px;
    background: rgba(15, 23, 42, 0.6);
    transition: all 0.15s ease;
  }

  .media-airlock-zone.dragging {
    border-color: #38bdf8;
    background: rgba(56, 189, 248, 0.08);
  }

  .drop-hint {
    text-align: center;
    font-size: 12px;
    color: #64748b;
    cursor: pointer;
    padding: 12px 0;
  }

  .drop-hint:hover {
    color: #94a3b8;
  }

  .staged-assets-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(130px, 1fr));
    gap: 10px;
  }

  .staged-asset-card {
    position: relative;
    border-radius: 4px;
    overflow: hidden;
    background: #1e293b;
    border: 1px solid #334155;
  }

  .staged-asset-card img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }

  .asset-meta-overlay {
    position: absolute;
    top: 4px;
    right: 4px;
    display: flex;
    gap: 4px;
  }

  .status-pill {
    font-size: 9px;
    font-weight: 700;
    padding: 2px 4px;
    border-radius: 2px;
    text-transform: uppercase;
  }

  .status-ready { background: #10b981; color: #fff; }
  .status-processing { background: #f59e0b; color: #fff; }

  .remove-asset-btn {
    background: rgba(0, 0, 0, 0.6);
    border: none;
    color: #fff;
    width: 18px;
    height: 18px;
    border-radius: 50%;
    cursor: pointer;
    font-size: 10px;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .composer-footer {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 10px 14px;
    background: #111827;
    border-top: 1px solid #1f2937;
  }

  .schedule-tag {
    font-size: 12px;
    color: #38bdf8;
  }

  .staging-indicator {
    font-size: 12px;
    color: #f59e0b;
  }

  .footer-right {
    display: flex;
    gap: 10px;
  }

  .btn-cancel {
    background: transparent;
    border: 1px solid #334155;
    color: #94a3b8;
    padding: 6px 14px;
    border-radius: 4px;
    font-size: 13px;
    cursor: pointer;
  }

  .btn-broadcast {
    background: #3b82f6;
    border: none;
    color: #fff;
    padding: 6px 16px;
    border-radius: 4px;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
    transition: background 0.15s ease;
  }

  .btn-broadcast:hover:not(:disabled) {
    background: #2563eb;
  }

  .btn-broadcast:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .btn-primary {
    background: #38bdf8;
    border: none;
    color: #0f172a;
    font-weight: 600;
    padding: 4px 10px;
    border-radius: 4px;
    font-size: 12px;
    cursor: pointer;
  }

  .btn-secondary {
    background: transparent;
    border: 1px solid #475569;
    color: #94a3b8;
    padding: 4px 10px;
    border-radius: 4px;
    font-size: 12px;
    cursor: pointer;
  }

  .qr-sync-root {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin: 0 14px 12px;
    padding: 12px;
    background: var(--chassis, #1a1d23);
    color: var(--text-main, #cbd5e1);
    border: 1px solid var(--border, #2a303b);
    border-top: 2px solid var(--border-bright, #3d4654);
    border-radius: 3px;
  }

  .qr-sync-root h2,
  .qr-sync-root p,
  .qr-sync-root label {
    margin: 0;
    font-size: 12px;
    color: var(--text-main, #cbd5e1);
  }

  .qr-sync-root p {
    color: var(--text-muted, #64748b);
    line-height: 1.45;
  }

  .qr-sync-root input,
  .qr-sync-payload {
    width: 100%;
    box-sizing: border-box;
    background: var(--socket, #0d0f13);
    color: var(--text-col-pop, #f8fafc);
    border: 1px solid var(--border, #2a303b);
    border-radius: 2px;
    padding: 8px;
    font: 12px var(--font-col-header, ui-monospace, monospace);
  }

  .qr-sync-payload {
    min-height: 120px;
    resize: vertical;
  }

  .qr-sync-status {
    color: var(--signal-green, #2cee88);
  }

  .qr-sync-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }

  .qr-sync-svg {
    background: #ffffff;
    display: flex;
    justify-content: center;
    padding: 12px;
  }

  .qr-sync-svg :global(svg) {
    width: min(240px, 68vw);
    height: auto;
    display: block;
  }

  .qr-sync-countdown {
    color: var(--signal-green, #2cee88);
  }

  .qr-sync-camera {
    width: 100%;
    max-height: 220px;
    background: #000000;
  }

  .qr-sync-spec summary {
    cursor: pointer;
  }

  .quick-start-card {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin: 12px 14px;
    padding: 12px;
    border: 1px solid #1e293b;
    border-radius: 4px;
    background: #111827;
  }

  .quick-start-head {
    display: flex;
    justify-content: space-between;
    align-items: center;
    font-size: 12px;
    font-weight: 700;
  }

  .quick-start-card ol {
    margin: 0 0 0 18px;
    padding: 0;
    color: #cbd5e1;
    font-size: 13px;
    line-height: 1.5;
  }
</style>
