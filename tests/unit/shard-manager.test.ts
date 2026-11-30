import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MockKinesisStream } from '../../src/kinesis/mock-stream.js';
import { ShardManager } from '../../src/kinesis/shard-manager.js';

describe('ShardManager', () => {
  it('paginates ListShards across multiple NextToken pages', async () => {
    const mock = new MockKinesisStream({
      streamName: 'logstalgia',
      initialShardCount: 4,
      listShardsPageSize: 1,
    });
    const manager = new ShardManager(mock, 'logstalgia');

    const diff = await manager.refresh(1_764_500_000_000);
    assert.equal(diff.totalKnownShards, 4);
    assert.equal(diff.newlyDiscovered.length, 4);
    assert.equal(diff.readyToConsume.length, 4);
    assert.equal(diff.closedShards.length, 0);
  });

  it('enforces parent-before-child ordering across shard splits and unlocks children on parent closure', async () => {
    const mock = new MockKinesisStream({
      streamName: 'logstalgia',
      initialShardCount: 1,
    });
    const parentId = mock.getShardIds()[0];
    assert.ok(parentId !== undefined);

    const manager = new ShardManager(mock, 'logstalgia');
    await manager.refresh(1_764_500_000_000);
    assert.deepEqual(manager.getConsumableShardIds(), [parentId]);

    const [childA, childB] = mock.splitShard(parentId);
    const diff = await manager.refresh(1_764_500_005_000);
    assert.equal(diff.totalKnownShards, 3);
    assert.deepEqual(diff.newlyDiscovered, [childA, childB]);

    // Parent is draining; children MUST remain pending_parent until parent finishes
    assert.equal(manager.getShard(parentId)?.status, 'draining');
    assert.equal(manager.getShard(childA)?.status, 'pending_parent');
    assert.equal(manager.getShard(childB)?.status, 'pending_parent');
    assert.deepEqual(manager.getConsumableShardIds(), [parentId]);

    // Closing parent unlocks both children immediately
    const unlocked = manager.markShardClosed(parentId, 1_764_500_010_000);
    assert.deepEqual(unlocked, [childA, childB]);
    assert.equal(manager.getShard(parentId)?.status, 'closed');
    assert.equal(manager.getShard(childA)?.status, 'ready');
    assert.equal(manager.getShard(childB)?.status, 'ready');
    assert.deepEqual(manager.getConsumableShardIds(), [childA, childB]);
  });
});
