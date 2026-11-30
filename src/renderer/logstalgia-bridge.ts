import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { CaptureMode } from '../config/env.js';

export interface RendererTelemetrySnapshot {
  readonly running: boolean;
  readonly desiredRunning: boolean;
  readonly logstalgiaPid: number | null;
  readonly ffmpegPid: number | null;
  readonly restartsCount: number;
  readonly forwardedCount: number;
  readonly droppedVisualOverloadCount: number;
  readonly droppedNotRunningCount: number;
  readonly queueDepth: number;
  readonly maxQueueSize: number;
  readonly maxQueueDepthSeen: number;
  readonly backpressured: boolean;
  readonly startedAtMs: number | null;
  readonly lastWriteTimestampMs: number | null;
  readonly lastError: string | null;
}

export interface LogstalgiaBridgeOptions {
  readonly logstalgiaBin: string;
  readonly ffmpegBin?: string;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly hlsOutputDir: string;
  readonly hlsSegmentSeconds: number;
  readonly hlsPlaylistSegments: number;
  /**
   * Capture pipeline mode:
   * - `ppm-direct`: Logstalgia `--output-ppm-stream -` piped into FFmpeg `-re` (macOS or pre-started Xvfb DISPLAY)
   * - `ppm-xvfb-run`: Wraps Logstalgia with `xvfb-run` + Mesa `llvmpipe` piping PPM to FFmpeg `-re`
   * - `xvfb-x11grab`: Logstalgia renders onto persistent `DISPLAY` (e.g. `:99`) and FFmpeg captures via `x11grab`
   */
  readonly captureMode?: CaptureMode;
  readonly x11Display?: string | null;
  readonly lpNumThreads?: number | null;
  readonly ffmpegThreads?: number | null;
  /**
   * Legacy alias for `captureMode: 'ppm-xvfb-run'`.
   */
  readonly useXvfbRun?: boolean;
  /**
   * Bounded stdin queue capacity (lines). Excess visual lines are shed without
   * blocking ingestion or dropping Layer 2 window metrics. Default: 4096.
   */
  readonly maxQueueSize?: number;
  readonly maxLineBatchSize?: number;
  readonly baseRestartBackoffMs?: number;
  readonly maxRestartBackoffMs?: number;
  readonly cleanHlsDirOnStart?: boolean;
  readonly spawnFn?: typeof spawn;
  readonly nowFn?: () => number;
  readonly onLog?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

/**
 * O(1) fixed-capacity circular buffer for bounded non-blocking stdin writes.
 */
class BoundedLineRingQueue {
  private readonly buffer: (string | undefined)[];
  private readonly capacity: number;
  private head = 0;
  private tail = 0;
  private count = 0;

  public constructor(capacity: number) {
    this.capacity = Math.max(16, capacity);
    this.buffer = new Array<string | undefined>(this.capacity);
  }

  public get size(): number {
    return this.count;
  }

  public get maxCapacity(): number {
    return this.capacity;
  }

  /**
   * Enqueues `line`. If full, evicts the oldest queued visual line and returns
   * `true` to indicate overload shedding occurred.
   */
  public push(line: string): boolean {
    let shed = false;
    if (this.count >= this.capacity) {
      this.buffer[this.head] = undefined;
      this.head = (this.head + 1) % this.capacity;
      this.count -= 1;
      shed = true;
    }
    this.buffer[this.tail] = line;
    this.tail = (this.tail + 1) % this.capacity;
    this.count += 1;
    return shed;
  }

  public shiftBatch(maxItems: number): string[] {
    const take = Math.min(this.count, Math.max(1, maxItems));
    const batch: string[] = [];
    for (let i = 0; i < take; i += 1) {
      const item = this.buffer[this.head];
      this.buffer[this.head] = undefined;
      this.head = (this.head + 1) % this.capacity;
      this.count -= 1;
      if (item !== undefined) {
        batch.push(item);
      }
    }
    return batch;
  }

