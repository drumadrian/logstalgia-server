import { resolve } from 'node:path';
import { loadConfig, type AppConfig } from '../config/env.js';
import { FileCheckpointStore } from '../kinesis/checkpoint-store.js';
import { KinesisConsumer } from '../kinesis/consumer.js';
import { MockKinesisStream } from '../kinesis/mock-stream.js';
import { AwsKinesisClientAdapter, type KinesisApiClient } from '../kinesis/shard-manager.js';
import { HealthMonitor } from '../renderer/health.js';
import { LogstalgiaBridge } from '../renderer/logstalgia-bridge.js';
import type { PublicSafeEvent } from '../schema/canonical-event.js';
import { formatLogstalgiaLine, toPublicSafeEvent } from '../schema/sanitizer.js';
import { RollingWindowCoordinator } from '../window/event-window.js';
import { TimeBucketRingWindow } from '../window/time-bucket-window.js';
import { LogstalgiaHttpServer } from './http-server.js';

export interface MockFeederConfig {
  readonly ratePerSec: number;
  readonly activeSeconds: number;
  readonly idleSeconds: number;
  readonly seed: number;
}

export interface ServerAppOptions {
  readonly config: AppConfig;
  readonly webRootDir?: string;
  readonly useXvfbRun?: boolean;
  readonly disableRenderer?: boolean;
  readonly mockFeeder?: MockFeederConfig | null;
  readonly onLog?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

const DEMO_HOSTNAMES: readonly (string | null)[] = Object.freeze([
  'student-laptop-01.erau.edu',
  'student-laptop-02.erau.edu',
  'student-laptop-03.erau.edu',
  'lab-workstation-04.campus.local',
  'lab-workstation-07.campus.local',
  'hpc-node-02.erau.edu',
  'faculty-mbp.erau.edu',
  'classroom-demo-01.erau.edu',
  'mobile-client-09.wifi.erau.edu',
  'research-desktop.math.erau.edu',
  null,
  null,
]);

const DEMO_DEST_HOSTS: readonly string[] = Object.freeze([
  'logstalgia.adriandrummond.com',
  'logstalgia.adriandrummond.com',
  'api.logstalgia.adriandrummond.com',
  'cdn.logstalgia.adriandrummond.com',
]);

const DEMO_PATHS: readonly string[] = Object.freeze([
  '/',
  '/index.html',
  '/api/v1/health',
  '/api/v1/telemetry/stream',
  '/api/v1/events',
  '/api/v1/search',
  '/hls/stream.m3u8',
  '/hls/seg_0001.m4s',
  '/assets/app.js',
  '/assets/styles.css',
  '/images/hero.webp',
  '/docs/architecture',
  '/login',
  '/api/v1/metrics',
]);

const DEMO_QUERIES: readonly (string | null)[] = Object.freeze([
  null,
  null,
  'course=MA553&demo=live',
  'page=2&sort=latency',
  'window=60s&format=hls',
]);

function makePrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pickDemoStatus(r: number): number {
  if (r < 0.78) return 200;
  if (r < 0.85) return 204;
  if (r < 0.90) return 304;
  if (r < 0.95) return 404;
  if (r < 0.97) return 429;
  if (r < 0.99) return 500;
  return 503;
}

/**
 * Full `logstalgia-server` runtime orchestrating:
 * Layer 1 (Kinesis Consumer + Atomic Checkpoints)
 * -> Layer 2 (60s TimeBucketRingWindow + Dedup + Cross-Shard Watermark)
 * -> Layer 3 (Single Shared Logstalgia + FFmpeg CMAF/fMP4 HLS Bridge)
 * -> Layer 4 (Loopback HTTP/SSE + SPA Server + Health Probes)
 */
export class LogstalgiaServerApp {
  public readonly config: AppConfig;
  public readonly mockStream: MockKinesisStream | null;
  public readonly coordinator: RollingWindowCoordinator;
  public readonly consumer: KinesisConsumer;
  public readonly renderer: LogstalgiaBridge;
  public readonly healthMonitor: HealthMonitor;
  public readonly httpServer: LogstalgiaHttpServer;

