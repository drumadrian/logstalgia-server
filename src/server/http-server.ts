import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, resolve, sep } from 'node:path';
import type { ConsumerTelemetrySnapshot } from '../kinesis/consumer.js';
import {
  inspectHlsDirectory,
  type HealthCheckReport,
  type HealthMonitor,
  type HlsDirectoryStats,
} from '../renderer/health.js';
import type { RendererTelemetrySnapshot } from '../renderer/logstalgia-bridge.js';
import type { PublicSafeEvent } from '../schema/canonical-event.js';
import type { CoordinatorTelemetrySnapshot } from '../window/event-window.js';

export type StreamUiState = 'live' | 'idle' | 'starting' | 'degraded';

export interface LiveTelemetryPayload {
  readonly serverTimeUtcIso: string;
  readonly hostname: string;
  readonly streamName: string;
  readonly streamState: StreamUiState;
  readonly healthy: boolean;
  readonly eventsPerSec: number;
  readonly rolling60sTotal: number;
  readonly totalResponseBytes: number;
  readonly statusBreakdown: CoordinatorTelemetrySnapshot['window']['statusBreakdown'];
  readonly kinesisLagMs: number | null;
  readonly activeShards: number;
  readonly lastEventUtcIso: string | null;
  readonly idleDurationMs: number;
  readonly isIdle: boolean;
  readonly lateEventsCount: number;
  readonly duplicateEventsCount: number;
  readonly expiredOnArrivalCount: number;
  readonly rendererForwarded: number;
  readonly rendererDroppedOverload: number;
  readonly rendererQueueDepth: number;
  readonly logstalgiaPid: number | null;
  readonly ffmpegPid: number | null;
  readonly hlsSegmentCount: number;
  readonly hlsDvrDurationSec: number;
  readonly newestHlsAgeMs: number | null;
  readonly recentEvents: readonly PublicSafeEvent[];
}

export interface LogstalgiaHttpServerOptions {
  readonly host: string;
  readonly port: number;
  readonly hostname: string;
  readonly webRootDir: string;
  readonly hlsOutputDir: string;
  readonly healthMonitor: HealthMonitor;
  readonly getConsumerTelemetry: () => ConsumerTelemetrySnapshot;
  readonly getCoordinatorTelemetry: () => CoordinatorTelemetrySnapshot;
  readonly getRendererTelemetry: () => RendererTelemetrySnapshot;
  readonly getRecentEvents: () => readonly PublicSafeEvent[];
  readonly sseIntervalMs?: number;
  readonly idleThresholdMs?: number;
  readonly nowFn?: () => number;
}

const CONTENT_TYPES: Readonly<Record<string, string>> = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.map': 'application/json; charset=utf-8',
  '.m3u8': 'application/vnd.apple.mpegurl; charset=utf-8',
  '.m4s': 'video/iso.segment',
  '.mp4': 'video/mp4',
});

const STRICT_CSP_HEADER = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "media-src 'self' blob:",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

function resolveSafePath(rootDir: string, relativePath: string): string | null {
  if (relativePath.includes('\0')) {
    return null;
  }
  const normalizedRoot = resolve(rootDir);
  const cleaned = relativePath.replace(/^\/+/, '');
  const fullPath = resolve(normalizedRoot, cleaned);
  if (fullPath !== normalizedRoot && !fullPath.startsWith(`${normalizedRoot}${sep}`)) {
    return null;
  }
  return fullPath;
}

function applyCommonSecurityHeaders(res: ServerResponse, isHtml = false): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  if (isHtml) {
    res.setHeader('Content-Security-Policy', STRICT_CSP_HEADER);
  }
}

