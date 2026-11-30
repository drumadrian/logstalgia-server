import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { CheckpointLockError, FileCheckpointStore } from '../../src/kinesis/checkpoint-store.js';

describe('FileCheckpointStore', () => {
  it('persists checkpoints atomically and reloads them across restarts', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'logstalgia-cp-'));
    const cpPath = join(dir, 'nested', 'checkpoints.json');

    try {
      const store1 = new FileCheckpointStore(cpPath);
      await store1.open();
      store1.setSequenceNumber('shardId-000000000000', '00000000000000000042', 1_764_500_000_000);
      store1.markClosed('shardId-000000000001', '00000000000000000099', 1_764_500_001_000);
      await store1.flush();
      await store1.close();

      const store2 = new FileCheckpointStore(cpPath);
      await store2.open();
      const s0 = store2.get('shardId-000000000000');
      const s1 = store2.get('shardId-000000000001');
      assert.equal(s0?.sequenceNumber, '00000000000000000042');
      assert.equal(s0.closed, false);
      assert.equal(s1?.sequenceNumber, '00000000000000000099');
      assert.equal(s1.closed, true);
      assert.deepEqual(store2.getClosedShardIds(), ['shardId-000000000001']);
      await store2.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('prevents concurrent corruption via exclusive lockfile and recovers stale dead-PID locks', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'logstalgia-cp-lock-'));
    const cpPath = join(dir, 'checkpoints.json');

    try {
      const storeA = new FileCheckpointStore(cpPath);
      await storeA.open();

      const storeB = new FileCheckpointStore(cpPath);
      await assert.rejects(
        () => storeB.open(),
        (err: unknown) => err instanceof CheckpointLockError,
      );

      await storeA.close();

      // Simulate an orphaned lockfile left behind by a crashed PID
      await writeFile(
        `${cpPath}.lock`,
        JSON.stringify({ pid: 999_999_999, acquiredAtMs: Date.now() - 10_000 }),
        'utf8',
      );

      const storeC = new FileCheckpointStore(cpPath);
      await storeC.open();
      storeC.setSequenceNumber('shardId-000000000000', '00000000000000000123');
      await storeC.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('serializes concurrent flush() calls safely without temp-file collisions', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'logstalgia-cp-race-'));
    const cpPath = join(dir, 'checkpoints.json');

    try {
      const store = new FileCheckpointStore(cpPath);
      await store.open();

      const flushes: Promise<void>[] = [];
      for (let i = 0; i < 20; i += 1) {
        store.setSequenceNumber(`shardId-00000000000${i % 4}`, String(i + 1).padStart(20, '0'));
        flushes.push(store.flush());
      }
      await Promise.all(flushes);
      await store.close();

      const reloaded = new FileCheckpointStore(cpPath);
      await reloaded.open();
      assert.equal(reloaded.getAll().length, 4);
      await reloaded.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