  private readonly kinesisClient: KinesisApiClient;
  private readonly disableRenderer: boolean;
  private readonly mockFeederConfig: MockFeederConfig | null;
  private readonly onLog: (level: 'info' | 'warn' | 'error', message: string) => void;
  private readonly recentEvents: PublicSafeEvent[] = [];
  private readonly maxRecentEvents = 12;

  private watermarkTimer: NodeJS.Timeout | null = null;
  private mockFeederTimer: NodeJS.Timeout | null = null;
  private started = false;

  public constructor(options: ServerAppOptions) {
    this.config = options.config;
    this.disableRenderer = options.disableRenderer ?? false;
    this.mockFeederConfig = options.mockFeeder ?? null;
    this.onLog =
      options.onLog ??
      ((level, message): void => {
        process.stderr.write(`[${new Date().toISOString()}] [${level.toUpperCase()}] ${message}\n`);
      });

    if (this.config.useMockKinesis) {
      this.mockStream = new MockKinesisStream({
        streamName: this.config.streamName,
        region: this.config.awsRegion,
        initialShardCount: 2,
      });
      this.kinesisClient = this.mockStream;
    } else {
      this.mockStream = null;
      this.kinesisClient = new AwsKinesisClientAdapter(this.config.awsRegion);
    }

    const checkpointStore = new FileCheckpointStore(this.config.checkpointPath);

    this.renderer = new LogstalgiaBridge({
      logstalgiaBin: this.config.logstalgiaBin,
      width: this.config.logstalgiaWidth,
      height: this.config.logstalgiaHeight,
      fps: this.config.logstalgiaFps,
      hlsOutputDir: this.config.hlsOutputDir,
      hlsSegmentSeconds: this.config.hlsSegmentSeconds,
      hlsPlaylistSegments: this.config.hlsPlaylistSegments,
      captureMode:
        options.useXvfbRun === true ? 'ppm-xvfb-run' : this.config.captureMode,
      x11Display: this.config.x11Display,
      lpNumThreads: this.config.lpNumThreads,
      ffmpegThreads: this.config.ffmpegThreads,
      onLog: this.onLog,
    });

    this.coordinator = new RollingWindowCoordinator({
      store: new TimeBucketRingWindow({
        windowDurationMs: this.config.windowDurationMs,
        bucketWidthMs: 100,
      }),
      reorderWatermarkMs: this.config.reorderWatermarkMs,
      onReady: (ready) => {
        const line = formatLogstalgiaLine(ready.event, {
          privacyMasking: this.config.privacyMasking,
          stripQuery: this.config.sanitizeStripQuery,
          ipPrivacyMode: this.config.ipPrivacyMode,
          ipHmacSecret: this.config.ipHmacSecret,
          renderTimestampMs: ready.renderTimestampMs,
        });
        this.renderer.enqueue(line);
      },
    });

    this.consumer = new KinesisConsumer({
      client: this.kinesisClient,
      checkpointStore,
      streamName: this.config.streamName,
      recordFormat: this.config.ingestRecordFormat,
      privacyMasking: this.config.privacyMasking,
      stripQuery: this.config.sanitizeStripQuery,
      cloudFrontFields: this.config.cloudFrontTsvFields,
      initialPosition: this.config.initialPosition,
      pollIntervalMs: this.config.pollIntervalMs,
      shardDiscoveryIntervalMs: this.config.shardDiscoveryIntervalMs,
      onEvents: (events) => {
        const nowMs = Date.now();
        for (const ev of events) {
          const outcome = this.coordinator.ingest(ev, nowMs);
          if (outcome.status !== 'duplicate' && outcome.status !== 'expired_on_arrival') {
            this.pushRecentEvent(
              toPublicSafeEvent(ev, {
                privacyMasking: this.config.privacyMasking,
                ipPrivacyMode: this.config.ipPrivacyMode,
                ipHmacSecret: this.config.ipHmacSecret,
              }),
            );
          }
        }
      },
      onError: (err, ctx) => {
        this.onLog('warn', `Kinesis consumer (${ctx}): ${err.message}`);
      },
    });

    this.healthMonitor = new HealthMonitor({
      hlsOutputDir: this.config.hlsOutputDir,
      getConsumerTelemetry: () => this.consumer.getTelemetry(),
      getRendererTelemetry: () => this.renderer.getTelemetry(),
      maxConsumerHeartbeatAgeMs: Math.max(15_000, this.config.pollIntervalMs * 5),
      maxHlsFreshnessMs: 5_000,
    });

    const webRootDir = options.webRootDir ?? resolve(process.cwd(), 'dist/web');
    this.httpServer = new LogstalgiaHttpServer({
      host: this.config.httpHost,
      port: this.config.httpPort,
      hostname: this.config.hostname,
      webRootDir,
      hlsOutputDir: this.config.hlsOutputDir,
      healthMonitor: this.healthMonitor,
      getConsumerTelemetry: () => this.consumer.getTelemetry(),
      getCoordinatorTelemetry: () => this.coordinator.getTelemetry(Date.now()),
      getRendererTelemetry: () => this.renderer.getTelemetry(),
      getRecentEvents: () => [...this.recentEvents],
    });
  }