function formatPrometheusMetrics(
  consumer: ConsumerTelemetrySnapshot,
  coordinator: CoordinatorTelemetrySnapshot,
  renderer: RendererTelemetrySnapshot,
  hls: HlsDirectoryStats,
  health: HealthCheckReport,
): string {
  const mem = process.memoryUsage();
  const lines = [
    '# HELP logstalgia_service_healthy Overall service health (1=healthy, 0=unhealthy)',
    '# TYPE logstalgia_service_healthy gauge',
    `logstalgia_service_healthy ${health.ok ? 1 : 0}`,
    '# HELP logstalgia_window_events Current event count inside the 60-second rolling window',
    '# TYPE logstalgia_window_events gauge',
    `logstalgia_window_events ${coordinator.window.eventCount}`,
    '# HELP logstalgia_window_events_per_sec Rolling 60-second average events per second',
    '# TYPE logstalgia_window_events_per_sec gauge',
    `logstalgia_window_events_per_sec ${coordinator.window.eventsPerSec}`,
    '# HELP logstalgia_ingested_events_total Total unique events admitted to Layer 2',
    '# TYPE logstalgia_ingested_events_total counter',
    `logstalgia_ingested_events_total ${coordinator.ingestedCount}`,
    '# HELP logstalgia_duplicate_events_total Total duplicate events suppressed',
    '# TYPE logstalgia_duplicate_events_total counter',
    `logstalgia_duplicate_events_total ${coordinator.duplicateEventsCount}`,
    '# HELP logstalgia_late_events_total Total late-arriving events clamped to live clock',
    '# TYPE logstalgia_late_events_total counter',
    `logstalgia_late_events_total ${coordinator.lateEventsCount}`,
    '# HELP logstalgia_expired_on_arrival_total Total events older than 60s on arrival',
    '# TYPE logstalgia_expired_on_arrival_total counter',
    `logstalgia_expired_on_arrival_total ${coordinator.expiredOnArrivalCount}`,
    '# HELP logstalgia_kinesis_lag_ms Maximum MillisBehindLatest across active shards',
    '# TYPE logstalgia_kinesis_lag_ms gauge',
    `logstalgia_kinesis_lag_ms ${consumer.maxMillisBehindLatest ?? -1}`,
    '# HELP logstalgia_kinesis_active_shards Active polling Kinesis shards',
    '# TYPE logstalgia_kinesis_active_shards gauge',
    `logstalgia_kinesis_active_shards ${consumer.activeShardCount}`,
    '# HELP logstalgia_renderer_forwarded_total Total formatted lines written to Logstalgia stdin',
    '# TYPE logstalgia_renderer_forwarded_total counter',
    `logstalgia_renderer_forwarded_total ${renderer.forwardedCount}`,
    '# HELP logstalgia_renderer_dropped_visual_overload_total Visual lines shed under stdin backpressure',
    '# TYPE logstalgia_renderer_dropped_visual_overload_total counter',
    `logstalgia_renderer_dropped_visual_overload_total ${renderer.droppedVisualOverloadCount}`,
    '# HELP logstalgia_renderer_queue_depth Current queued visual lines waiting for stdin drain',
    '# TYPE logstalgia_renderer_queue_depth gauge',
    `logstalgia_renderer_queue_depth ${renderer.queueDepth}`,
    '# HELP logstalgia_hls_segments Number of segments in rolling HLS DVR playlist',
    '# TYPE logstalgia_hls_segments gauge',
    `logstalgia_hls_segments ${hls.segmentCount}`,
    '# HELP logstalgia_hls_dvr_duration_seconds Total duration of rolling HLS DVR playlist',
    '# TYPE logstalgia_hls_dvr_duration_seconds gauge',
    `logstalgia_hls_dvr_duration_seconds ${hls.playlistDurationSec}`,
    '# HELP logstalgia_hls_newest_artifact_age_ms Age of newest HLS playlist or segment in ms',
    '# TYPE logstalgia_hls_newest_artifact_age_ms gauge',
    `logstalgia_hls_newest_artifact_age_ms ${hls.newestArtifactAgeMs ?? -1}`,
    '# HELP logstalgia_process_rss_bytes Node.js ingestion server resident set size in bytes',
    '# TYPE logstalgia_process_rss_bytes gauge',
    `logstalgia_process_rss_bytes ${mem.rss}`,
    '# HELP logstalgia_process_heap_used_bytes Node.js V8 heap used in bytes',
    '# TYPE logstalgia_process_heap_used_bytes gauge',
    `logstalgia_process_heap_used_bytes ${mem.heapUsed}`,
  ];
  return `${lines.join('\n')}\n`;
}

