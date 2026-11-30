import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { FileCheckpointStore } from '../../src/kinesis/checkpoint-store.js';
import { KinesisConsumer } from '../../src/kinesis/consumer.js';
import { MockKinesisStream } from '../../src/kinesis/mock-stream.js';
import {
  formatLogstalgiaLine,
  UPSTREAM_LOGSTALGIA_CUSTOM_REGEX,
} from '../../src/schema/sanitizer.js';
import { RollingWindowCoordinator, type ReadyRenderEvent } from '../../src/window/event-window.js';
import { TimeBucketRingWindow } from '../../src/window/time-bucket-window.js';

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3000,
  stepMs = 15,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, stepMs);
    });
  }
  throw new Error(`Condition was not met within ${timeoutMs} ms`);
}

describe('End-to-end MockKinesisStream -> Consumer -> RollingWindow -> Logstalgia formatter', () => {
  it('handles unmasked hostnames, throttling, expired iterators, duplicates, shard splits, restarts, and idle periods', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'logstalgia-int-'));
    const cpPath = join(dir, 'checkpoints.json');

    try {
      let virtualNowMs = 1_764_500_000_000;
      const nowFn = (): number => virtualNowMs;

      const mock = new MockKinesisStream({
        streamName: 'logstalgia',
        initialShardCount: 2,
        listShardsPageSize: 1,
        nowFn,
      });

      const [shard0, shard1] = mock.getShardIds();
      assert.ok(shard0 !== undefined && shard1 !== undefined);

      // Seed records across 2 shards with out-of-order timestamps + unmasked hostnames + IP fallback
      mock.putRecord(
        'student-laptop-01.erau.edu',
        JSON.stringify({
          requestId: 'req-002',
          timestamp: virtualNowMs + 200,
          clientIp: '198.51.100.11',
          clientHostname: 'student-laptop-01.erau.edu',
          httpHost: 'logstalgia.adriandrummond.com',
          method: 'GET',
          path: '/api/v1/live?course=MA553',
          status: 200,
          bytes: 4096,
        }),
        { shardId: shard0, approximateArrivalTimestampMs: virtualNowMs + 210 },
      );

      mock.putRecord(
        '2001:db8:abcd::42',
        JSON.stringify({
          requestId: 'req-001',
          timestamp: virtualNowMs + 100,
          clientIp: '2001:db8:abcd::42',
          httpHost: 'api.logstalgia.adriandrummond.com',
          method: 'POST',
          path: '/api/v1/submit?lab=3',
          status: 201,
          bytes: 512,
        }),
        { shardId: shard1, approximateArrivalTimestampMs: virtualNowMs + 110 },
      );

      // Inject real-world AWS Kinesis faults + duplicate replay on shard0
      mock.injectThrottle(shard0, 1);
      mock.injectExpiredIterator(shard1, 1);
      mock.injectTransientError(shard0, 1);
      mock.injectDuplicateDelivery(shard0, 0);

      const emittedLines: string[] = [];
      const emittedEvents: ReadyRenderEvent[] = [];
      const coordinator = new RollingWindowCoordinator({
        store: new TimeBucketRingWindow({ windowDurationMs: 60_000, bucketWidthMs: 100 }),
        reorderWatermarkMs: 500,
        onReady: (ready) => {
          emittedEvents.push(ready);
          emittedLines.push(
            formatLogstalgiaLine(ready.event, {
              privacyMasking: 'none',
              ipPrivacyMode: 'full',
              renderTimestampMs: ready.renderTimestampMs,
            }),
          );
        },
      });

      const store1 = new FileCheckpointStore(cpPath);
      const consumer1 = new KinesisConsumer({
        client: mock,
        checkpointStore: store1,
        streamName: 'logstalgia',
        recordFormat: 'auto',
        privacyMasking: 'none',
        stripQuery: false,
        initialPosition: 'TRIM_HORIZON',
        pollIntervalMs: 20,
        shardDiscoveryIntervalMs: 60,
        baseBackoffMs: 10,
        maxBackoffMs: 40,
        randomFn: () => 0.5,
        nowFn,
        onEvents: (events) => {
          for (const ev of events) {
            coordinator.ingest(ev, nowFn());
          }
        },
      });

      await consumer1.start();

      // Wait for initial 2 unique records + 1 duplicate replay + fault recovery
      await waitForCondition(() => {
        const t = coordinator.getTelemetry(nowFn());
        const ct = consumer1.getTelemetry();
        return (
          t.ingestedCount === 2 &&
          t.duplicateEventsCount === 1 &&
          ct.throttledCount >= 1 &&
          ct.expiredIteratorCount >= 1 &&
          ct.transientErrorCount >= 1
        );
      });

      // Advance clock past watermark -> req-001 (ts +100) MUST precede req-002 (ts +200)!
      virtualNowMs += 800;
      coordinator.advance(virtualNowMs);
      assert.equal(emittedEvents.length, 2);
      assert.equal(emittedEvents[0]?.event.clientIp, '2001:db8:abcd::42');
      assert.equal(emittedEvents[1]?.event.clientHostname, 'student-laptop-01.erau.edu');

      // Verify full unmasked Logstalgia lines (zero /24 or /48 masking, full query & vhost)
      const line0 = emittedLines[0] ?? '';
      const line1 = emittedLines[1] ?? '';
      assert.match(line0, UPSTREAM_LOGSTALGIA_CUSTOM_REGEX);
      assert.match(line1, UPSTREAM_LOGSTALGIA_CUSTOM_REGEX);
      assert.equal(line0.split('|')[1], '2001:db8:abcd::42');
      assert.equal(line0.split('|')[2], '/api/v1/submit?lab=3');
      assert.equal(line0.split('|')[9], 'api.logstalgia.adriandrummond.com');
      assert.equal(line1.split('|')[1], 'student-laptop-01.erau.edu');
      assert.equal(line1.split('|')[2], '/api/v1/live?course=MA553');
      assert.equal(line1.split('|')[9], 'logstalgia.adriandrummond.com');

      // Trigger dynamic shard split on shard0 -> parent drains/closes -> child shards unlock
      const [childA, childB] = mock.splitShard(shard0);
      mock.putRecord(
        'lab-workstation-04.campus.local',
        JSON.stringify({
          requestId: 'req-003',
          timestamp: virtualNowMs,
          clientIp: '203.0.113.55',
          clientHostname: 'lab-workstation-04.campus.local',
          httpHost: 'logstalgia.adriandrummond.com',
          method: 'GET',
          path: '/docs/syllabus',
          status: 200,
          bytes: 1200,
        }),
        { shardId: childA, approximateArrivalTimestampMs: virtualNowMs },
      );
      mock.putRecord(
        'faculty-mbp.erau.edu',
        JSON.stringify({
          requestId: 'req-004',
          timestamp: virtualNowMs + 50,
          clientIp: '192.0.2.99',
          clientHostname: 'faculty-mbp.erau.edu',
          httpHost: 'cdn.logstalgia.adriandrummond.com',
          method: 'GET',
          path: '/hls/stream.m3u8',
          status: 200,
          bytes: 400,
        }),
        { shardId: childB, approximateArrivalTimestampMs: virtualNowMs + 50 },
      );

      await waitForCondition(() => coordinator.getTelemetry(nowFn()).ingestedCount === 4);
      assert.equal(store1.get(shard0)?.closed, true);

      // Graceful shutdown of consumer1 (flushes checkpoints & releases lockfile)
      await consumer1.stop();

      // Simulate restart: start consumer2 against SAME checkpoint file; earlier records MUST NOT replay
      const postRestartEvents: string[] = [];
      const store2 = new FileCheckpointStore(cpPath);
      const consumer2 = new KinesisConsumer({
        client: mock,
        checkpointStore: store2,
        streamName: 'logstalgia',
        recordFormat: 'auto',
        privacyMasking: 'none',
        stripQuery: false,
        initialPosition: 'TRIM_HORIZON',
        pollIntervalMs: 20,
        shardDiscoveryIntervalMs: 60,
        nowFn,
        onEvents: (events) => {
          for (const ev of events) {
            postRestartEvents.push(ev.eventId);
            coordinator.ingest(ev, nowFn());
          }
        },
      });

      await consumer2.start();
      // Put one new post-restart record on childA
      virtualNowMs += 1000;
      mock.putRecord(
        'hpc-node-02.erau.edu',
        JSON.stringify({
          requestId: 'req-005',
          timestamp: virtualNowMs,
          clientIp: '198.51.100.77',
          clientHostname: 'hpc-node-02.erau.edu',
          httpHost: 'logstalgia.adriandrummond.com',
          method: 'GET',
          path: '/benchmarks',
          status: 200,
          bytes: 800,
        }),
        { shardId: childA, approximateArrivalTimestampMs: virtualNowMs },
      );

      await waitForCondition(() => postRestartEvents.length === 1);
      assert.equal(coordinator.getTelemetry(nowFn()).ingestedCount, 5);
      // Confirm ZERO replay of earlier 4 records across restart
      assert.equal(postRestartEvents.length, 1);

      // Simulate 65-second idle period: consumer stays healthy, window drains to 0
      virtualNowMs += 65_000;
      coordinator.advance(virtualNowMs);
      await waitForCondition(() => (consumer2.getTelemetry().lastPollTimestampMs ?? 0) >= virtualNowMs);
      assert.equal(consumer2.getTelemetry().running, true);
      assert.ok(consumer2.getTelemetry().idleDurationMs >= 65_000);
      assert.equal(coordinator.getTelemetry(virtualNowMs).window.eventCount, 0);

      await consumer2.stop();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