  public async start(): Promise<void> {
    if (this.started) {
      return;
    }
    this.started = true;

    if (!this.disableRenderer) {
      await this.renderer.start();
    }

    await this.consumer.start();
    await this.httpServer.start();

    this.watermarkTimer = setInterval(() => {
      this.coordinator.advance(Date.now());
    }, 100);
    this.watermarkTimer.unref();

    if (this.mockStream !== null && this.mockFeederConfig !== null && this.mockFeederConfig.ratePerSec > 0) {
      this.startMockFeeder(this.mockStream, this.mockFeederConfig);
    }

    this.onLog(
      'info',
      `logstalgia-server listening on http://${this.config.httpHost}:${this.httpServer.port} ` +
        `(mode=${this.config.useMockKinesis ? 'mock-kinesis' : 'aws-kinesis'}, stream=${this.config.streamName}, ` +
        `privacy=${this.config.privacyMasking}, hls=${this.config.hlsOutputDir})`,
    );
  }

  public async stop(): Promise<void> {
    if (!this.started) {
      return;
    }
    this.started = false;

    if (this.mockFeederTimer !== null) {
      clearInterval(this.mockFeederTimer);
      this.mockFeederTimer = null;
    }
    if (this.watermarkTimer !== null) {
      clearInterval(this.watermarkTimer);
      this.watermarkTimer = null;
    }

    await this.consumer.stop();
    if (!this.disableRenderer) {
      await this.renderer.stop();
    }
    await this.httpServer.stop();
    this.kinesisClient.close?.();
    this.onLog('info', 'logstalgia-server stopped cleanly');
  }

  private pushRecentEvent(event: PublicSafeEvent): void {
    this.recentEvents.unshift(event);
    if (this.recentEvents.length > this.maxRecentEvents) {
      this.recentEvents.length = this.maxRecentEvents;
    }
  }