/**
 * Minimal loopback HTTP + SSE server serving `/healthz`, `/metrics`,
 * `/api/telemetry/stream`, local dev `/hls/`, and static SPA assets (`dist/web/`).
 */
export class LogstalgiaHttpServer {
  private readonly opts: LogstalgiaHttpServerOptions;
  private readonly sseIntervalMs: number;
  private readonly idleThresholdMs: number;
  private readonly nowFn: () => number;

  private server: Server | null = null;
  private sseTimer: NodeJS.Timeout | null = null;
  private readonly sseClients = new Set<ServerResponse>();
  private boundPort = 0;

  public constructor(options: LogstalgiaHttpServerOptions) {
    this.opts = options;
    this.sseIntervalMs = Math.max(250, options.sseIntervalMs ?? 1000);
    this.idleThresholdMs = Math.max(1000, options.idleThresholdMs ?? 5000);
    this.nowFn = options.nowFn ?? Date.now;
  }

  public get port(): number {
    return this.boundPort;
  }

  public get sseClientCount(): number {
    return this.sseClients.size;
  }

  public async start(): Promise<void> {
    if (this.server !== null) {
      return;
    }

    const server = createServer((req, res) => {
      void this.handleRequest(req, res).catch((err: unknown) => {
        if (!res.headersSent) {
          applyCommonSecurityHeaders(res);
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(
            JSON.stringify({
              error: 'internal_server_error',
              message: err instanceof Error ? err.message : String(err),
            }),
          );
        } else if (!res.writableEnded) {
          res.end();
        }
      });
    });

    await new Promise<void>((resolveStart, rejectStart) => {
      server.once('error', rejectStart);
      server.listen(this.opts.port, this.opts.host, () => {
        server.off('error', rejectStart);
        resolveStart();
      });
    });

    const addr = server.address() as AddressInfo | null;
    this.boundPort = addr?.port ?? this.opts.port;
    this.server = server;

    this.sseTimer = setInterval(() => {
      void this.broadcastTelemetry();
    }, this.sseIntervalMs);
    this.sseTimer.unref();
  }

  public async stop(): Promise<void> {
    if (this.sseTimer !== null) {
      clearInterval(this.sseTimer);
      this.sseTimer = null;
    }

    for (const client of this.sseClients) {
      try {
        client.end();
      } catch {
        // Ignore already-closed client sockets
      }
    }
    this.sseClients.clear();

    const server = this.server;
    this.server = null;
    if (server === null) {
      return;
    }

    await new Promise<void>((resolveStop) => {
      server.close(() => {
        resolveStop();
      });
    });
  }