  public clear(): void {
    this.buffer.fill(undefined);
    this.head = 0;
    this.tail = 0;
    this.count = 0;
  }
}

export function resolveLogstalgiaBinary(configuredBin: string, cwd = process.cwd()): string {
  if (configuredBin !== 'logstalgia') {
    return configuredBin;
  }
  const localBuilt = resolve(cwd, 'native/build/baseline/bin/logstalgia');
  if (existsSync(localBuilt)) {
    return localBuilt;
  }
  return configuredBin;
}

export function buildLogstalgiaArgs(
  width: number,
  height: number,
  fps: number,
  captureMode: CaptureMode = 'ppm-direct',
): readonly string[] {
  const base = [`-${width}x${height}`, '-x', '--no-vsync', '--sync', '--disable-progress'];
  if (captureMode === 'xvfb-x11grab') {
    return [...base, '-'];
  }
  return [...base, '--output-ppm-stream', '-', '--output-framerate', String(fps), '-'];
}

export interface FfmpegHlsArgsOptions {
  readonly width?: number;
  readonly height?: number;
  readonly captureMode?: CaptureMode;
  readonly x11Display?: string | null;
  readonly ffmpegThreads?: number | null;
}

export function buildFfmpegHlsArgs(
  fps: number,
  hlsOutputDir: string,
  hlsSegmentSeconds: number,
  hlsPlaylistSegments: number,
  extra: FfmpegHlsArgsOptions = {},
): readonly string[] {
  const captureMode = extra.captureMode ?? 'ppm-direct';
  const inputArgs: string[] =
    captureMode === 'xvfb-x11grab'
      ? [
          '-f',
          'x11grab',
          '-framerate',
          String(fps),
          '-video_size',
          `${extra.width ?? 1280}x${extra.height ?? 720}`,
          '-i',
          `${extra.x11Display ?? ':99'}.0`,
        ]
      : [
          '-re',
          '-f',
          'image2pipe',
          '-framerate',
          String(fps),
          '-vcodec',
          'ppm',
          '-i',
          '-',
        ];

  const threadArgs: string[] =
    extra.ffmpegThreads !== null && extra.ffmpegThreads !== undefined
      ? ['-threads', String(extra.ffmpegThreads)]
      : [];

  return [
    '-y',
    '-hide_banner',
    '-loglevel',
    'warning',
    ...inputArgs,
    '-c:v',
    'libx264',
    ...threadArgs,
    '-pix_fmt',
    'yuv420p',
    '-profile:v',
    'main',
    '-level',
    '3.1',
    '-preset',
    'veryfast',
    '-tune',
    'zerolatency',
    '-b:v',
    '2500k',
    '-maxrate',
    '3000k',
    '-bufsize',
    '5000k',
    '-r',
    String(fps),
    '-g',
    String(fps),
    '-keyint_min',
    String(fps),
    '-sc_threshold',
    '0',
    '-f',
    'hls',
    '-hls_time',
    String(hlsSegmentSeconds),
    '-hls_list_size',
    String(hlsPlaylistSegments),
    '-hls_flags',
    'independent_segments+delete_segments+program_date_time+temp_file',
    '-hls_segment_type',
    'fmp4',
    '-hls_fmp4_init_filename',
    'init.mp4',
    '-hls_segment_filename',
    join(hlsOutputDir, 'seg_%05d.m4s'),
    join(hlsOutputDir, 'stream.m3u8'),
  ];
}

/**
 * Manages the single shared Logstalgia -> FFmpeg CMAF/fMP4 HLS child pipeline
 * outside the Node.js event loop, with bounded non-blocking stdin queuing,
 * drain flow control, visual-only overload shedding, and restart backoff.
 */
export class LogstalgiaBridge {
  private readonly opts: LogstalgiaBridgeOptions;
  private readonly ffmpegBin: string;
  private readonly maxLineBatchSize: number;
  private readonly baseRestartBackoffMs: number;
  private readonly maxRestartBackoffMs: number;
  private readonly spawnFn: typeof spawn;
  private readonly nowFn: () => number;
  private readonly queue: BoundedLineRingQueue;

  private lsProc: ChildProcess | null = null;
  private ffProc: ChildProcess | null = null;
  private desiredRunning = false;
  private stopping = false;
  private waitingForDrain = false;
  private restartTimer: NodeJS.Timeout | null = null;
  private stabilityResetTimer: NodeJS.Timeout | null = null;
  private consecutiveFailures = 0;

  private restartsCount = 0;
  private forwardedCount = 0;
  private droppedVisualOverloadCount = 0;
  private droppedNotRunningCount = 0;
  private maxQueueDepthSeen = 0;
  private startedAtMs: number | null = null;
  private lastWriteTimestampMs: number | null = null;
  private lastError: string | null = null;

