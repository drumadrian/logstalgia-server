import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { CanonicalHttpEvent } from '../../src/schema/canonical-event.js';
import {
  RollingWindowCoordinator,
  type ReadyRenderEvent,
  type RollingWindowStore,
} from '../../src/window/event-window.js';
import { MinHeapWindow } from '../../src/window/min-heap-window.js';
import { NaiveArrayWindow } from '../../src/window/naive-array-window.js';
import { TimeBucketRingWindow } from '../../src/window/time-bucket-window.js';

function makeEvent(
  id: string,
  eventTimestampMs: number,
  statusCode: number | null = 200,
  responseBytes = 1024,
  shardId = 'shardId-000000000000',
): CanonicalHttpEvent {
  return {
    eventId: id,
    eventTimestampMs,
    kinesisArrivalTimestampMs: eventTimestampMs + 10,
    ingestTimestampMs: eventTimestampMs + 20,
    clientIp: '198.51.100.42',
    clientHostname: 'student-laptop-01.erau.edu',
    destinationHostname: 'logstalgia.adriandrummond.com',
    httpHost: 'logstalgia.adriandrummond.com',
    httpMethod: 'GET',
    urlPath: '/api/v1/events',
    queryParamsSanitized: 'course=MA553',
    httpVersion: 'HTTP/2',
    statusCode,
    responseBytes,
    durationMs: 12.5,
    referrer: null,
    userAgent: 'TestAgent/1.0',
    extraMetadata: {},
    kinesisShardId: shardId,
    kinesisSequenceNumber: id,
    kinesisPartitionKey: 'pk',
    rawRecord: '',
  };
}

describe('RollingWindowStore algorithmic equivalence', () => {
  it('produces identical counts, status histograms, byte sums, and sorted snapshots across TimeBucketRing, MinHeap, and NaiveArray', () => {
    const windowMs = 60_000;
    const stores: RollingWindowStore[] = [
      new TimeBucketRingWindow({ windowDurationMs: windowMs, bucketWidthMs: 100 }),
      new MinHeapWindow(windowMs),
      new NaiveArrayWindow(windowMs),
    ];

    const t0 = 1_764_500_000_000; // aligned on 100 ms boundary
    const statuses = [200, 204, 304, 404, 503, null];

    // Feed 500 events spanning 0..85 seconds with out-of-order jitter up to -2.5s
    for (let i = 0; i < 500; i += 1) {
      const nowMs = t0 + i * 170;
      const jitter = (i % 7) * 350;
      const evTs = Math.max(t0, nowMs - jitter);
      const status = statuses[i % statuses.length] ?? null;
      const bytes = 256 + (i % 13) * 128;
      const ev = makeEvent(`ev-${String(i).padStart(4, '0')}`, evTs, status, bytes);

      for (const store of stores) {
        store.insert(ev, nowMs);
      }
    }

    // Check exact equivalence at an aligned 100 ms query timestamp
    const checkNowMs = t0 + 90_000;
    const baseline = stores[2];
    assert.ok(baseline !== undefined);
    const baselineMetrics = baseline.getMetrics(checkNowMs);
    const baselineIds = baseline.getEventsSnapshot(checkNowMs).map((e) => e.eventId);

    for (const store of stores) {
      const metrics = store.getMetrics(checkNowMs);
      const ids = store.getEventsSnapshot(checkNowMs).map((e) => e.eventId);

      assert.deepEqual(ids, baselineIds, `snapshot mismatch for ${store.name}`);
      assert.equal(metrics.eventCount, baselineMetrics.eventCount, `count mismatch for ${store.name}`);
      assert.equal(
        metrics.totalResponseBytes,
        baselineMetrics.totalResponseBytes,
        `bytes mismatch for ${store.name}`,
      );
      assert.deepEqual(
        metrics.statusBreakdown,
        baselineMetrics.statusBreakdown,
        `status breakdown mismatch for ${store.name}`,
      );
      assert.equal(metrics.oldestEventTimestampMs, baselineMetrics.oldestEventTimestampMs);
      assert.equal(metrics.newestEventTimestampMs, baselineMetrics.newestEventTimestampMs);
    }

    // Advance past a 65-second idle gap: all three windows must expire cleanly to 0
    const afterIdleMs = checkNowMs + 65_000;
    for (const store of stores) {
      store.expire(afterIdleMs);
      assert.equal(store.size(), 0, `${store.name} should be empty after 65s idle gap`);
      const m = store.getMetrics(afterIdleMs);
      assert.equal(m.eventCount, 0);
      assert.equal(m.totalResponseBytes, 0);
      assert.equal(m.oldestEventTimestampMs, null);
      assert.equal(m.newestEventTimestampMs, null);
    }
  });
});

