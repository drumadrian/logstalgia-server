import type { CanonicalHttpEvent } from '../schema/canonical-event.js';
import {
  classifyStatusBucket,
  compareCanonicalEvents,
  type RollingWindowStore,
  type StatusCodeBreakdown,
  type WindowMetricsSnapshot,
} from './event-window.js';

interface BucketSlot {
  bucketId: number;
  events: CanonicalHttpEvent[];
  s2xx: number;
  s3xx: number;
  s4xx: number;
  s5xx: number;
  other: number;
  responseBytes: number;
}

export interface TimeBucketRingOptions {
  readonly windowDurationMs?: number;
  /**
   * Width of each time bucket in milliseconds. Default: 100 ms (600 buckets
   * for a 60,000 ms rolling window, plus 1 active boundary slot to prevent
   * premature eviction of live edge timestamps).
   */
  readonly bucketWidthMs?: number;
}

function createEmptySlot(): BucketSlot {
  return {
    bucketId: -1,
    events: [],
    s2xx: 0,
    s3xx: 0,
    s4xx: 0,
    s5xx: 0,
    other: 0,
    responseBytes: 0,
  };
}

/**
 * Primary production 60-second rolling window implementation:
 * Fixed-size ring buffer of time buckets (default 600 × 100 ms + 1 active slot).
 * - Insert: O(1) amortized (direct slot index + incremental counter update)
 * - Expire: O(1) per elapsed bucket (bulk slot reset without per-event scans)
 * - Minimal V8 GC churn: bucket arrays are reused via `events.length = 0`.
 */
export class TimeBucketRingWindow implements RollingWindowStore {
  public readonly name = 'time-bucket-ring' as const;
  public readonly windowDurationMs: number;
  public readonly bucketWidthMs: number;
  public readonly activeBucketSpan: number;
  private readonly ringCapacity: number;
  private readonly slots: BucketSlot[];

  private headBucketId: number | null = null;
  private totalCount = 0;
  private totalResponseBytes = 0;
  private statusCounts = {
    s2xx: 0,
    s3xx: 0,
    s4xx: 0,
    s5xx: 0,
    other: 0,
  };

  public constructor(options: TimeBucketRingOptions = {}) {
    this.windowDurationMs = options.windowDurationMs ?? 60_000;
    this.bucketWidthMs = Math.max(1, options.bucketWidthMs ?? 100);
    this.activeBucketSpan = Math.max(1, Math.ceil(this.windowDurationMs / this.bucketWidthMs));
    // Allocate activeBucketSpan + 1 slots so the partial boundary bucket
    // `[cutoffBucketId]` never collides with `headBucketId`.
    this.ringCapacity = this.activeBucketSpan + 1;
    this.slots = Array.from({ length: this.ringCapacity }, () => createEmptySlot());
  }

  public insert(event: CanonicalHttpEvent, nowMs: number): void {
    this.advanceHead(nowMs);
    if (this.headBucketId === null) {
      return;
    }

    const cutoffMs = nowMs - this.windowDurationMs;
    if (event.eventTimestampMs < cutoffMs) {
      return;
    }

    const rawBucketId = Math.floor(event.eventTimestampMs / this.bucketWidthMs);
    const minBucketId = Math.floor(cutoffMs / this.bucketWidthMs);
    const clampedBucketId = Math.max(minBucketId, Math.min(this.headBucketId, rawBucketId));

    const slot = this.getSlotForBucket(clampedBucketId);
    if (slot.bucketId !== clampedBucketId) {
      this.resetSlot(slot, clampedBucketId);
    }

    slot.events.push(event);
    const bytes = event.responseBytes !== null && event.responseBytes > 0 ? event.responseBytes : 0;
    slot.responseBytes += bytes;
    this.totalResponseBytes += bytes;

    const statusKey = classifyStatusBucket(event.statusCode);
    slot[statusKey] += 1;
    this.statusCounts[statusKey] += 1;
    this.totalCount += 1;
  }

  public expire(nowMs: number): number {
    if (this.headBucketId === null) {
      return 0;
    }

    const prevHead = this.headBucketId;
    const newHead = Math.floor(nowMs / this.bucketWidthMs);
    const cutoffBucketId = Math.floor((nowMs - this.windowDurationMs) / this.bucketWidthMs);

    if (newHead < prevHead) {
      return 0;
    }

    let expired = 0;

    if (newHead - prevHead >= this.ringCapacity) {
      // Idle gap >= full window: bulk reset every slot in O(ringCapacity)
      expired = this.totalCount;
      for (const slot of this.slots) {
        if (slot.events.length > 0) {
          this.resetSlot(slot, -1);
        } else {
          slot.bucketId = -1;
        }
      }
      this.headBucketId = newHead;
      return expired;
    }

    // Advance bucket-by-bucket over only the newly elapsed buckets: O(deltaBuckets)
    for (let b = prevHead + 1; b <= newHead; b += 1) {
      const slot = this.getSlotForBucket(b);
      if (slot.bucketId !== -1 && slot.bucketId < cutoffBucketId) {
        expired += slot.events.length;
        this.resetSlot(slot, b);
      } else if (slot.bucketId !== b) {
        // Retire overwritten slot even if empty
        if (slot.events.length > 0) {
          expired += slot.events.length;
        }
        this.resetSlot(slot, b);
      }
    }

    // Also clear any straggling bucket strictly older than cutoffBucketId
    const oldMin = Math.max(0, prevHead - this.activeBucketSpan);
    for (let b = oldMin; b < cutoffBucketId; b += 1) {
      const slot = this.getSlotForBucket(b);
      if (slot.bucketId === b) {
        expired += slot.events.length;
        this.resetSlot(slot, -1);
      }
    }

    this.headBucketId = newHead;
    return expired;
  }

