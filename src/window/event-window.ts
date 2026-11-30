import type { CanonicalHttpEvent } from '../schema/canonical-event.js';

export type WindowImplementationName = 'time-bucket-ring' | 'min-heap' | 'naive-array';

export interface StatusCodeBreakdown {
  readonly s2xx: number;
  readonly s3xx: number;
  readonly s4xx: number;
  readonly s5xx: number;
  readonly other: number;
}

export interface WindowMetricsSnapshot {
  readonly implementation: WindowImplementationName;
  readonly windowDurationMs: number;
  readonly eventCount: number;
  readonly eventsPerSec: number;
  readonly totalResponseBytes: number;
  readonly statusBreakdown: StatusCodeBreakdown;
  readonly oldestEventTimestampMs: number | null;
  readonly newestEventTimestampMs: number | null;
}

/**
 * Common interface shared by all 60-second rolling event window implementations
 * so production and MA 553 benchmark harnesses can swap and verify equivalence
 * across `TimeBucketRingWindow` O(1), `MinHeapWindow` O(log N), and
 * `NaiveArrayWindow` O(N log N).
 */
export interface RollingWindowStore {
  readonly name: WindowImplementationName;
  readonly windowDurationMs: number;
  insert(event: CanonicalHttpEvent, nowMs: number): void;
  expire(nowMs: number): number;
  size(): number;
  getEventsSnapshot(nowMs?: number): CanonicalHttpEvent[];
  getMetrics(nowMs: number): WindowMetricsSnapshot;
  clear(): void;
}

export interface ReadyRenderEvent {
  readonly event: CanonicalHttpEvent;
  /**
   * Timestamp (ms) passed to Logstalgia when rendering. Equals
   * `event.eventTimestampMs` for on-time events, or clamped to `nowMs` for
   * late-arriving events so Logstalgia `--sync` never silently drops them.
   */
  readonly renderTimestampMs: number;
  readonly isLate: boolean;
}

export type IngestOutcomeStatus =
  | 'buffered'
  | 'emitted'
  | 'emitted_late'
  | 'duplicate'
  | 'expired_on_arrival';

export interface IngestOutcome {
  readonly status: IngestOutcomeStatus;
  readonly readyEvents: readonly ReadyRenderEvent[];
}

export interface CoordinatorTelemetrySnapshot {
  readonly implementation: WindowImplementationName;
  readonly windowDurationMs: number;
  readonly reorderWatermarkMs: number;
  readonly ingestedCount: number;
  readonly duplicateEventsCount: number;
  readonly lateEventsCount: number;
  readonly expiredOnArrivalCount: number;
  readonly emittedToRendererCount: number;
  readonly reorderBufferSize: number;
  readonly dedupMapSize: number;
  readonly window: WindowMetricsSnapshot;
}

export interface RollingWindowCoordinatorOptions {
  readonly store: RollingWindowStore;
  readonly reorderWatermarkMs: number;
  /**
   * Hard upper bound on entries retained in the bounded deduplication map.
   * Default: 1_000_000 (covers > 16,000 req/s for a full 60-second window).
   */
  readonly maxDedupEntries?: number;
  readonly onReady?: (ready: ReadyRenderEvent) => void;
}

export function classifyStatusBucket(statusCode: number | null): keyof StatusCodeBreakdown {
  if (statusCode === null) {
    return 'other';
  }
  if (statusCode >= 200 && statusCode < 300) {
    return 's2xx';
  }
  if (statusCode >= 300 && statusCode < 400) {
    return 's3xx';
  }
  if (statusCode >= 400 && statusCode < 500) {
    return 's4xx';
  }
  if (statusCode >= 500 && statusCode < 600) {
    return 's5xx';
  }
  return 'other';
}

export function compareCanonicalEvents(a: CanonicalHttpEvent, b: CanonicalHttpEvent): number {
  if (a.eventTimestampMs !== b.eventTimestampMs) {
    return a.eventTimestampMs - b.eventTimestampMs;
  }
  if (a.eventId < b.eventId) {
    return -1;
  }
  if (a.eventId > b.eventId) {
    return 1;
  }
  return 0;
}

/**
 * Lightweight binary min-heap for the cross-shard micro-reorder buffer so
 * draining ordered events stays O(log K) even at 10,000 req/s.
 */
class ReorderMinHeap {
  private readonly items: CanonicalHttpEvent[] = [];

  public get size(): number {
    return this.items.length;
  }

  public peek(): CanonicalHttpEvent | undefined {
    return this.items[0];
  }

  public push(event: CanonicalHttpEvent): void {
    this.items.push(event);
    this.siftUp(this.items.length - 1);
  }

