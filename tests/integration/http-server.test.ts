import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { ConsumerTelemetrySnapshot } from '../../src/kinesis/consumer.js';
import { HealthMonitor } from '../../src/renderer/health.js';
import type { RendererTelemetrySnapshot } from '../../src/renderer/logstalgia-bridge.js';
import { LogstalgiaHttpServer } from '../../src/server/http-server.js';
import type { CoordinatorTelemetrySnapshot } from '../../src/window/event-window.js';

describe('LogstalgiaHttpServer', () => {
  it('serves /healthz, /metrics (JSON + Prometheus), SSE /api/telemetry/stream, /hls/ with strict cache rules, and SPA assets with CSP', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'logstalgia-http-'));
    const webDir = join(dir, 'web');
    const hlsDir = join(dir, 'hls');

    try {
      await mkdtemp(join(tmpdir(), 'logstalgia-noop-')).then((p) => rm(p, { recursive: true, force: true }));
      const { mkdir } = await import('node:fs/promises');
      await mkdir(join(webDir, 'vendor'), { recursive: true });
      await mkdir(hlsDir, { recursive: true });

      await writeFile(join(webDir, 'index.html'), '<!doctype html><html><body>OK</body></html>', 'utf8');
      await writeFile(join(webDir, 'vendor', 'hls.min.js'), '/* local hls.js */\n', 'utf8');
      await writeFile(join(hlsDir, 'init.mp4'), Buffer.from('ftypmp42'));
      await writeFile(join(hlsDir, 'seg_00000.m4s'), Buffer.from('moofmdat'));
      await writeFile(
        join(hlsDir, 'stream.m3u8'),
        '#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:1.000000,\nseg_00000.m4s\n',
        'utf8',
      );

      let healthyToggle = true;

      const consumerSnapshot = (): ConsumerTelemetrySnapshot => ({
        running: healthyToggle,
        streamName: 'logstalgia',
        activeShardCount: 1,
        closedShardCount: 0,
        totalKnownShards: 1,
        recordsFetched: 42,
        eventsParsed: 42,
        parseErrorCount: 0,
        throttledCount: 0,
        expiredIteratorCount: 0,
        transientErrorCount: 0,
        maxMillisBehindLatest: 85,
        avgMillisBehindLatest: 85,
        perShardMillisBehindLatest: { 'shardId-000000000000': 85 },
        lastPollTimestampMs: Date.now() - 100,
        lastEventTimestampMs: Date.now() - 200,
        idleDurationMs: 200,
      });

      const rendererSnapshot = (): RendererTelemetrySnapshot => ({
        running: true,
        desiredRunning: true,
        logstalgiaPid: 61001,
        ffmpegPid: 61002,
        restartsCount: 0,
        forwardedCount: 42,
        droppedVisualOverloadCount: 0,
        droppedNotRunningCount: 0,
        queueDepth: 0,
        maxQueueSize: 4096,
        maxQueueDepthSeen: 2,
        backpressured: false,
        startedAtMs: Date.now() - 5000,
        lastWriteTimestampMs: Date.now() - 200,
        lastError: null,
      });

      const coordSnapshot = (): CoordinatorTelemetrySnapshot => ({
        implementation: 'time-bucket-ring',
        windowDurationMs: 60_000,
        reorderWatermarkMs: 500,
        ingestedCount: 42,
        duplicateEventsCount: 0,
        lateEventsCount: 0,
        expiredOnArrivalCount: 0,
        emittedToRendererCount: 42,
        reorderBufferSize: 0,
        dedupMapSize: 42,
        window: {
          implementation: 'time-bucket-ring',
          windowDurationMs: 60_000,
          eventCount: 42,
          eventsPerSec: 0.7,
          totalResponseBytes: 64_000,
          statusBreakdown: { s2xx: 40, s3xx: 1, s4xx: 1, s5xx: 0, other: 0 },
          oldestEventTimestampMs: Date.now() - 10_000,
          newestEventTimestampMs: Date.now() - 200,
        },
      });

      const healthMonitor = new HealthMonitor({
        hlsOutputDir: hlsDir,
        getConsumerTelemetry: consumerSnapshot,
        getRendererTelemetry: rendererSnapshot,
        isPidAliveFn: () => true,
      });

      const server = new LogstalgiaHttpServer({
        host: '127.0.0.1',
        port: 0,
        hostname: 'logstalgia.adriandrummond.com',
        webRootDir: webDir,
        hlsOutputDir: hlsDir,
        healthMonitor,
        getConsumerTelemetry: consumerSnapshot,
        getCoordinatorTelemetry: coordSnapshot,
        getRendererTelemetry: rendererSnapshot,
        getRecentEvents: () => [],
        sseIntervalMs: 250,
      });

      await server.start();
      const base = `http://127.0.0.1:${server.port}`;

      try {
        // 1) /healthz healthy (200) & unhealthy (503)
        const hOk = await fetch(`${base}/healthz`);
        assert.equal(hOk.status, 200);
        assert.equal(hOk.headers.get('cache-control'), 'no-store');
        const hOkJson = (await hOk.json()) as { ok: boolean; status: string };
        assert.equal(hOkJson.ok, true);

        healthyToggle = false;
        const hBad = await fetch(`${base}/healthz`);
        assert.equal(hBad.status, 503);
        healthyToggle = true;

        // 2) /metrics JSON and Prometheus exposition
        const mJsonRes = await fetch(`${base}/metrics`);
        assert.equal(mJsonRes.status, 200);
        const mJson = (await mJsonRes.json()) as { healthy: boolean; renderer: { forwardedCount: number } };
        assert.equal(mJson.healthy, true);
        assert.equal(mJson.renderer.forwardedCount, 42);

        const mPromRes = await fetch(`${base}/metrics?format=prometheus`);
        assert.equal(mPromRes.status, 200);
        const promText = await mPromRes.text();
        assert.ok(promText.includes('logstalgia_service_healthy 1'));
        assert.ok(promText.includes('logstalgia_renderer_forwarded_total 42'));

        // 3) /hls/ playlist & segment cache rules + traversal defense
        const m3u8Res = await fetch(`${base}/hls/stream.m3u8`);
        assert.equal(m3u8Res.status, 200);
        assert.equal(m3u8Res.headers.get('cache-control'), 'no-store');
        assert.match(m3u8Res.headers.get('content-type') ?? '', /mpegurl/);

        const segRes = await fetch(`${base}/hls/seg_00000.m4s`);
        assert.equal(segRes.status, 200);
        assert.equal(segRes.headers.get('cache-control'), 'public, max-age=120, immutable');
        assert.equal(segRes.headers.get('content-type'), 'video/iso.segment');

        const traversalRes = await fetch(`${base}/hls/..%2Fweb%2Findex.html`);
        assert.equal(traversalRes.status, 404);

        // 4) SPA index & local vendor hls.js + security headers
        const indexRes = await fetch(`${base}/`);
        assert.equal(indexRes.status, 200);
        assert.equal(indexRes.headers.get('x-frame-options'), 'DENY');
        assert.equal(indexRes.headers.get('x-content-type-options'), 'nosniff');
        assert.match(indexRes.headers.get('content-security-policy') ?? '', /script-src 'self'/);

        const vendorRes = await fetch(`${base}/vendor/hls.min.js`);
        assert.equal(vendorRes.status, 200);

        // 5) SSE /api/telemetry/stream delivers valid event: telemetry JSON
        const ac = new AbortController();
        const sseRes = await fetch(`${base}/api/telemetry/stream`, { signal: ac.signal });
        assert.equal(sseRes.status, 200);
        assert.equal(sseRes.headers.get('x-accel-buffering'), 'no');
        assert.match(sseRes.headers.get('content-type') ?? '', /text\/event-stream/);

        const reader = sseRes.body?.getReader();
        assert.ok(reader !== undefined);
        let received = '';
        while (!received.includes('event: telemetry')) {
          const chunk = await reader.read();
          if (chunk.done) break;
          received += Buffer.from(chunk.value).toString('utf8');
        }
        ac.abort();
        assert.ok(received.includes('"streamState":"live"'));
        assert.ok(received.includes('"rolling60sTotal":42'));
      } finally {
        await server.stop();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