  public constructor(options: LogstalgiaBridgeOptions) {
    this.opts = options;
    this.ffmpegBin = options.ffmpegBin ?? 'ffmpeg';
    this.maxLineBatchSize = Math.max(1, options.maxLineBatchSize ?? 256);
    this.baseRestartBackoffMs = Math.max(50, options.baseRestartBackoffMs ?? 1000);
    this.maxRestartBackoffMs = Math.max(
      this.baseRestartBackoffMs,
      options.maxRestartBackoffMs ?? 15_000,
    );
    this.spawnFn = options.spawnFn ?? spawn;
    this.nowFn = options.nowFn ?? Date.now;
    this.queue = new BoundedLineRingQueue(options.maxQueueSize ?? 4096);
  }

  public async start(): Promise<void> {
    if (this.desiredRunning) {
      return;
    }
    this.desiredRunning = true;
    this.stopping = false;

    await mkdir(this.opts.hlsOutputDir, { recursive: true });
    if (this.opts.cleanHlsDirOnStart ?? true) {
      await this.cleanStaleHlsArtifacts();
    }

    this.spawnPipeline();
  }

  /**
   * Enqueues one pipe-delimited Logstalgia custom log line without blocking.
   * Returns `true` if accepted into the pipeline/queue, or `false` if shed.
   */
  public enqueue(logstalgiaLine: string): boolean {
    if (!this.desiredRunning) {
      this.droppedNotRunningCount += 1;
      return false;
    }

    const shed = this.queue.push(logstalgiaLine);
    if (shed) {
      this.droppedVisualOverloadCount += 1;
    }
    if (this.queue.size > this.maxQueueDepthSeen) {
      this.maxQueueDepthSeen = this.queue.size;
    }

    this.flushQueue();
    return !shed;
  }

  public async stop(timeoutMs = 5000): Promise<void> {
    this.desiredRunning = false;
    this.stopping = true;
    this.clearTimers();
    this.queue.clear();
    this.waitingForDrain = false;

    const ls = this.lsProc;
    const ff = this.ffProc;
    this.lsProc = null;
    this.ffProc = null;

    if (ls !== null) {
      try {
        ls.stdin?.end();
      } catch {
        // Ignore already-closed stdin
      }
      if (ls.exitCode === null && !ls.killed) {
        ls.kill('SIGTERM');
      }
    }

    if (ff !== null) {
      try {
        ff.stdin?.end();
      } catch {
        // Ignore already-closed stdin
      }
    }

    await this.waitForProcessesExit([ls, ff], timeoutMs);
  }

  public getTelemetry(): RendererTelemetrySnapshot {
    const lsAlive = this.lsProc !== null && this.lsProc.exitCode === null && !this.lsProc.killed;
    const ffAlive = this.ffProc !== null && this.ffProc.exitCode === null && !this.ffProc.killed;

    return {
      running: lsAlive && ffAlive,
      desiredRunning: this.desiredRunning,
      logstalgiaPid: lsAlive ? (this.lsProc?.pid ?? null) : null,
      ffmpegPid: ffAlive ? (this.ffProc?.pid ?? null) : null,
      restartsCount: this.restartsCount,
      forwardedCount: this.forwardedCount,
      droppedVisualOverloadCount: this.droppedVisualOverloadCount,
      droppedNotRunningCount: this.droppedNotRunningCount,
      queueDepth: this.queue.size,
      maxQueueSize: this.queue.maxCapacity,
      maxQueueDepthSeen: this.maxQueueDepthSeen,
      backpressured: this.waitingForDrain,
      startedAtMs: this.startedAtMs,
      lastWriteTimestampMs: this.lastWriteTimestampMs,
      lastError: this.lastError,
    };
  }

