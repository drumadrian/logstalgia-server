import type { CanonicalHttpEvent } from '../schema/canonical-event.js';
import {
  classifyStatusBucket,
  compareCanonicalEvents,
  type RollingWindowStore,
  type StatusCodeBreakdown,
  type WindowMetricsSnapshot,
} from './event-window.js';

interface HeapNode {
  readonly eventTimestampMs: number;
  readonly seq: number;
  readonly event: CanonicalHttpEvent;
}

/**
 * Exact-millisecond binary min-heap rolling window implementation for MA 553
 * algorithmic benchmarking:
 * - Insert: O(log N)
 * - Expire: O(k log N) where k is the number of expired records removed
 */
export class MinHeapWindow implements RollingWindowStore {
  public readonly name = 'min-heap' as const;
  public readonly windowDurationMs: number;

  private readonly heap: HeapNode[] = [];
  private seqCounter = 0;
  private totalResponseBytes = 0;
  private newestTimestampMs: number | null = null;
  private statusCounts = {
    s2xx: 0,
    s3xx: 0,
    s4xx: 0,
    s5xx: 0,
    other: 0,
  };

  public constructor(windowDurationMs = 60_000) {
    this.windowDurationMs = windowDurationMs;
  }

  public insert(event: CanonicalHttpEvent, nowMs: number): void {
    this.expire(nowMs);
    if (event.eventTimestampMs < nowMs - this.windowDurationMs) {
      return;
    }

    this.seqCounter += 1;
    this.heap.push({
      eventTimestampMs: event.eventTimestampMs,
      seq: this.seqCounter,
      event,
    });
    this.siftUp(this.heap.length - 1);

    const bytes = event.responseBytes !== null && event.responseBytes > 0 ? event.responseBytes : 0;
    this.totalResponseBytes += bytes;
    const statusKey = classifyStatusBucket(event.statusCode);
    this.statusCounts[statusKey] += 1;
    if (this.newestTimestampMs === null || event.eventTimestampMs > this.newestTimestampMs) {
      this.newestTimestampMs = event.eventTimestampMs;
    }
  }

  public expire(nowMs: number): number {
    const cutoffMs = nowMs - this.windowDurationMs;
    let removed = 0;

    while (this.heap.length > 0) {
      const root = this.heap[0];
      if (root === undefined || root.eventTimestampMs >= cutoffMs) {
        break;
      }
      const popped = this.popRoot();
      if (popped !== undefined) {
        removed += 1;
        const bytes =
          popped.event.responseBytes !== null && popped.event.responseBytes > 0
            ? popped.event.responseBytes
            : 0;
        this.totalResponseBytes -= bytes;
        const statusKey = classifyStatusBucket(popped.event.statusCode);
        this.statusCounts[statusKey] -= 1;
      }
    }

    if (this.heap.length === 0) {
      this.newestTimestampMs = null;
    }

    return removed;
  }

  public size(): number {
    return this.heap.length;
  }

  public getEventsSnapshot(nowMs?: number): CanonicalHttpEvent[] {
    if (nowMs !== undefined) {
      this.expire(nowMs);
    }
    const events = this.heap.map((node) => node.event);
    events.sort(compareCanonicalEvents);
    return events;
  }

  public getMetrics(nowMs: number): WindowMetricsSnapshot {
    this.expire(nowMs);
    const oldest = this.heap[0]?.eventTimestampMs ?? null;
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
      eventCount: this.heap.length,
      eventsPerSec: Math.round((this.heap.length / windowSec) * 1000) / 1000,
      totalResponseBytes: this.totalResponseBytes,
      statusBreakdown,
      oldestEventTimestampMs: oldest,
      newestEventTimestampMs: this.heap.length > 0 ? this.newestTimestampMs : null,
    };
  }

  public clear(): void {
    this.heap.length = 0;
    this.totalResponseBytes = 0;
    this.newestTimestampMs = null;
    this.statusCounts = { s2xx: 0, s3xx: 0, s4xx: 0, s5xx: 0, other: 0 };
  }

  private popRoot(): HeapNode | undefined {
    const root = this.heap[0];
    if (root === undefined) {
      return undefined;
    }
    const last = this.heap.pop();
    if (this.heap.length > 0 && last !== undefined) {
      this.heap[0] = last;
      this.siftDown(0);
    }
    return root;
  }

  private compareNodes(a: HeapNode, b: HeapNode): number {
    if (a.eventTimestampMs !== b.eventTimestampMs) {
      return a.eventTimestampMs - b.eventTimestampMs;
    }
    return a.seq - b.seq;
  }

  private siftUp(index: number): void {
    let i = index;
    while (i > 0) {
      const parent = (i - 1) >>> 1;
      const cur = this.heap[i];
      const par = this.heap[parent];
      if (cur === undefined || par === undefined || this.compareNodes(cur, par) >= 0) {
        break;
      }
      this.heap[i] = par;
      this.heap[parent] = cur;
      i = parent;
    }
  }

  private siftDown(index: number): void {
    let i = index;
    const n = this.heap.length;
    while (i < n) {
      const left = (i << 1) + 1;
      const right = left + 1;
      let smallest = i;

      const cur = this.heap[smallest];
      const leftNode = left < n ? this.heap[left] : undefined;
      if (cur !== undefined && leftNode !== undefined && this.compareNodes(leftNode, cur) < 0) {
        smallest = left;
      }

      const best = this.heap[smallest];
      const rightNode = right < n ? this.heap[right] : undefined;
      if (best !== undefined && rightNode !== undefined && this.compareNodes(rightNode, best) < 0) {
        smallest = right;
      }

      if (smallest === i) {
        break;
      }
      const tmp = this.heap[i];
      const swapNode = this.heap[smallest];
      if (tmp !== undefined && swapNode !== undefined) {
        this.heap[i] = swapNode;
        this.heap[smallest] = tmp;
      }
      i = smallest;
    }
  }
}
