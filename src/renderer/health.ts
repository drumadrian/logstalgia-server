import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { ConsumerTelemetrySnapshot } from '../kinesis/consumer.js';
import type { RendererTelemetrySnapshot } from './logstalgia-bridge.js';

export interface HlsDirectoryStats {
  readonly playlistExists: boolean;
  readonly initSegmentExists: boolean;
  readonly segmentCount: number;
  readonly playlistDurationSec: number;
  readonly newestArtifactAgeMs: number | null;
  readonly newestArtifactName: string | null;
}

export interface HealthProbeDetail {
  readonly ok: boolean;
  readonly detail: string;
}

export interface HealthCheckReport {
  readonly ok: boolean;
  readonly status: 'healthy' | 'unhealthy';
  readonly checkedAtUtcIso: string;
  readonly uptimeSec: number;
  readonly checks: {
    readonly kinesis: HealthProbeDetail;
    readonly logstalgia: HealthProbeDetail;
    readonly ffmpeg: HealthProbeDetail;
    readonly hls: HealthProbeDetail;
  };
  readonly hls: HlsDirectoryStats;
}

export interface HealthMonitorOptions {
  readonly hlsOutputDir: string;
  readonly getConsumerTelemetry: () => ConsumerTelemetrySnapshot;
  readonly getRendererTelemetry: () => RendererTelemetrySnapshot;
  readonly maxConsumerHeartbeatAgeMs?: number;
  readonly maxHlsFreshnessMs?: number;
  readonly isPidAliveFn?: (pid: number) => boolean;
  readonly nowFn?: () => number;
  readonly startedAtMs?: number;
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Inspects the HLS output directory (`stream.m3u8`, `init.mp4`, `seg_*.m4s`)
 * to measure rolling DVR duration and detect frozen encoders immediately.
 */
export async function inspectHlsDirectory(
  hlsOutputDir: string,
  nowMs = Date.now(),
): Promise<HlsDirectoryStats> {
  let entries: string[];
  try {
    entries = await readdir(hlsOutputDir);
  } catch {
    return {
      playlistExists: false,
      initSegmentExists: false,
      segmentCount: 0,
      playlistDurationSec: 0,
      newestArtifactAgeMs: null,
      newestArtifactName: null,
    };
  }

  const playlistExists = entries.includes('stream.m3u8');
  const initSegmentExists = entries.includes('init.mp4');
  const relevant = entries.filter((name) => name === 'stream.m3u8' || name.endsWith('.m4s'));

  const latest: { mtimeMs: number | null; name: string | null } = {
    mtimeMs: null,
    name: null,
  };

  await Promise.all(
    relevant.map(async (name) => {
      try {
        const info = await stat(join(hlsOutputDir, name));
        if (latest.mtimeMs === null || info.mtimeMs > latest.mtimeMs) {
          latest.mtimeMs = info.mtimeMs;
          latest.name = name;
        }
      } catch {
        // Segment may have been rotated out concurrently by FFmpeg delete_segments
      }
    }),
  );

  let segmentCount = 0;
  let playlistDurationSec = 0;
  if (playlistExists) {
    try {
      const m3u8 = await readFile(join(hlsOutputDir, 'stream.m3u8'), 'utf8');
      for (const rawLine of m3u8.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (line.startsWith('#EXTINF:')) {
          const rawDur = line.slice('#EXTINF:'.length).split(',')[0] ?? '';
          const parsed = Number.parseFloat(rawDur);
          if (Number.isFinite(parsed) && parsed > 0) {
            segmentCount += 1;
            playlistDurationSec += parsed;
          }
        }
      }
    } catch {
      // Transient read error while playlist rotates
    }
  }

  return {
    playlistExists,
    initSegmentExists,
    segmentCount,
    playlistDurationSec: Math.round(playlistDurationSec * 1000) / 1000,
    newestArtifactAgeMs:
      latest.mtimeMs !== null ? Math.max(0, Math.round(nowMs - latest.mtimeMs)) : null,
    newestArtifactName: latest.name,
  };
}

/**
 * Verifies all four production liveness invariants for `/healthz`:
 * 1) Kinesis consumer heartbeat freshness
 * 2) Logstalgia PID alive
 * 3) FFmpeg PID alive
 * 4) Newest `.m3u8` / `.m4s` HLS segment age < 5 seconds
 */
export class HealthMonitor {
  private readonly opts: HealthMonitorOptions;
  private readonly maxConsumerHeartbeatAgeMs: number;
  private readonly maxHlsFreshnessMs: number;
  private readonly isPidAliveFn: (pid: number) => boolean;
  private readonly nowFn: () => number;
  private readonly startedAtMs: number;