  private spawnPipeline(): void {
    if (!this.desiredRunning || this.stopping) {
      return;
    }

    this.waitingForDrain = false;
    const captureMode: CaptureMode =
      this.opts.captureMode ?? (this.opts.useXvfbRun === true ? 'ppm-xvfb-run' : 'ppm-direct');
    const lsBin = resolveLogstalgiaBinary(this.opts.logstalgiaBin);
    const lsArgs = buildLogstalgiaArgs(this.opts.width, this.opts.height, this.opts.fps, captureMode);
    const ffArgs = buildFfmpegHlsArgs(
      this.opts.fps,
      this.opts.hlsOutputDir,
      this.opts.hlsSegmentSeconds,
      this.opts.hlsPlaylistSegments,
      {
        width: this.opts.width,
        height: this.opts.height,
        captureMode,
        x11Display: this.opts.x11Display ?? null,
        ffmpegThreads: this.opts.ffmpegThreads ?? null,
      },
    );

    const lsEnv: NodeJS.ProcessEnv = { ...process.env };
    if (captureMode === 'ppm-xvfb-run' || captureMode === 'xvfb-x11grab') {
      lsEnv['LIBGL_ALWAYS_SOFTWARE'] = '1';
    }
    if (this.opts.x11Display !== null && this.opts.x11Display !== undefined) {
      lsEnv['DISPLAY'] = this.opts.x11Display;
    } else if (captureMode === 'xvfb-x11grab') {
      lsEnv['DISPLAY'] = ':99';
    }
    if (this.opts.lpNumThreads !== null && this.opts.lpNumThreads !== undefined) {
      lsEnv['LP_NUM_THREADS'] = String(this.opts.lpNumThreads);
    }

    const ff = this.spawnFn(this.ffmpegBin, [...ffArgs], {
      stdio: ['pipe', 'ignore', 'pipe'],
      env: lsEnv,
    });

    let ls: ChildProcess;
    if (captureMode === 'ppm-xvfb-run') {
      ls = this.spawnFn(
        'xvfb-run',
        ['-a', '-s', `-screen 0 ${this.opts.width}x${this.opts.height}x24`, lsBin, ...lsArgs],
        {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: lsEnv,
        },
      );
    } else if (captureMode === 'xvfb-x11grab') {
      ls = this.spawnFn(lsBin, [...lsArgs], {
        stdio: ['pipe', 'ignore', 'pipe'],
        env: lsEnv,
      });
    } else {
      ls = this.spawnFn(lsBin, [...lsArgs], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: lsEnv,
      });
    }

    this.ffProc = ff;
    this.lsProc = ls;
    this.startedAtMs = this.nowFn();

    if (captureMode !== 'xvfb-x11grab' && ls.stdout !== null) {
      ls.stdout.pipe(ff.stdin);
    }

    // Prevent unhandled stream EPIPE errors during process restarts
    ls.stdin?.on('error', (err) => {
      if ((err as NodeJS.ErrnoException).code !== 'EPIPE') {
        this.recordError(`logstalgia stdin error: ${err.message}`);
      }
    });
    ff.stdin.on('error', (err) => {
      if ((err as NodeJS.ErrnoException).code !== 'EPIPE') {
        this.recordError(`ffmpeg stdin error: ${err.message}`);
      }
    });

    ls.stderr?.on('data', (chunk: Buffer) => {
      const msg = chunk.toString('utf8').trim();
      if (msg.length > 0) {
        this.opts.onLog?.('warn', `[logstalgia] ${msg}`);
      }
    });
    ff.stderr.on('data', (chunk: Buffer) => {
      const msg = chunk.toString('utf8').trim();
      if (msg.length > 0) {
        this.opts.onLog?.('warn', `[ffmpeg] ${msg}`);
      }
    });

    const handleChildFailure = (role: 'logstalgia' | 'ffmpeg', detail: string): void => {
      // Ignore stale events from previous generations
      if ((role === 'logstalgia' && this.lsProc !== ls) || (role === 'ffmpeg' && this.ffProc !== ff)) {
        return;
      }
      if (!this.desiredRunning || this.stopping) {
        return;
      }

      this.recordError(`${role} exited unexpectedly (${detail})`);
      this.lsProc = null;
      this.ffProc = null;
      this.waitingForDrain = false;

      // Terminate peer process cleanly before restarting
      const peer = role === 'logstalgia' ? ff : ls;
      if (peer.exitCode === null && !peer.killed) {
        peer.kill('SIGTERM');
      }
      this.scheduleRestart();
    };

    ls.once('error', (err) => {
      handleChildFailure('logstalgia', err.message);
    });
    ff.once('error', (err) => {
      handleChildFailure('ffmpeg', err.message);
    });
    ls.once('exit', (code, signal) => {
      handleChildFailure('logstalgia', `code=${code ?? 'null'} signal=${signal ?? 'null'}`);
    });
    ff.once('exit', (code, signal) => {
      handleChildFailure('ffmpeg', `code=${code ?? 'null'} signal=${signal ?? 'null'}`);
    });

    // Reset backoff counter after 10 seconds of stable operation
    if (this.stabilityResetTimer !== null) {
      clearTimeout(this.stabilityResetTimer);
    }
    this.stabilityResetTimer = setTimeout(() => {
      this.consecutiveFailures = 0;
    }, 10_000);
    this.stabilityResetTimer.unref();

    this.opts.onLog?.(
      'info',
      `Started renderer pipeline: logstalgia pid=${ls.pid ?? 'n/a'}, ffmpeg pid=${ff.pid ?? 'n/a'}`,
    );