  private startMockFeeder(stream: MockKinesisStream, cfg: MockFeederConfig): void {
    const rng = makePrng(cfg.seed);
    const startMs = Date.now();
    const activeMs = cfg.activeSeconds * 1000;
    const cycleMs = (cfg.activeSeconds + cfg.idleSeconds) * 1000;
    const tickMs = 100;
    let seq = 0;
    let emittedInActiveWindow = 0;
    let lastCycleIndex = -1;

    this.mockFeederTimer = setInterval(() => {
      const elapsedMs = Date.now() - startMs;
      const inCycleMs = cycleMs > 0 ? elapsedMs % cycleMs : elapsedMs;
      const cycleIndex = cycleMs > 0 ? Math.floor(elapsedMs / cycleMs) : 0;

      if (cycleIndex !== lastCycleIndex) {
        lastCycleIndex = cycleIndex;
        emittedInActiveWindow = 0;
      }

      if (cfg.idleSeconds > 0 && inCycleMs >= activeMs) {
        // Silent idle window: emit zero records into MockKinesisStream
        return;
      }

      const targetCumulative = Math.floor((inCycleMs / 1000) * cfg.ratePerSec);
      const due = Math.max(0, Math.min(200, targetCumulative - emittedInActiveWindow));
      if (due === 0) {
        return;
      }

      const nowMs = Date.now();
      for (let i = 0; i < due; i += 1) {
        seq += 1;
        emittedInActiveWindow += 1;
        const clientHostname =
          DEMO_HOSTNAMES[Math.floor(rng() * DEMO_HOSTNAMES.length)] ?? null;
        const net = Math.floor(rng() * 3);
        const oct = 1 + Math.floor(rng() * 250);
        const clientIp =
          net === 0 ? `192.0.2.${oct}` : net === 1 ? `198.51.100.${oct}` : `203.0.113.${oct}`;
        const destHost =
          DEMO_DEST_HOSTS[Math.floor(rng() * DEMO_DEST_HOSTS.length)] ?? this.config.hostname;
        const path = DEMO_PATHS[Math.floor(rng() * DEMO_PATHS.length)] ?? '/';
        const query = DEMO_QUERIES[Math.floor(rng() * DEMO_QUERIES.length)] ?? null;
        const status = pickDemoStatus(rng());
        const bytes = status === 204 || status === 304 ? 0 : 256 + Math.floor(rng() * 16_384);

        const record = JSON.stringify({
          requestId: `mock-${seq}`,
          timestamp: nowMs,
          clientIp,
          clientHostname,
          destinationHostname: destHost,
          httpHost: destHost,
          method: rng() < 0.85 ? 'GET' : 'POST',
          path,
          query,
          httpVersion: 'HTTP/2',
          status,
          bytes,
          durationMs: Math.round((2 + rng() * 45) * 10) / 10,
          referrer: 'https://logstalgia.adriandrummond.com/?view=live',
          userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
        });

        stream.putRecord(clientHostname ?? clientIp, record, {
          approximateArrivalTimestampMs: nowMs,
        });
      }
    }, tickMs);
    this.mockFeederTimer.unref();
  }
}

function parseOptionalMockFeeder(
  env: Readonly<Record<string, string | undefined>>,
): MockFeederConfig | null {
  const rateRaw = env['MOCK_TRAFFIC_RATE'];
  if (rateRaw === undefined || rateRaw.trim() === '') {
    return null;
  }
  const ratePerSec = Number(rateRaw);
  if (!Number.isFinite(ratePerSec) || ratePerSec <= 0) {
    return null;
  }
  const activeSeconds = Number(env['MOCK_ACTIVE_SEC'] ?? '30');
  const idleSeconds = Number(env['MOCK_IDLE_SEC'] ?? '60');
  const seed = Number.parseInt(env['MOCK_SEED'] ?? '553', 10);
  return {
    ratePerSec,
    activeSeconds: Number.isFinite(activeSeconds) && activeSeconds > 0 ? activeSeconds : 30,
    idleSeconds: Number.isFinite(idleSeconds) && idleSeconds >= 0 ? idleSeconds : 60,
    seed: Number.isFinite(seed) ? seed : 553,
  };
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith('server/index.js') || process.argv[1].endsWith('server/index.ts'));

if (isDirectEntry) {
  const config = loadConfig(process.env);
  const useXvfbRun = process.env['USE_XVFB_RUN'] === 'true';
  const disableRenderer = process.env['DISABLE_RENDERER'] === 'true';
  const mockFeeder = config.useMockKinesis ? parseOptionalMockFeeder(process.env) : null;

  const app = new LogstalgiaServerApp({
    config,
    useXvfbRun,
    disableRenderer,
    mockFeeder,
  });

  let shuttingDown = false;
  const shutdown = (signalName: string): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    process.stderr.write(`[${new Date().toISOString()}] [INFO] Received ${signalName}, shutting down...\n`);
    void app
      .stop()
      .then(() => {
        process.exit(0);
      })
      .catch((err: unknown) => {
        process.stderr.write(`Shutdown error: ${String(err)}\n`);
        process.exit(1);
      });
  };

  process.once('SIGTERM', () => {
    shutdown('SIGTERM');
  });
  process.once('SIGINT', () => {
    shutdown('SIGINT');
  });

  void app.start().catch((err: unknown) => {
    process.stderr.write(`Startup error: ${String(err)}\n`);
    process.exit(1);
  });
}
