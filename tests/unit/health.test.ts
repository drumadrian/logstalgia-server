import assert from 'node:assert/strict';
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { ConsumerTelemetrySnapshot } from '../../src/kinesis/consumer.js';
import { HealthMonitor, inspectHlsDirectory } from '../../src/renderer/health.js';
import type { RendererTelemetrySnapshot } from '../../src/renderer/logstalgia-bridge.js';

function makeConsumerTelemetry(
  overrides: Partial<ConsumerTelemetrySnapshot> = {},
): ConsumerTelemetrySnapshot {
  return {
    running: true,
    streamName: 'logstalgia',
    activeShardCount: 1,
    closedShardCount: 0,
    totalKnownShards: 1,
    recordsFetched: 10,
    eventsParsed: 10,
    parseErrorCount: 0,
    throttledCount: 0,
    expiredIteratorCount: 0,
    transientErrorCount: 0,
    maxMillisBehindLatest: 120,
    avgMillisBehindLatest: 120,
    perShardMillisBehindLatest: { 'shardId-000000000000': 120 },
    lastPollTimestampMs: Date.now() - 300,
    lastEventTimestampMs: Date.now() - 500,
    idleDurationMs: 500,
    ...overrides,
  };
}

function makeRendererTelemetry(
  overrides: Partial<RendererTelemetrySnapshot> = {},
): RendererTelemetrySnapshot {
  return {
    running: true,
    desiredRunning: true,
    logstalgiaPid: 50001,
    ffmpegPid: 50002,
    restartsCount: 0,
    forwardedCount: 100,
    droppedVisualOverloadCount: 0,
    droppedNotRunningCount: 0,
    queueDepth: 0,
    maxQueueSize: 4096,
    maxQueueDepthSeen: 5,
    backpressured: false,
    startedAtMs: Date.now() - 60_000,
    lastWriteTimestampMs: Date.now() - 400,
    lastError: null,
    ...overrides,
  };
}

describe('HealthMonitor & inspectHlsDirectory', () => {
  it('reports healthy when all 4 probes (Kinesis heartbeat, Logstalgia PID, FFmpeg PID, fresh HLS < 5s) pass', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'logstalgia-health-'));
    try {
      const m3u8 = [
        '#EXTM3U',
        '#EXT-X-VERSION:7',
        '#EXT-X-TARGETDURATION:1',
        '#EXT-X-MAP:URI="init.mp4"',
        '#EXTINF:1.000000,',
        'seg_00000.m4s',
        '#EXTINF:1.000000,',
        'seg_00001.m4s',
        '',
      ].join('\n');
      await writeFile(join(dir, 'init.mp4'), Buffer.from('init'));
      await writeFile(join(dir, 'seg_00000.m4s'), Buffer.from('seg0'));
      await writeFile(join(dir, 'seg_00001.m4s'), Buffer.from('seg1'));
      await writeFile(join(dir, 'stream.m3u8'), m3u8, 'utf8');

      const hls = await inspectHlsDirectory(dir);
      assert.equal(hls.playlistExists, true);
      assert.equal(hls.initSegmentExists, true);
      assert.equal(hls.segmentCount, 2);
      assert.equal(hls.playlistDurationSec, 2);
      assert.ok(hls.newestArtifactAgeMs !== null && hls.newestArtifactAgeMs < 5000);

      const monitor = new HealthMonitor({
        hlsOutputDir: dir,
        getConsumerTelemetry: () => makeConsumerTelemetry(),
        getRendererTelemetry: () => makeRendererTelemetry(),
        isPidAliveFn: () => true,
      });

      const report = await monitor.check();
      assert.equal(report.ok, true);
      assert.equal(report.status, 'healthy');
      assert.equal(report.checks.kinesis.ok, true);
      assert.equal(report.checks.logstalgia.ok, true);
      assert.equal(report.checks.ffmpeg.ok, true);
      assert.equal(report.checks.hls.ok, true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('flags unhealthy immediately when HLS segments are stale (> 5s) or a PID dies', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'logstalgia-health-stale-'));
    try {
      const oldDate = new Date(Date.now() - 12_000);
      const m3u8Path = join(dir, 'stream.m3u8');
      const segPath = join(dir, 'seg_00000.m4s');
      await writeFile(segPath, Buffer.from('stale'));
      await writeFile(m3u8Path, '#EXTM3U\n#EXTINF:1.0,\nseg_00000.m4s\n', 'utf8');
      await utimes(segPath, oldDate, oldDate);
      await utimes(m3u8Path, oldDate, oldDate);

      const monitor = new HealthMonitor({
        hlsOutputDir: dir,
        getConsumerTelemetry: () => makeConsumerTelemetry(),
        getRendererTelemetry: () => makeRendererTelemetry({ ffmpegPid: 50002 }),
        isPidAliveFn: (pid) => pid === 50001, // FFmpeg dead!
      });

      const report = await monitor.check();
      assert.equal(report.ok, false);
      assert.equal(report.status, 'unhealthy');
      assert.equal(report.checks.kinesis.ok, true);
      assert.equal(report.checks.logstalgia.ok, true);
      assert.equal(report.checks.ffmpeg.ok, false);
      assert.equal(report.checks.hls.ok, false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
