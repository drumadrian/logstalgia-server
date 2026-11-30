import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { describe, it } from 'node:test';
import {
  buildFfmpegHlsArgs,
  buildLogstalgiaArgs,
  LogstalgiaBridge,
} from '../../src/renderer/logstalgia-bridge.js';

interface FakeChild extends EventEmitter {
  pid: number;
  exitCode: number | null;
  killed: boolean;
  stdin: Writable;
  stdout: PassThrough;
  stderr: PassThrough;
  kill: (signal?: NodeJS.Signals) => boolean;
}

function createFakeChild(pid: number, backpressureMode = false): {
  child: FakeChild;
  writtenChunks: string[];
  releaseDrain: () => void;
} {
  const writtenChunks: string[] = [];
  let drainCallback: (() => void) | null = null;

  const stdin = new Writable({
    highWaterMark: backpressureMode ? 1 : 65536,
    write(chunk: Buffer, _encoding, callback): void {
      writtenChunks.push(chunk.toString('utf8'));
      if (backpressureMode) {
        drainCallback = callback;
      } else {
        callback();
      }
    },
  });

  const emitter = new EventEmitter() as FakeChild;
  emitter.pid = pid;
  emitter.exitCode = null;
  emitter.killed = false;
  emitter.stdin = stdin;
  emitter.stdout = new PassThrough();
  emitter.stderr = new PassThrough();
  emitter.kill = (): boolean => {
    emitter.killed = true;
    emitter.exitCode = 0;
    emitter.stdout.end();
    emitter.emit('exit', 0, 'SIGTERM');
    return true;
  };
  stdin.on('finish', () => {
    if (emitter.exitCode === null) {
      emitter.exitCode = 0;
      emitter.emit('exit', 0, null);
    }
  });

  return {
    child: emitter,
    writtenChunks,
    releaseDrain: (): void => {
      if (drainCallback !== null) {
        const cb = drainCallback;
        drainCallback = null;
        cb();
      }
    },
  };
}