  public pop(): CanonicalHttpEvent | undefined {
    const first = this.items[0];
    if (first === undefined) {
      return undefined;
    }
    const last = this.items.pop();
    if (this.items.length > 0 && last !== undefined) {
      this.items[0] = last;
      this.siftDown(0);
    }
    return first;
  }

  public clear(): void {
    this.items.length = 0;
  }

  private siftUp(index: number): void {
    let i = index;
    while (i > 0) {
      const parent = (i - 1) >>> 1;
      const cur = this.items[i];
      const par = this.items[parent];
      if (cur === undefined || par === undefined || compareCanonicalEvents(cur, par) >= 0) {
        break;
      }
      this.items[i] = par;
      this.items[parent] = cur;
      i = parent;
    }
  }

  private siftDown(index: number): void {
    let i = index;
    const n = this.items.length;
    while (i < n) {
      const left = (i << 1) + 1;
      const right = left + 1;
      let smallest = i;

      const cur = this.items[smallest];
      const leftItem = left < n ? this.items[left] : undefined;
      if (cur !== undefined && leftItem !== undefined && compareCanonicalEvents(leftItem, cur) < 0) {
        smallest = left;
      }

      const best = this.items[smallest];
      const rightItem = right < n ? this.items[right] : undefined;
      if (
        best !== undefined &&
        rightItem !== undefined &&
        compareCanonicalEvents(rightItem, best) < 0
      ) {
        smallest = right;
      }

      if (smallest === i) {
        break;
      }
      const tmp = this.items[i];
      const swapItem = this.items[smallest];
      if (tmp !== undefined && swapItem !== undefined) {
        this.items[i] = swapItem;
        this.items[smallest] = tmp;
      }
      i = smallest;
    }
  }
}

/**
 * Layer 2 rolling-window coordinator combining:
 * 1) Bounded `eventId` deduplication map pruned in lockstep with window expiry
 * 2) Configurable cross-shard micro-reorder watermark (`REORDER_WATERMARK_MS`)
 * 3) Late-arrival clamping (admitted to 60s window & clamped to live clock)
 * 4) Expired-on-arrival accounting (excluded from live window & renderer)
 * 5) Pluggable `RollingWindowStore` backing structure
 */
export class RollingWindowCoordinator {
  private readonly store: RollingWindowStore;
  private readonly reorderWatermarkMs: number;
  private readonly maxDedupEntries: number;
  private readonly onReady: ((ready: ReadyRenderEvent) => void) | undefined;

  private readonly dedupExpiryByEventId = new Map<string, number>();
  private readonly reorderBuffer = new ReorderMinHeap();

  private ingestedCount = 0;
  private duplicateEventsCount = 0;
  private lateEventsCount = 0;
  private expiredOnArrivalCount = 0;
  private emittedToRendererCount = 0;
  private lastDedupSweepMs = 0;

  public constructor(options: RollingWindowCoordinatorOptions) {
    this.store = options.store;
    this.reorderWatermarkMs = Math.max(0, options.reorderWatermarkMs);
    this.maxDedupEntries = Math.max(1000, options.maxDedupEntries ?? 1_000_000);
    this.onReady = options.onReady;
  }

  public get windowStore(): RollingWindowStore {
    return this.store;
  }

  /**
   * Admits a single CanonicalHttpEvent at wall-clock `nowMs`, updating the
   * 60-second window, deduplication table, reorder buffer, and returning any
   * events ready for immediate emission to Logstalgia.
   */
  public ingest(event: CanonicalHttpEvent, nowMs = Date.now()): IngestOutcome {
    this.store.expire(nowMs);
    this.pruneDedup(nowMs);

    const existingExpiry = this.dedupExpiryByEventId.get(event.eventId);
    if (existingExpiry !== undefined && existingExpiry > nowMs) {
      this.duplicateEventsCount += 1;
      return { status: 'duplicate', readyEvents: [] };
    }

    const cutoffMs = nowMs - this.store.windowDurationMs;
    if (event.eventTimestampMs < cutoffMs) {
      this.expiredOnArrivalCount += 1;
      return { status: 'expired_on_arrival', readyEvents: [] };
    }

    // Track eventId for at least the remaining window lifetime (plus watermark margin)
    const expiryMs =
      Math.max(event.eventTimestampMs, nowMs) +
      this.store.windowDurationMs +
      this.reorderWatermarkMs;
    this.recordDedup(event.eventId, expiryMs);

    this.store.insert(event, nowMs);
    this.ingestedCount += 1;

    const watermarkMs = nowMs - this.reorderWatermarkMs;
    const ready: ReadyRenderEvent[] = [];

    if (this.reorderWatermarkMs === 0) {
      const isLate = event.eventTimestampMs < nowMs;
      if (isLate) {
        this.lateEventsCount += 1;
      }
      const item: ReadyRenderEvent = {
        event,
        renderTimestampMs: isLate ? nowMs : event.eventTimestampMs,
        isLate,
      };
      this.emitReady(item, ready);
      return {
        status: isLate ? 'emitted_late' : 'emitted',
        readyEvents: ready,
      };
    }

    if (event.eventTimestampMs < watermarkMs) {
      this.lateEventsCount += 1;
      const item: ReadyRenderEvent = {
        event,
        renderTimestampMs: nowMs,
        isLate: true,
      };
      this.emitReady(item, ready);
      // Also drain any buffered events now past the watermark
      this.drainReorderBuffer(watermarkMs, ready);
      return { status: 'emitted_late', readyEvents: ready };
    }

    this.reorderBuffer.push(event);
    this.drainReorderBuffer(watermarkMs, ready);
    return {
      status: ready.length > 0 ? 'emitted' : 'buffered',
      readyEvents: ready,
    };
  }