  public size(): number {
    return this.totalCount;
  }

  public getEventsSnapshot(nowMs?: number): CanonicalHttpEvent[] {
    const cutoffMs = nowMs !== undefined ? nowMs - this.windowDurationMs : null;
    const collected: CanonicalHttpEvent[] = [];
    for (const slot of this.slots) {
      if (slot.bucketId === -1 || slot.events.length === 0) {
        continue;
      }
      for (const ev of slot.events) {
        if (cutoffMs === null || ev.eventTimestampMs >= cutoffMs) {
          collected.push(ev);
        }
      }
    }
    collected.sort(compareCanonicalEvents);
    return collected;
  }

  public getMetrics(nowMs: number): WindowMetricsSnapshot {
    this.expire(nowMs);

    let oldest: number | null = null;
    let newest: number | null = null;
    for (const slot of this.slots) {
      if (slot.bucketId === -1 || slot.events.length === 0) {
        continue;
      }
      for (const ev of slot.events) {
        if (oldest === null || ev.eventTimestampMs < oldest) {
          oldest = ev.eventTimestampMs;
        }
        if (newest === null || ev.eventTimestampMs > newest) {
          newest = ev.eventTimestampMs;
        }
      }
    }

    const statusBreakdown: StatusCodeBreakdown = {
      s2xx: this.statusCounts.s2xx,
      s3xx: this.statusCounts.s3xx,
      s4xx: this.statusCounts.s4xx,
      s5xx: this.statusCounts.s5xx,
      other: this.statusCounts.other,
    };

    const windowSec = this.windowDurationMs / 1000;
    return {
      implementation: this.name,
      windowDurationMs: this.windowDurationMs,
      eventCount: this.totalCount,
      eventsPerSec: Math.round((this.totalCount / windowSec) * 1000) / 1000,
      totalResponseBytes: this.totalResponseBytes,
      statusBreakdown,
      oldestEventTimestampMs: oldest,
      newestEventTimestampMs: newest,
    };
  }

  public clear(): void {
    for (const slot of this.slots) {
      slot.events.length = 0;
      slot.bucketId = -1;
      slot.s2xx = 0;
      slot.s3xx = 0;
      slot.s4xx = 0;
      slot.s5xx = 0;
      slot.other = 0;
      slot.responseBytes = 0;
    }
    this.headBucketId = null;
    this.totalCount = 0;
    this.totalResponseBytes = 0;
    this.statusCounts = { s2xx: 0, s3xx: 0, s4xx: 0, s5xx: 0, other: 0 };
  }

  private advanceHead(nowMs: number): void {
    const targetHead = Math.floor(nowMs / this.bucketWidthMs);
    if (this.headBucketId === null) {
      this.headBucketId = targetHead;
      return;
    }
    if (targetHead > this.headBucketId) {
      this.expire(nowMs);
    }
  }

  private getSlotForBucket(bucketId: number): BucketSlot {
    const idx = ((bucketId % this.ringCapacity) + this.ringCapacity) % this.ringCapacity;
    const slot = this.slots[idx];
    if (slot === undefined) {
      throw new Error(`Invalid ring slot index ${idx}`);
    }
    return slot;
  }

  private resetSlot(slot: BucketSlot, nextBucketId: number): void {
    if (slot.events.length > 0) {
      this.totalCount -= slot.events.length;
      this.totalResponseBytes -= slot.responseBytes;
      this.statusCounts.s2xx -= slot.s2xx;
      this.statusCounts.s3xx -= slot.s3xx;
      this.statusCounts.s4xx -= slot.s4xx;
      this.statusCounts.s5xx -= slot.s5xx;
      this.statusCounts.other -= slot.other;
      // Reuse existing array backing store to reduce V8 GC pressure
      slot.events.length = 0;
    }
    slot.bucketId = nextBucketId;
    slot.s2xx = 0;
    slot.s3xx = 0;
    slot.s4xx = 0;
    slot.s5xx = 0;
    slot.other = 0;
    slot.responseBytes = 0;
  }
}