describe('LogstalgiaBridge', () => {
  it('constructs exact Phase 2/4 Logstalgia (-x --no-vsync --sync) and FFmpeg CMAF/fMP4 HLS (65s DVR) args', () => {
    const lsArgs = buildLogstalgiaArgs(1280, 720, 30);
    assert.deepEqual(lsArgs, [
      '-1280x720',
      '-x',
      '--no-vsync',
      '--sync',
      '--disable-progress',
      '--output-ppm-stream',
      '-',
      '--output-framerate',
      '30',
      '-',
    ]);

    const ffArgs = buildFfmpegHlsArgs(30, '/dev/shm/logstalgia-hls', 1, 65);
    assert.ok(ffArgs.includes('-re'));
    assert.ok(ffArgs.includes('libx264'));
    assert.ok(ffArgs.includes('yuv420p'));
    assert.ok(ffArgs.includes('fmp4'));
    assert.ok(ffArgs.includes('65'));
    assert.ok(
      ffArgs.includes('independent_segments+delete_segments+program_date_time+temp_file'),
    );
    assert.ok(ffArgs.includes('/dev/shm/logstalgia-hls/stream.m3u8'));

    // Verify Linux Experiment B (xvfb-x11grab) + explicit FFMPEG_THREADS hook
    const lsX11Args = buildLogstalgiaArgs(1280, 720, 30, 'xvfb-x11grab');
    assert.equal(lsX11Args.includes('--output-ppm-stream'), false);
    assert.ok(lsX11Args.includes('-x'));

    const ffX11Args = buildFfmpegHlsArgs(30, '/dev/shm/logstalgia-hls', 1, 65, {
      width: 1280,
      height: 720,
      captureMode: 'xvfb-x11grab',
      x11Display: ':99',
      ffmpegThreads: 2,
    });
    assert.ok(ffX11Args.includes('x11grab'));
    assert.ok(ffX11Args.includes(':99.0'));
    assert.ok(ffX11Args.includes('-threads'));
    assert.ok(ffX11Args.includes('2'));
    assert.equal(ffX11Args.includes('-re'), false);
  });

  it('enforces bounded non-blocking stdin queuing, sheds excess visual lines under backpressure, and resumes on drain', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'logstalgia-bridge-'));
    try {
      const fakeLs = createFakeChild(42001, true);
      const fakeFf = createFakeChild(42002, false);
      let spawnCount = 0;

      const bridge = new LogstalgiaBridge({
        logstalgiaBin: 'logstalgia',
        width: 1280,
        height: 720,
        fps: 30,
        hlsOutputDir: dir,
        hlsSegmentSeconds: 1,
        hlsPlaylistSegments: 65,
        maxQueueSize: 16,
        maxLineBatchSize: 2,
        spawnFn: (() => {
          spawnCount += 1;
          return (spawnCount === 1 ? fakeFf.child : fakeLs.child) as unknown as ChildProcess;
        }) as unknown as typeof import('node:child_process').spawn,
      });

      await bridge.start();

      // Cold-start wake newline unblocks Logstalgia settings.cpp:699 cin.peek()
      assert.equal(fakeLs.writtenChunks[0], '\n');
      assert.equal(bridge.getTelemetry().forwardedCount, 0);
      fakeLs.releaseDrain();

      // First real line triggers stdin.write -> returns false (backpressured)
      assert.equal(bridge.enqueue('1764500000|student-01.erau.edu|/|200|100'), true);
      assert.equal(bridge.getTelemetry().backpressured, true);
      assert.equal(bridge.getTelemetry().forwardedCount, 1);

      // Enqueue 25 more lines into a capacity-16 ring -> 9 oldest visual lines shed cleanly
      for (let i = 0; i < 25; i += 1) {
        bridge.enqueue(`1764500001|student-${i}.erau.edu|/p/${i}|200|100`);
      }

      const mid = bridge.getTelemetry();
      assert.equal(mid.queueDepth, 16);
      assert.equal(mid.droppedVisualOverloadCount, 9);
      assert.equal(mid.running, true);

      // Release drain repeatedly to flush queued lines
      for (let step = 0; step < 12; step += 1) {
        fakeLs.releaseDrain();
      }
      assert.equal(bridge.getTelemetry().queueDepth, 0);
      assert.equal(bridge.getTelemetry().forwardedCount, 17);

      await bridge.stop();
      assert.equal(bridge.getTelemetry().running, false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('schedules automatic restart with backoff when a child exits unexpectedly', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'logstalgia-bridge-restart-'));
    try {
      const spawned: FakeChild[] = [];
      const bridge = new LogstalgiaBridge({
        logstalgiaBin: 'logstalgia',
        width: 1280,
        height: 720,
        fps: 30,
        hlsOutputDir: dir,
        hlsSegmentSeconds: 1,
        hlsPlaylistSegments: 65,
        baseRestartBackoffMs: 50,
        maxRestartBackoffMs: 100,
        spawnFn: (() => {
          const fake = createFakeChild(43000 + spawned.length, false);
          spawned.push(fake.child);
          return fake.child as unknown as ChildProcess;
        }) as unknown as typeof import('node:child_process').spawn,
      });

      await bridge.start();
      assert.equal(spawned.length, 2); // ffmpeg + logstalgia

      // Simulate unexpected crash of logstalgia
      const firstLs = spawned[1];
      assert.ok(firstLs !== undefined);
      firstLs.exitCode = 1;
      firstLs.emit('exit', 1, null);

      assert.equal(bridge.getTelemetry().restartsCount, 1);

      await new Promise((resolve) => {
        setTimeout(resolve, 90);
      });

      assert.equal(spawned.length, 4); // restarted ffmpeg + logstalgia
      assert.equal(bridge.getTelemetry().running, true);

      await bridge.stop();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