  /**
   * Advances wall-clock time (including during idle intervals), expiring aged
   * window events, pruning expired dedup keys, and draining any events from
   * the cross-shard reorder buffer whose timestamps are now <= watermark.
   */
  public advance(nowMs = Date.now()): readonly ReadyRenderEvent[] {
    this.store.expire(nowMs);
    this.pruneDedup(nowMs, true);

    const ready: ReadyRenderEvent[] = [];
    const watermarkMs = nowMs - this.reorderWatermarkMs;
    this.drainReorderBuffer(watermarkMs, ready);
    return ready;
  }

  /**
   * Flushes all remaining buffered events in timestamp order (e.g., on shutdown).
   */
  public flushReorderBuffer(nowMs = Date.now()): readonly ReadyRenderEvent[] {
    const ready: ReadyRenderEvent[] = [];
    while (this.reorderBuffer.size > 0) {
      const next = this.reorderBuffer.pop();
      if (next !== undefined) {
        this.emitReady(
          {
            event: next,
            renderTimestampMs: Math.max(next.eventTimestampMs, nowMs - this.reorderWatermarkMs),
            isLate: false,
          },
          ready,
        );
      }
    }
    return ready;
  }

  public getTelemetry(nowMs = Date.now()): CoordinatorTelemetrySnapshot {
    this.store.expire(nowMs);
    return {
      implementation: this.store.name,
      windowDurationMs: this.store.windowDurationMs,
      reorderWatermarkMs: this.reorderWatermarkMs,
      ingestedCount: this.ingestedCount,
      duplicateEventsCount: this.duplicateEventsCount,
      lateEventsCount: this.lateEventsCount,
      expiredOnArrivalCount: this.expiredOnArrivalCount,
      emittedToRendererCount: this.emittedToRendererCount,
      reorderBufferSize: this.reorderBuffer.size,
      dedupMapSize: this.dedupExpiryByEventId.size,
      window: this.store.getMetrics(nowMs),
    };
  }

  public clear(): void {
    this.store.clear();
    this.dedupExpiryByEventId.clear();
    this.reorderBuffer.clear();
  }

  private emitReady(item: ReadyRenderEvent, target: ReadyRenderEvent[]): void {
    this.emittedToRendererCount += 1;
    target.push(item);
    this.onReady?.(item);
  }

  private drainReorderBuffer(watermarkMs: number, target: ReadyRenderEvent[]): void {
    while (this.reorderBuffer.size > 0) {
      const head = this.reorderBuffer.peek();
      if (head === undefined || head.eventTimestampMs > watermarkMs) {
        break;
      }
      const popped = this.reorderBuffer.pop();
      if (popped !== undefined) {
        this.emitReady(
          {
            event: popped,
            renderTimestampMs: popped.eventTimestampMs,
            isLate: false,
          },
          target,
        );
      }
    }
  }

  private recordDedup(eventId: string, expiryMs: number): void {
    if (this.dedupExpiryByEventId.size >= this.maxDedupEntries) {
      // Evict oldest Map entry in O(1) to keep memory strictly bounded
      const oldestKey = this.dedupExpiryByEventId.keys().next().value;
      if (oldestKey !== undefined) {
        this.dedupExpiryByEventId.delete(oldestKey);
      }
    }
    this.dedupExpiryByEventId.set(eventId, expiryMs);
  }

  private pruneDedup(nowMs: number, forceFullPrefix = false): void {
    if (!forceFullPrefix && nowMs - this.lastDedupSweepMs < 250) {
      return;
    }
    this.lastDedupSweepMs = nowMs;

    // Map preserves insertion order; stop at first non-expired entry for O(1) amortized pruning.
    for (const [eventId, expiryMs] of this.dedupExpiryByEventId.entries()) {
      if (expiryMs <= nowMs) {
        this.dedupExpiryByEventId.delete(eventId);
      } else {
        break;
      }
    }
  }
}