  public constructor(options: HealthMonitorOptions) {
    this.opts = options;
    this.maxConsumerHeartbeatAgeMs = options.maxConsumerHeartbeatAgeMs ?? 15_000;
    this.maxHlsFreshnessMs = options.maxHlsFreshnessMs ?? 5_000;
    this.isPidAliveFn = options.isPidAliveFn ?? isPidAlive;
    this.nowFn = options.nowFn ?? Date.now;
    this.startedAtMs = options.startedAtMs ?? this.nowFn();
  }

  public async check(): Promise<HealthCheckReport> {
    const nowMs = this.nowFn();
    const consumer = this.opts.getConsumerTelemetry();
    const renderer = this.opts.getRendererTelemetry();
    const hls = await inspectHlsDirectory(this.opts.hlsOutputDir, nowMs);

    const kinesisHeartbeatAgeMs =
      consumer.lastPollTimestampMs !== null
        ? Math.max(0, nowMs - consumer.lastPollTimestampMs)
        : null;
    const kinesisOk =
      consumer.running &&
      kinesisHeartbeatAgeMs !== null &&
      kinesisHeartbeatAgeMs <= this.maxConsumerHeartbeatAgeMs;

    const kinesisCheck: HealthProbeDetail = {
      ok: kinesisOk,
      detail: !consumer.running
        ? 'consumer not running'
        : kinesisHeartbeatAgeMs === null
          ? 'awaiting first poll heartbeat'
          : `last poll ${kinesisHeartbeatAgeMs} ms ago (limit ${this.maxConsumerHeartbeatAgeMs} ms)`,
    };

    const lsPid = renderer.logstalgiaPid;
    const lsAlive = lsPid !== null && this.isPidAliveFn(lsPid);
    const logstalgiaCheck: HealthProbeDetail = {
      ok: lsAlive,
      detail: lsAlive ? `pid ${lsPid} alive` : 'logstalgia process not running',
    };

    const ffPid = renderer.ffmpegPid;
    const ffAlive = ffPid !== null && this.isPidAliveFn(ffPid);
    const ffmpegCheck: HealthProbeDetail = {
      ok: ffAlive,
      detail: ffAlive ? `pid ${ffPid} alive` : 'ffmpeg process not running',
    };

    const hlsOk =
      hls.playlistExists &&
      hls.newestArtifactAgeMs !== null &&
      hls.newestArtifactAgeMs < this.maxHlsFreshnessMs;
    const hlsCheck: HealthProbeDetail = {
      ok: hlsOk,
      detail: !hls.playlistExists
        ? 'stream.m3u8 not yet created'
        : hls.newestArtifactAgeMs === null
          ? 'no HLS segments found'
          : `newest ${hls.newestArtifactName ?? 'artifact'} age ${hls.newestArtifactAgeMs} ms (limit ${this.maxHlsFreshnessMs} ms, ${hls.segmentCount} segments)`,
    };

    const ok = kinesisCheck.ok && logstalgiaCheck.ok && ffmpegCheck.ok && hlsCheck.ok;

    return {
      ok,
      status: ok ? 'healthy' : 'unhealthy',
      checkedAtUtcIso: new Date(nowMs).toISOString(),
      uptimeSec: Math.round(((nowMs - this.startedAtMs) / 1000) * 10) / 10,
      checks: {
        kinesis: kinesisCheck,
        logstalgia: logstalgiaCheck,
        ffmpeg: ffmpegCheck,
        hls: hlsCheck,
      },
      hls,
    };
  }
}
