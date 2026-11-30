import type { CanonicalHttpEvent } from '../schema/canonical-event.js';
import {
  classifyStatusBucket,
  compareCanonicalEvents,
  type RollingWindowStore,
  type StatusCodeBreakdown,
  type WindowMetricsSnapshot,
} from './event-window.js';

/**
 * Baseline O(N log N) naive array rolling window implementation for MA 553
 * comparative performance benchmarking against `MinHeapWindow` O(log N) and
 * `TimeBucketRingWindow` O(1).
 */
export class NaiveArrayWindow implements RollingWindowStore {
  public readonly name = 'naive-array' as const;
  public readonly windowDurationMs: number;
  private events: CanonicalHttpEvent[] = [];

  public constructor(windowDurationMs = 60_000) {
    this.windowDurationMs = windowDurationMs;
  }

  public insert(event: CanonicalHttpEvent, nowMs: number): void {
    if (event.eventTimestampMs < nowMs - this.windowDurationMs) {
      this.expire(nowMs);
      return;
    }
    this.events.push(event);
    this.events.sort(compareCanonicalEvents);
    this.expire(nowMs);
  }

  public expire(nowMs: number): number {
    const cutoffMs = nowMs - this.windowDurationMs;
    const before = this.events.length;
    if (before === 0) {
      return 0;
    }
    this.events = this.events.filter((ev) => ev.eventTimestampMs >= cutoffMs);
    return before - this.events.length;
  }

  public size(): number {
    return this.events.length;
  }

  public getEventsSnapshot(nowMs?: number): CanonicalHttpEvent[] {
    if (nowMs !== undefined) {
      this.expire(nowMs);
    }
    const copy = [...this.events];
    copy.sort(compareCanonicalEvents);
    return copy;
  }

  public getMetrics(nowMs: number): WindowMetricsSnapshot {
    this.expire(nowMs);

    const statusCounts = { s2xx: 0, s3xx: 0, s4xx: 0, s5xx: 0, other: 0 };
    let totalResponseBytes = 0;
    let oldest: number | null = null;
    let newest: number | null = null;

    for (const ev of this.events) {
      const key = classifyStatusBucket(ev.statusCode);
      statusCounts[key] += 1;
      if (ev.responseBytes !== null && ev.responseBytes > 0) {
        totalResponseBytes += ev.responseBytes;
      }
      if (oldest === null || ev.eventTimestampMs < oldest) {
        oldest = ev.eventTimestampMs;
      }
      if (newest === null || ev.eventTimestampMs > newest) {
        newest = ev.eventTimestampMs;
      }
    }

    const statusBreakdown: StatusCodeBreakdown = statusCounts;
    const windowSec = this.windowDurationMs / 1000;
    return {
      implementation: this.name,
      windowDurationMs: this.windowDurationMs,
      eventCount: this.events.length,
      eventsPerSec: Math.round((this.events.length / windowSec) * 1000) / 1000,
      totalResponseBytes,
      statusBreakdown,
      oldestEventTimestampMs: oldest,
      newestEventTimestampMs: newest,
    };
  }

  public clear(): void {
    this.events = [];
  }
}