    // Unblock upstream Logstalgia v1.1.5 `src/settings.cpp:699`
    // (`while(std::cin.peek() == EOF && !std::cin.fail()) SDL_Delay(100);`),
    // which blocks on stdin before `display.init()` and `StreamLog`'s
    // `O_NONBLOCK` setup when a live Kinesis stream starts completely idle.
    // A single blank newline passes `cin.peek()` immediately and is ignored
    // by `Logstalgia::readLog()` without emitting any synthetic request.
    if (ls.stdin !== null && ls.stdin.writable && !ls.stdin.destroyed) {
      const wakeOk = ls.stdin.write('\n');
      if (!wakeOk) {
        this.waitingForDrain = true;
        ls.stdin.once('drain', () => {
          this.waitingForDrain = false;
          this.flushQueue();
        });
      }
    }

    this.flushQueue();
  }

  private flushQueue(): void {
    if (this.waitingForDrain || this.queue.size === 0) {
      return;
    }

    const stdin = this.lsProc?.stdin;
    if (stdin === null || stdin === undefined || !stdin.writable || stdin.destroyed) {
      return;
    }

    while (this.queue.size > 0) {
      const batch = this.queue.shiftBatch(this.maxLineBatchSize);
      if (batch.length === 0) {
        break;
      }

      const payload = `${batch.join('\n')}\n`;
      this.forwardedCount += batch.length;
      this.lastWriteTimestampMs = this.nowFn();

      const ok = stdin.write(payload);
      if (!ok) {
        this.waitingForDrain = true;
        stdin.once('drain', () => {
          this.waitingForDrain = false;
          this.flushQueue();
        });
        return;
      }
    }
  }

  private scheduleRestart(): void {
    if (!this.desiredRunning || this.stopping || this.restartTimer !== null) {
      return;
    }
    const delayMs = Math.min(
      this.maxRestartBackoffMs,
      this.baseRestartBackoffMs * 2 ** Math.min(this.consecutiveFailures, 10),
    );
    this.consecutiveFailures += 1;
    this.restartsCount += 1;

    this.opts.onLog?.('warn', `Scheduling renderer pipeline restart in ${delayMs} ms`);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this.spawnPipeline();
    }, delayMs);
    this.restartTimer.unref();
  }

  private clearTimers(): void {
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.stabilityResetTimer !== null) {
      clearTimeout(this.stabilityResetTimer);
      this.stabilityResetTimer = null;
    }
  }

  private recordError(msg: string): void {
    this.lastError = msg;
    this.opts.onLog?.('error', msg);
  }

  private async cleanStaleHlsArtifacts(): Promise<void> {
    try {
      const files = await readdir(this.opts.hlsOutputDir);
      await Promise.all(
        files
          .filter(
            (name) =>
              name.endsWith('.m4s') ||
              name.endsWith('.m3u8') ||
              name.endsWith('.tmp') ||
              name === 'init.mp4',
          )
          .map((name) => rm(join(this.opts.hlsOutputDir, name), { force: true })),
      );
    } catch {
      // Directory freshly created or unavailable
    }
  }

  private async waitForProcessesExit(
    procs: readonly (ChildProcess | null)[],
    timeoutMs: number,
  ): Promise<void> {
    const active = procs.filter(
      (p): p is ChildProcess => p !== null && p.exitCode === null && !p.killed,
    );
    if (active.length === 0) {
      return;
    }

    const exitPromises = active.map(
      (proc) =>
        new Promise<void>((resolve) => {
          if (proc.exitCode !== null) {
            resolve();
            return;
          }
          proc.once('exit', () => {
            resolve();
          });
        }),
    );

    let sigtermTimer: NodeJS.Timeout | undefined;
    let sigkillTimer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.all(exitPromises),
        new Promise<void>((resolve) => {
          const termDelay = Math.min(1000, Math.floor(timeoutMs / 2));
          sigtermTimer = setTimeout(() => {
            for (const proc of active) {
              if (proc.exitCode === null && !proc.killed) {
                proc.kill('SIGTERM');
              }
            }
          }, termDelay);

          sigkillTimer = setTimeout(() => {
            for (const proc of active) {
              if (proc.exitCode === null) {
                proc.kill('SIGKILL');
              }
            }
            resolve();
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (sigtermTimer !== undefined) {
        clearTimeout(sigtermTimer);
      }
      if (sigkillTimer !== undefined) {
        clearTimeout(sigkillTimer);
      }
    }
  }
}
