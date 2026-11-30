import { mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises';
import { dirname } from 'node:path';

export interface ShardCheckpoint {
  readonly shardId: string;
  readonly sequenceNumber: string | null;
  readonly closed: boolean;
  readonly updatedAtMs: number;
}

interface CheckpointFileDocument {
  readonly version: 1;
  readonly updatedAtMs: number;
  readonly shards: Record<string, ShardCheckpoint>;
}

export class CheckpointLockError extends Error {
  public readonly lockPath: string;

  public constructor(lockPath: string, message: string) {
    super(`Checkpoint lock error (${lockPath}): ${message}`);
    this.name = 'CheckpointLockError';
    this.lockPath = lockPath;
  }
}

export interface CheckpointStoreOptions {
  /**
   * Optional threshold (ms) after which an orphaned lock file from a dead PID
   * is considered stale. Default: 300000 ms (5 minutes).
   */
  readonly staleLockMs?: number;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

/**
 * Atomic, durable local JSON checkpoint store guarded by an exclusive lockfile.
 * Persistence writes to a sibling temporary file, calls `fsync`, and atomically
 * replaces the target checkpoint file via POSIX `rename`.
 */
export class FileCheckpointStore {
  private readonly filePath: string;
  private readonly lockPath: string;
  private readonly staleLockMs: number;
  private readonly checkpoints = new Map<string, ShardCheckpoint>();
  private lockHeld = false;
  private tempCounter = 0;
  private flushChain: Promise<void> = Promise.resolve();

  public constructor(filePath: string, options: CheckpointStoreOptions = {}) {
    this.filePath = filePath;
    this.lockPath = `${filePath}.lock`;
    this.staleLockMs = options.staleLockMs ?? 300_000;
  }

  public get path(): string {
    return this.filePath;
  }

  /**
   * Acquires the exclusive lockfile and loads existing shard checkpoints from disk.
   */
  public async open(): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    await this.acquireLock();
    await this.loadFromDisk();
  }

  public get(shardId: string): ShardCheckpoint | undefined {
    return this.checkpoints.get(shardId);
  }

  public getAll(): readonly ShardCheckpoint[] {
    return Array.from(this.checkpoints.values());
  }

  public getClosedShardIds(): readonly string[] {
    const closed: string[] = [];
    for (const cp of this.checkpoints.values()) {
      if (cp.closed) {
        closed.push(cp.shardId);
      }
    }
    return closed;
  }

  public setSequenceNumber(shardId: string, sequenceNumber: string, nowMs = Date.now()): void {
    const existing = this.checkpoints.get(shardId);
    this.checkpoints.set(shardId, {
      shardId,
      sequenceNumber,
      closed: existing?.closed ?? false,
      updatedAtMs: nowMs,
    });
  }

  public markClosed(shardId: string, lastSequenceNumber?: string | null, nowMs = Date.now()): void {
    const existing = this.checkpoints.get(shardId);
    this.checkpoints.set(shardId, {
      shardId,
      sequenceNumber: lastSequenceNumber ?? existing?.sequenceNumber ?? null,
      closed: true,
      updatedAtMs: nowMs,
    });
  }

  /**
   * Atomically flushes the current checkpoint map to disk (serialized across
   * concurrent shard workers to prevent temp-file races).
   */
  public async flush(): Promise<void> {
    if (!this.lockHeld) {
      throw new CheckpointLockError(this.lockPath, 'cannot flush before open() acquires lock');
    }

    const nextFlush = this.flushChain.then(() => this.writeAtomically());
    this.flushChain = nextFlush.catch(() => {
      // Keep chain recoverable for subsequent flushes
    });
    await nextFlush;
  }

  /**
   * Flushes pending state and releases the exclusive lockfile cleanly.
   */
  public async close(): Promise<void> {
    if (!this.lockHeld) {
      return;
    }
    try {
      await this.flush();
    } finally {
      this.lockHeld = false;
      await rm(this.lockPath, { force: true });
    }
  }

  private async acquireLock(): Promise<void> {
    if (this.lockHeld) {
      return;
    }

    const lockPayload = JSON.stringify({
      pid: process.pid,
      acquiredAtMs: Date.now(),
      filePath: this.filePath,
    });

    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const handle = await open(this.lockPath, 'wx', 0o600);
        try {
          await handle.writeFile(`${lockPayload}\n`, 'utf8');
          await handle.sync();
        } finally {
          await handle.close();
        }
        this.lockHeld = true;
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST') {
          throw err;
        }

        const recovered = await this.tryClearStaleLock();
        if (!recovered) {
          throw new CheckpointLockError(
            this.lockPath,
            'another consumer instance currently holds the checkpoint lock',
          );
        }
      }
    }

    throw new CheckpointLockError(this.lockPath, 'failed to acquire exclusive lock');
  }

  private async tryClearStaleLock(): Promise<boolean> {
    try {
      const [content, info] = await Promise.all([
        readFile(this.lockPath, 'utf8'),
        stat(this.lockPath),
      ]);
      const parsed = JSON.parse(content) as { pid?: unknown; acquiredAtMs?: unknown };
      const pid = typeof parsed.pid === 'number' ? parsed.pid : -1;
      const ageMs = Date.now() - info.mtimeMs;

      if (!isProcessAlive(pid) || ageMs > this.staleLockMs) {
        await rm(this.lockPath, { force: true });
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  private async loadFromDisk(): Promise<void> {
    this.checkpoints.clear();
    let raw: string;
    try {
      raw = await readFile(this.filePath, 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        return;
      }
      throw err;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Corrupted checkpoint file at ${this.filePath}: ${msg}`);
    }

    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      !('shards' in parsed) ||
      typeof parsed.shards !== 'object' ||
      parsed.shards === null
    ) {
      throw new Error(`Invalid checkpoint file structure at ${this.filePath}`);
    }

    const shardsObj = parsed.shards as Record<string, unknown>;
    for (const [shardId, rawEntry] of Object.entries(shardsObj)) {
      if (rawEntry === null || typeof rawEntry !== 'object') {
        continue;
      }
      const entry = rawEntry as Partial<ShardCheckpoint>;
      if (typeof entry.shardId === 'string' && typeof entry.updatedAtMs === 'number') {
        this.checkpoints.set(shardId, {
          shardId: entry.shardId,
          sequenceNumber: typeof entry.sequenceNumber === 'string' ? entry.sequenceNumber : null,
          closed: entry.closed === true,
          updatedAtMs: entry.updatedAtMs,
        });
      }
    }
  }

  private async writeAtomically(): Promise<void> {
    const shardsRecord: Record<string, ShardCheckpoint> = {};
    for (const [shardId, cp] of this.checkpoints.entries()) {
      shardsRecord[shardId] = cp;
    }

    const doc: CheckpointFileDocument = {
      version: 1,
      updatedAtMs: Date.now(),
      shards: shardsRecord,
    };

    this.tempCounter += 1;
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${this.tempCounter}`;
    const handle = await open(tmpPath, 'w', 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(doc, null, 2)}\n`, 'utf8');
      await handle.sync();
    } catch (err) {
      await handle.close();
      await rm(tmpPath, { force: true });
      throw err;
    }
    await handle.close();
    await rename(tmpPath, this.filePath);
  }
}
