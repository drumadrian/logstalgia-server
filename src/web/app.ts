export {};

interface HlsErrorData {
  readonly fatal?: boolean;
  readonly type?: string;
  readonly details?: string;
}

interface HlsInstance {
  readonly liveSyncPosition: number | null;
  readonly latency: number;
  loadSource(url: string): void;
  attachMedia(media: HTMLVideoElement): void;
  on(event: string, listener: (eventName: string, data: HlsErrorData) => void): void;
  startLoad(startPosition?: number): void;
  recoverMediaError(): void;
  destroy(): void;
}

interface HlsConstructor {
  isSupported(): boolean;
  readonly Events: {
    readonly MEDIA_ATTACHED: string;
    readonly MANIFEST_PARSED: string;
    readonly ERROR: string;
  };
  readonly ErrorTypes: {
    readonly NETWORK_ERROR: string;
    readonly MEDIA_ERROR: string;
  };
  new (config?: Readonly<Record<string, unknown>>): HlsInstance;
}

interface SafariVideoElement extends HTMLVideoElement {
  webkitEnterFullscreen?: () => void;
}

interface RecentEventPayload {
  readonly eventId: string;
  readonly clientDisplay: string;
  readonly httpHost: string | null;
  readonly destinationHostname: string | null;
  readonly httpMethod: string | null;
  readonly urlPath: string;
  readonly queryParamsSanitized: string | null;
  readonly statusCode: number | null;
  readonly responseBytes: number | null;
}

interface TelemetryPayload {
  readonly serverTimeUtcIso: string;
  readonly hostname: string;
  readonly streamName: string;
  readonly streamState: 'live' | 'idle' | 'starting' | 'degraded';
  readonly healthy: boolean;
  readonly eventsPerSec: number;
  readonly rolling60sTotal: number;
  readonly statusBreakdown: {
    readonly s2xx: number;
    readonly s3xx: number;
    readonly s4xx: number;
    readonly s5xx: number;
    readonly other: number;
  };
  readonly kinesisLagMs: number | null;
  readonly activeShards: number;
  readonly lastEventUtcIso: string | null;
  readonly idleDurationMs: number;
  readonly isIdle: boolean;
  readonly rendererForwarded: number;
  readonly rendererDroppedOverload: number;
  readonly rendererQueueDepth: number;
  readonly hlsSegmentCount: number;
  readonly hlsDvrDurationSec: number;
  readonly newestHlsAgeMs: number | null;
  readonly recentEvents: readonly RecentEventPayload[];
}

declare global {
  interface Window {
    Hls?: HlsConstructor;
  }
}

const HLS_PLAYLIST_URL = '/hls/stream.m3u8';
const TELEMETRY_SSE_URL = '/api/telemetry/stream';

function requireEl(id: string): HTMLElement {
  const el = document.getElementById(id);
  if (el === null) {
    throw new Error(`Missing required element #${id}`);
  }
  return el;
}

function requireButton(id: string): HTMLButtonElement {
  const el = requireEl(id);
  if (!(el instanceof HTMLButtonElement)) {
    throw new Error(`Expected button element #${id}`);
  }
  return el;
}

function requireVideo(id: string): SafariVideoElement {
  const el = requireEl(id);
  if (!(el instanceof HTMLVideoElement)) {
    throw new Error(`Expected video element #${id}`);
  }
  return el;
}

function requireUList(id: string): HTMLUListElement {
  const el = requireEl(id);
  if (!(el instanceof HTMLUListElement)) {
    throw new Error(`Expected ul element #${id}`);
  }
  return el;
}

function isAppleSafari(): boolean {
  const ua = navigator.userAgent;
  return /Safari/i.test(ua) && !/Chrome|Chromium|CriOS|Edg|FxiOS|Firefox/i.test(ua);
}

function formatUtcTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    return iso;
  }
  return `${d.toISOString().slice(11, 19)} UTC`;
}