describe('RollingWindowCoordinator', () => {
  it('reorders out-of-order cross-shard events within REORDER_WATERMARK_MS before emitting', () => {
    const emitted: ReadyRenderEvent[] = [];
    const coord = new RollingWindowCoordinator({
      store: new TimeBucketRingWindow({ windowDurationMs: 60_000, bucketWidthMs: 100 }),
      reorderWatermarkMs: 500,
      onReady: (item) => emitted.push(item),
    });

    const base = 1_764_500_000_000;
    // Arrive out of order from two shards at wall clock = base + 400
    assert.equal(coord.ingest(makeEvent('e3', base + 300, 200, 100, 'shard-1'), base + 400).status, 'buffered');
    assert.equal(coord.ingest(makeEvent('e1', base + 100, 200, 100, 'shard-0'), base + 400).status, 'buffered');
    assert.equal(coord.ingest(makeEvent('e2', base + 200, 200, 100, 'shard-1'), base + 400).status, 'buffered');
    assert.equal(emitted.length, 0);

    // Advance wall clock past watermark for e1 and e2 (watermark = base + 250)
    const batch1 = coord.advance(base + 750);
    assert.deepEqual(
      batch1.map((r) => r.event.eventId),
      ['e1', 'e2'],
    );
    assert.equal(batch1.every((r) => !r.isLate), true);

    // Advance wall clock past watermark for e3 (watermark = base + 350)
    const batch2 = coord.advance(base + 850);
    assert.deepEqual(
      batch2.map((r) => r.event.eventId),
      ['e3'],
    );
    assert.deepEqual(
      emitted.map((r) => r.event.eventId),
      ['e1', 'e2', 'e3'],
    );
  });

  it('suppresses duplicates, clamps late arrivals into the live clock, and drops expired-on-arrival events', () => {
    const coord = new RollingWindowCoordinator({
      store: new TimeBucketRingWindow({ windowDurationMs: 60_000, bucketWidthMs: 100 }),
      reorderWatermarkMs: 500,
    });

    const now = 1_764_500_100_000;

    // 1) Normal on-time event + duplicate replay
    const e1 = makeEvent('dup-1', now - 100);
    assert.equal(coord.ingest(e1, now).status, 'buffered');
    assert.equal(coord.ingest(e1, now + 50).status, 'duplicate');

    // 2) Late-arriving event (15 seconds old, inside 60s window but behind 500ms watermark)
    const lateEvent = makeEvent('late-1', now - 15_000);
    const lateOut = coord.ingest(lateEvent, now);
    assert.equal(lateOut.status, 'emitted_late');
    assert.equal(lateOut.readyEvents.length, 1);
    assert.equal(lateOut.readyEvents[0]?.isLate, true);
    assert.equal(lateOut.readyEvents[0].renderTimestampMs, now);

    // 3) Expired-on-arrival event (75 seconds old, outside 60s window)
    const expiredEvent = makeEvent('old-1', now - 75_000);
    const expOut = coord.ingest(expiredEvent, now);
    assert.equal(expOut.status, 'expired_on_arrival');
    assert.equal(expOut.readyEvents.length, 0);

    const telemetry = coord.getTelemetry(now);
    assert.equal(telemetry.ingestedCount, 2); // dup-1 + late-1 only
    assert.equal(telemetry.duplicateEventsCount, 1);
    assert.equal(telemetry.lateEventsCount, 1);
    assert.equal(telemetry.expiredOnArrivalCount, 1);
    assert.equal(telemetry.window.eventCount, 2);
  });

  it('supports zero-watermark lowest-latency emission mode', () => {
    const coord = new RollingWindowCoordinator({
      store: new MinHeapWindow(60_000),
      reorderWatermarkMs: 0,
    });

    const now = 1_764_500_200_000;
    const onTime = coord.ingest(makeEvent('now-1', now), now);
    assert.equal(onTime.status, 'emitted');
    assert.equal(onTime.readyEvents[0]?.renderTimestampMs, now);
    assert.equal(onTime.readyEvents[0].isLate, false);

    const behind = coord.ingest(makeEvent('behind-1', now - 2_000), now);
    assert.equal(behind.status, 'emitted_late');
    assert.equal(behind.readyEvents[0]?.renderTimestampMs, now);
    assert.equal(behind.readyEvents[0].isLate, true);
  });
});