  public async buildTelemetryPayload(): Promise<LiveTelemetryPayload> {
    const nowMs = this.nowFn();
    const consumer = this.opts.getConsumerTelemetry();
    const coordinator = this.opts.getCoordinatorTelemetry();
    const renderer = this.opts.getRendererTelemetry();
    const health = await this.opts.healthMonitor.check();
    const hls = health.hls;

    const isIdle =
      coordinator.window.eventCount === 0 &&
      (consumer.lastEventTimestampMs === null || consumer.idleDurationMs >= this.idleThresholdMs);

    let streamState: StreamUiState;
    if (!renderer.running || !hls.playlistExists) {
      streamState = renderer.desiredRunning && renderer.restartsCount === 0 ? 'starting' : 'degraded';
    } else if (!health.ok) {
      streamState = 'degraded';
    } else if (isIdle) {
      streamState = 'idle';
    } else {
      streamState = 'live';
    }

    return {
      serverTimeUtcIso: new Date(nowMs).toISOString(),
      hostname: this.opts.hostname,
      streamName: consumer.streamName,
      streamState,
      healthy: health.ok,
      eventsPerSec: coordinator.window.eventsPerSec,
      rolling60sTotal: coordinator.window.eventCount,
      totalResponseBytes: coordinator.window.totalResponseBytes,
      statusBreakdown: coordinator.window.statusBreakdown,
      kinesisLagMs: consumer.maxMillisBehindLatest,
      activeShards: consumer.activeShardCount,
      lastEventUtcIso:
        consumer.lastEventTimestampMs !== null
          ? new Date(consumer.lastEventTimestampMs).toISOString()
          : null,
      idleDurationMs: consumer.idleDurationMs,
      isIdle,
      lateEventsCount: coordinator.lateEventsCount,
      duplicateEventsCount: coordinator.duplicateEventsCount,
      expiredOnArrivalCount: coordinator.expiredOnArrivalCount,
      rendererForwarded: renderer.forwardedCount,
      rendererDroppedOverload: renderer.droppedVisualOverloadCount,
      rendererQueueDepth: renderer.queueDepth,
      logstalgiaPid: renderer.logstalgiaPid,
      ffmpegPid: renderer.ffmpegPid,
      hlsSegmentCount: hls.segmentCount,
      hlsDvrDurationSec: hls.playlistDurationSec,
      newestHlsAgeMs: hls.newestArtifactAgeMs,
      recentEvents: this.opts.getRecentEvents(),
    };
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      applyCommonSecurityHeaders(res);
      res.writeHead(405, {
        'Content-Type': 'application/json; charset=utf-8',
        Allow: 'GET, HEAD',
      });
      res.end(JSON.stringify({ error: 'method_not_allowed' }));
      return;
    }

    const parsedUrl = new URL(req.url ?? '/', `http://${this.opts.host}:${this.boundPort || 3080}`);
    const pathname = decodeURIComponent(parsedUrl.pathname);

    if (pathname === '/healthz') {
      await this.handleHealthz(res, method);
      return;
    }

    if (pathname === '/metrics') {
      await this.handleMetrics(req, res, parsedUrl, method);
      return;
    }

    if (pathname === '/api/telemetry/stream') {
      await this.handleTelemetrySse(req, res);
      return;
    }

    if (pathname === '/api/telemetry') {
      const payload = await this.buildTelemetryPayload();
      this.sendJson(res, 200, payload, method);
      return;
    }

    if (pathname.startsWith('/hls/')) {
      const relative = pathname.slice('/hls/'.length);
      await this.serveHlsAsset(res, relative, method);
      return;
    }