function formatBytes(bytes: number | null): string {
  if (bytes === null) {
    return '—';
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function statusCodeClass(code: number | null): string {
  if (code === null) return 'code-2xx';
  if (code < 300) return 'code-2xx';
  if (code < 400) return 'code-3xx';
  if (code < 500) return 'code-4xx';
  return 'code-5xx';
}

function getSeekableRange(video: HTMLVideoElement): { start: number; end: number } | null {
  if (video.seekable.length === 0) {
    return null;
  }
  const start = video.seekable.start(0);
  const end = video.seekable.end(video.seekable.length - 1);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    return null;
  }
  return { start, end };
}

class LogstalgiaWebApp {
  private readonly video = requireVideo('live-video');
  private readonly playerShell = requireEl('player-shell');
  private readonly brandHostname = requireEl('brand-hostname');
  private readonly statusPill = requireEl('status-pill');
  private readonly stageBanner = requireEl('stage-banner');
  private readonly stageBannerText = requireEl('stage-banner-text');
  private readonly replayRibbon = requireEl('replay-ribbon');
  private readonly replayRibbonText = requireEl('replay-ribbon-text');
  private readonly telemetryHud = requireEl('telemetry-hud');
  private readonly srStatus = requireEl('sr-status');

  private readonly btnReplay60 = requireButton('btn-replay-60');
  private readonly btnReturnLive = requireButton('btn-return-live');
  private readonly btnToggleHud = requireButton('btn-toggle-hud');
  private readonly btnFullscreen = requireButton('btn-fullscreen');

  private readonly metricEps = requireEl('metric-eps');
  private readonly metricRollingTotal = requireEl('metric-rolling-total');
  private readonly metricLag = requireEl('metric-lag');
  private readonly metricShards = requireEl('metric-shards');
  private readonly metricLastEvent = requireEl('metric-last-event');
  private readonly metricStatusCodes = requireEl('metric-status-codes');
  private readonly metricLatency = requireEl('metric-latency');
  private readonly metricDvr = requireEl('metric-dvr');
  private readonly metricRenderer = requireEl('metric-renderer');
  private readonly recentList = requireUList('recent-list');

  private hls: HlsInstance | null = null;
  private eventSource: EventSource | null = null;
  private reconnectTimer: number | null = null;
  private sseReconnectTimer: number | null = null;
  private reconnectAttempts = 0;

  private playerConnected = false;
  private replayMode = false;
  private sseConnected = false;
  private latestTelemetry: TelemetryPayload | null = null;
  private lastAnnouncedState = '';

  public start(): void {
    this.bindControls();
    this.bindVideoEvents();
    this.connectPlayer();
    this.connectTelemetrySse();

    window.setInterval(() => {
      this.updatePlaybackIndicators();
    }, 500);
  }

  private bindControls(): void {
    this.btnReplay60.addEventListener('click', () => {
      this.seekReplay60s();
    });

    this.btnReturnLive.addEventListener('click', () => {
      this.returnToLive();
    });

    this.btnToggleHud.addEventListener('click', () => {
      const nextExpanded = this.telemetryHud.hidden;
      this.telemetryHud.hidden = !nextExpanded;
      this.btnToggleHud.setAttribute('aria-expanded', String(nextExpanded));
    });

    this.btnFullscreen.addEventListener('click', () => {
      void this.toggleFullscreen();
    });
  }

  private bindVideoEvents(): void {
    this.video.addEventListener('playing', () => {
      this.playerConnected = true;
      this.reconnectAttempts = 0;
      this.hideBanner();
      this.renderStatusPill();
    });

    this.video.addEventListener('waiting', () => {
      if (this.playerConnected) {
        this.showBanner('Buffering live HLS stream…');
      }
    });

    this.video.addEventListener('error', () => {
      this.playerConnected = false;
      this.showBanner('Video stream interrupted — reconnecting…');
      this.renderStatusPill();
      this.schedulePlayerReconnect();
    });
  }

  private connectPlayer(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    if (this.hls !== null) {
      this.hls.destroy();
      this.hls = null;
    }

    this.showBanner('Connecting to live HLS stream…');

    const preferNativeSafariHls =
      isAppleSafari() && this.video.canPlayType('application/vnd.apple.mpegurl') !== '';

    if (preferNativeSafariHls) {
      this.video.src = HLS_PLAYLIST_URL;
      void this.video.play().catch(() => {
        // Autoplay may wait for first gesture if browser policy restricts muted autoplay
      });
      return;
    }

    const HlsCtor = window.Hls;
    if (HlsCtor !== undefined && HlsCtor.isSupported()) {
      const hls = new HlsCtor({
        enableWorker: true,
        lowLatencyMode: false,
        liveSyncDurationCount: 2,
        liveMaxLatencyDurationCount: 5,
        backBufferLength: 65,
        maxBufferLength: 15,
        manifestLoadingMaxRetry: 12,
        manifestLoadingRetryDelay: 1000,
        levelLoadingMaxRetry: 12,
        fragLoadingMaxRetry: 12,
      });

      this.hls = hls;
      hls.attachMedia(this.video);
      hls.on(HlsCtor.Events.MEDIA_ATTACHED, () => {
        hls.loadSource(HLS_PLAYLIST_URL);
      });
      hls.on(HlsCtor.Events.MANIFEST_PARSED, () => {
        void this.video.play().catch(() => {
          this.showBanner('Tap the video to start live playback');
        });
      });
      hls.on(HlsCtor.Events.ERROR, (_evt, data) => {
        if (data.fatal !== true) {
          return;
        }
        if (data.type === HlsCtor.ErrorTypes.NETWORK_ERROR) {
          this.playerConnected = false;
          this.showBanner('Network stall — reconnecting to HLS stream…');
          this.renderStatusPill();
          this.schedulePlayerReconnect();
        } else if (data.type === HlsCtor.ErrorTypes.MEDIA_ERROR) {
          hls.recoverMediaError();
        } else {
          this.playerConnected = false;
          this.schedulePlayerReconnect();
        }
      });
      return;
    }

    if (this.video.canPlayType('application/vnd.apple.mpegurl') !== '') {
      this.video.src = HLS_PLAYLIST_URL;
      void this.video.play().catch(() => {
        this.showBanner('Tap the video to start live playback');
      });
      return;
    }

    this.showBanner('This browser does not support HLS video playback.');
  }

  private schedulePlayerReconnect(): void {
    if (this.reconnectTimer !== null) {
      return;
    }
    const delayMs = Math.min(15_000, 1000 * 2 ** Math.min(this.reconnectAttempts, 4));
    this.reconnectAttempts += 1;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connectPlayer();
    }, delayMs);
  }

  private seekReplay60s(): void {
    const range = getSeekableRange(this.video);
    if (range === null) {
      this.showBanner('DVR buffer still filling — try Replay 60s in a few seconds');
      return;
    }
    const targetTime = Math.max(range.start, range.end - 60);
    this.video.currentTime = targetTime;
    this.replayMode = true;
    this.btnReplay60.setAttribute('aria-pressed', 'true');
    this.btnReturnLive.setAttribute('aria-pressed', 'false');
    void this.video.play().catch(() => {
      // Ignore play rejection if user paused
    });
    this.renderStatusPill();
    this.updatePlaybackIndicators();
  }

  private returnToLive(): void {
    const range = getSeekableRange(this.video);
    if (this.hls !== null && this.hls.liveSyncPosition !== null) {
      this.video.currentTime = this.hls.liveSyncPosition;
    } else if (range !== null) {
      this.video.currentTime = Math.max(range.start, range.end - 1.5);
    }
    this.replayMode = false;
    this.btnReplay60.setAttribute('aria-pressed', 'false');
    this.btnReturnLive.setAttribute('aria-pressed', 'true');
    this.replayRibbon.hidden = true;
    void this.video.play().catch(() => {
      // Ignore play rejection
    });
    this.renderStatusPill();
    this.updatePlaybackIndicators();
  }

  private async toggleFullscreen(): Promise<void> {
    if (document.fullscreenElement !== null) {
      await document.exitFullscreen();
      return;
    }
    if (typeof this.playerShell.requestFullscreen === 'function') {
      try {
        await this.playerShell.requestFullscreen();
        return;
      } catch {
        // Fall through to video element / Safari fullscreen
      }
    }
    if (typeof this.video.requestFullscreen === 'function') {
      try {
        await this.video.requestFullscreen();
        return;
      } catch {
        // Fall through to iOS Safari API
      }
    }
    if (typeof this.video.webkitEnterFullscreen === 'function') {
      this.video.webkitEnterFullscreen();
    }
  }

  private connectTelemetrySse(): void {
    if (this.sseReconnectTimer !== null) {
      window.clearTimeout(this.sseReconnectTimer);
      this.sseReconnectTimer = null;
    }
    this.eventSource?.close();

    const source = new EventSource(TELEMETRY_SSE_URL);
    this.eventSource = source;

    source.addEventListener('open', () => {
      this.sseConnected = true;
      this.renderStatusPill();
    });

    source.addEventListener('telemetry', (event) => {
      if (!(event instanceof MessageEvent) || typeof event.data !== 'string') {
        return;
      }
      try {
        const parsed = JSON.parse(event.data) as TelemetryPayload;
        this.applyTelemetry(parsed);
      } catch {
        // Ignore malformed SSE frame
      }
    });

    source.addEventListener('error', () => {
      this.sseConnected = false;
      this.renderStatusPill();
      source.close();
      this.sseReconnectTimer = window.setTimeout(() => {
        this.sseReconnectTimer = null;
        this.connectTelemetrySse();
      }, 3000);
    });
  }

  private applyTelemetry(data: TelemetryPayload): void {
    this.latestTelemetry = data;
    this.sseConnected = true;

    this.brandHostname.textContent = data.hostname;
    this.metricEps.textContent = data.eventsPerSec.toFixed(1);
    this.metricRollingTotal.textContent = `${data.rolling60sTotal.toLocaleString()} events (60s window)`;
    this.metricLag.textContent =
      data.kinesisLagMs !== null ? String(Math.round(data.kinesisLagMs)) : '—';
    this.metricShards.textContent = `${data.activeShards} active shard${data.activeShards === 1 ? '' : 's'} · ${data.streamName}`;

    if (data.isIdle || data.lastEventUtcIso === null) {
      this.metricLastEvent.textContent = 'Idle — waiting for traffic';
    } else {
      this.metricLastEvent.textContent = formatUtcTime(data.lastEventUtcIso);
    }

    const sb = data.statusBreakdown;
    this.metricStatusCodes.textContent = `2xx: ${sb.s2xx} · 3xx: ${sb.s3xx} · 4xx: ${sb.s4xx} · 5xx: ${sb.s5xx}`;

    this.metricRenderer.textContent =
      `Forwarded: ${data.rendererForwarded.toLocaleString()} · Shed: ${data.rendererDroppedOverload} · Queue: ${data.rendererQueueDepth}`;

    this.renderRecentEvents(data.recentEvents);
    this.renderStatusPill();
    this.updatePlaybackIndicators();
  }

  private renderRecentEvents(events: readonly RecentEventPayload[]): void {
    // Strictly build DOM nodes with textContent (zero innerHTML sinks)
    this.recentList.replaceChildren();
    if (events.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'recent-empty';
      empty.textContent = 'Idle — waiting for live HTTP requests…';
      this.recentList.appendChild(empty);
      return;
    }

    for (const ev of events) {
      const li = document.createElement('li');
      li.className = 'recent-item';

      const codeSpan = document.createElement('span');
      codeSpan.className = `recent-code ${statusCodeClass(ev.statusCode)}`;
      codeSpan.textContent = ev.statusCode !== null ? String(ev.statusCode) : '---';

      const clientSpan = document.createElement('span');
      clientSpan.className = 'recent-cell recent-client';
      clientSpan.textContent = ev.clientDisplay;

      const vhostSpan = document.createElement('span');
      vhostSpan.className = 'recent-cell recent-vhost';
      vhostSpan.textContent = ev.httpHost ?? ev.destinationHostname ?? '—';

      const pathSpan = document.createElement('span');
      pathSpan.className = 'recent-cell recent-path';
      const methodPrefix = ev.httpMethod !== null ? `${ev.httpMethod} ` : '';
      const querySuffix =
        ev.queryParamsSanitized !== null && ev.queryParamsSanitized.length > 0
          ? `?${ev.queryParamsSanitized}`
          : '';
      pathSpan.textContent = `${methodPrefix}${ev.urlPath}${querySuffix}`;

      const bytesSpan = document.createElement('span');
      bytesSpan.className = 'recent-cell recent-bytes';
      bytesSpan.textContent = formatBytes(ev.responseBytes);

      li.append(codeSpan, clientSpan, vhostSpan, pathSpan, bytesSpan);
      this.recentList.appendChild(li);
    }
  }

  private updatePlaybackIndicators(): void {
    const range = getSeekableRange(this.video);
    const serverHlsSec = this.latestTelemetry?.hlsDvrDurationSec ?? 0;
    const serverAgeSec =
      this.latestTelemetry?.newestHlsAgeMs !== null && this.latestTelemetry !== null
        ? this.latestTelemetry.newestHlsAgeMs / 1000
        : 0;

    if (range !== null) {
      const dvrSpan = Math.max(serverHlsSec, range.end - range.start);
      const behindLive = Math.max(0, range.end - this.video.currentTime);
      const estLatency =
        this.hls !== null && Number.isFinite(this.hls.latency) && this.hls.latency > 0
          ? this.hls.latency + serverAgeSec
          : behindLive + serverAgeSec;

      if (this.replayMode && behindLive < 2.5) {
        // Playback naturally caught back up to the live edge
        this.replayMode = false;
        this.btnReplay60.setAttribute('aria-pressed', 'false');
        this.btnReturnLive.setAttribute('aria-pressed', 'true');
        this.renderStatusPill();
      }

      this.metricLatency.textContent = estLatency.toFixed(1);
      const modeLabel = this.replayMode ? `Replay (-${behindLive.toFixed(0)}s)` : 'Live edge';
      this.metricDvr.textContent = `${Math.round(dvrSpan)}s DVR · ${modeLabel}`;

      if (this.replayMode) {
        this.replayRibbon.hidden = false;
        this.replayRibbonText.textContent = `REPLAYING 60s DVR · -${behindLive.toFixed(1)}s behind live`;
      } else {
        this.replayRibbon.hidden = true;
      }
      return;
    }

    this.metricLatency.textContent = '—';
    this.metricDvr.textContent = `${Math.round(serverHlsSec)}s DVR · ${
      this.playerConnected ? 'connected' : 'connecting'
    }`;
    this.replayRibbon.hidden = true;
  }

  private renderStatusPill(): void {
    let label = 'STARTING';
    let cssClass = 'status-starting';

    if (this.replayMode) {
      label = 'REPLAYING 60s';
      cssClass = 'status-replay';
    } else if (!this.sseConnected && !this.playerConnected) {
      label = 'RECONNECTING';
      cssClass = 'status-error';
    } else if (this.latestTelemetry !== null) {
      if (this.latestTelemetry.streamState === 'live') {
        label = 'LIVE';
        cssClass = 'status-live';
      } else if (this.latestTelemetry.streamState === 'idle') {
        label = 'IDLE';
        cssClass = 'status-idle';
      } else if (this.latestTelemetry.streamState === 'degraded') {
        label = 'DEGRADED';
        cssClass = 'status-error';
      } else {
        label = 'STARTING';
        cssClass = 'status-starting';
      }
    } else if (this.playerConnected) {
      label = 'LIVE';
      cssClass = 'status-live';
    }

    this.statusPill.textContent = label;
    this.statusPill.className = `status-pill ${cssClass}`;

    if (label !== this.lastAnnouncedState) {
      this.lastAnnouncedState = label;
      this.srStatus.textContent = `Stream status: ${label}`;
    }
  }

  private showBanner(text: string): void {
    this.stageBannerText.textContent = text;
    this.stageBanner.hidden = false;
  }

  private hideBanner(): void {
    this.stageBanner.hidden = true;
  }
}

window.addEventListener('DOMContentLoaded', () => {
  const app = new LogstalgiaWebApp();
  app.start();
});