    await this.serveStaticAsset(res, pathname, method);
  }

  private async handleHealthz(res: ServerResponse, method: string): Promise<void> {
    const report = await this.opts.healthMonitor.check();
    this.sendJson(res, report.ok ? 200 : 503, report, method);
  }

  private async handleMetrics(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    method: string,
  ): Promise<void> {
    const consumer = this.opts.getConsumerTelemetry();
    const coordinator = this.opts.getCoordinatorTelemetry();
    const renderer = this.opts.getRendererTelemetry();
    const health = await this.opts.healthMonitor.check();
    const hls = await inspectHlsDirectory(this.opts.hlsOutputDir, this.nowFn());

    const accept = req.headers.accept ?? '';
    const wantsPrometheus =
      url.searchParams.get('format') === 'prometheus' ||
      (accept.includes('text/plain') && !accept.includes('application/json'));

    if (wantsPrometheus) {
      const body = formatPrometheusMetrics(consumer, coordinator, renderer, hls, health);
      applyCommonSecurityHeaders(res);
      res.writeHead(200, {
        'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(method === 'HEAD' ? undefined : body);
      return;
    }

    const mem = process.memoryUsage();
    this.sendJson(
      res,
      200,
      {
        checkedAtUtcIso: new Date(this.nowFn()).toISOString(),
        healthy: health.ok,
        process: {
          pid: process.pid,
          uptimeSec: Math.round(process.uptime() * 10) / 10,
          rssMb: Math.round((mem.rss / (1024 * 1024)) * 100) / 100,
          heapUsedMb: Math.round((mem.heapUsed / (1024 * 1024)) * 100) / 100,
          heapTotalMb: Math.round((mem.heapTotal / (1024 * 1024)) * 100) / 100,
        },
        kinesis: consumer,
        window: coordinator,
        renderer,
        hls,
        sseClients: this.sseClients.size,
      },
      method,
    );
  }

  private async handleTelemetrySse(req: IncomingMessage, res: ServerResponse): Promise<void> {
    applyCommonSecurityHeaders(res);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    this.sseClients.add(res);
    req.once('close', () => {
      this.sseClients.delete(res);
    });

    res.write('retry: 3000\n\n');
    const initial = await this.buildTelemetryPayload();
    if (!res.writableEnded) {
      res.write(`event: telemetry\ndata: ${JSON.stringify(initial)}\n\n`);
    }
  }

  private async broadcastTelemetry(): Promise<void> {
    if (this.sseClients.size === 0) {
      return;
    }
    const payload = await this.buildTelemetryPayload();
    const frame = `event: telemetry\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of this.sseClients) {
      if (client.writableEnded || client.destroyed) {
        this.sseClients.delete(client);
        continue;
      }
      client.write(frame);
    }
  }

  private async serveHlsAsset(
    res: ServerResponse,
    relativePath: string,
    method: string,
  ): Promise<void> {
    if (relativePath.includes('/') || relativePath.includes('\\') || relativePath.length === 0) {
      this.sendNotFound(res);
      return;
    }

    const ext = extname(relativePath).toLowerCase();
    if (ext !== '.m3u8' && ext !== '.m4s' && ext !== '.mp4') {
      this.sendNotFound(res);
      return;
    }

    const fullPath = resolveSafePath(this.opts.hlsOutputDir, relativePath);
    if (fullPath === null) {
      this.sendNotFound(res);
      return;
    }

    const cacheControl =
      ext === '.m3u8' ? 'no-store' : 'public, max-age=120, immutable';
    await this.streamFile(res, fullPath, ext, cacheControl, method, false);
  }

  private async serveStaticAsset(
    res: ServerResponse,
    pathname: string,
    method: string,
  ): Promise<void> {
    const targetRel = pathname === '/' ? 'index.html' : pathname.slice(1);
    const fullPath = resolveSafePath(this.opts.webRootDir, targetRel);
    if (fullPath === null) {
      this.sendNotFound(res);
      return;
    }

    const ext = extname(fullPath).toLowerCase();
    const isHtml = ext === '.html';
    const cacheControl = isHtml
      ? 'no-cache'
      : targetRel.startsWith('vendor/')
        ? 'public, max-age=3600'
        : 'public, max-age=300';

    await this.streamFile(res, fullPath, ext, cacheControl, method, isHtml);
  }

  private async streamFile(
    res: ServerResponse,
    fullPath: string,
    ext: string,
    cacheControl: string,
    method: string,
    isHtml: boolean,
  ): Promise<void> {
    let fileStat;
    try {
      fileStat = await stat(fullPath);
      if (!fileStat.isFile()) {
        this.sendNotFound(res);
        return;
      }
    } catch {
      this.sendNotFound(res);
      return;
    }

    const contentType = CONTENT_TYPES[ext] ?? 'application/octet-stream';
    applyCommonSecurityHeaders(res, isHtml);
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': fileStat.size,
      'Cache-Control': cacheControl,
      'Last-Modified': fileStat.mtime.toUTCString(),
    });

    if (method === 'HEAD') {
      res.end();
      return;
    }

    const stream = createReadStream(fullPath);
    stream.on('error', () => {
      if (!res.writableEnded) {
        res.end();
      }
    });
    stream.pipe(res);
  }

  private sendJson(
    res: ServerResponse,
    statusCode: number,
    payload: unknown,
    method: string,
  ): void {
    const body = `${JSON.stringify(payload)}\n`;
    applyCommonSecurityHeaders(res);
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body, 'utf8'),
      'Cache-Control': 'no-store',
    });
    res.end(method === 'HEAD' ? undefined : body);
  }

  private sendNotFound(res: ServerResponse): void {
    applyCommonSecurityHeaders(res);
    res.writeHead(404, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify({ error: 'not_found' }));
  }
}
