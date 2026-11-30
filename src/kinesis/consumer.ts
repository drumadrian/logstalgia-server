import type {
  IngestRecordFormat,
  KinesisInitialPosition,
  PrivacyMaskingMode,
} from '../config/env.js';
import type { CanonicalHttpEvent } from '../schema/canonical-event.js';
import { parseKinesisRecord, type ParseErrorDetail } from '../schema/parsers.js';
import type { FileCheckpointStore } from './checkpoint-store.js';
import { ShardManager, type KinesisApiClient } from './shard-manager.js';

export interface ConsumerEventsBatchMeta {
  readonly shardId: string;
  readonly rawRecordCount: number;
  readonly millisBehindLatest: number | null;
  readonly parseErrors: readonly ParseErrorDetail[];
}

export interface ConsumerTelemetrySnapshot {
  readonly running: boolean;
  readonly streamName: string;
  readonly activeShardCount: number;
  readonly closedShardCount: number;
  readonly totalKnownShards: number;
  readonly recordsFetched: number;
  readonly eventsParsed: number;
  readonly parseErrorCount: number;
  readonly throttledCount: number;
  readonly expiredIteratorCount: number;
  readonly transientErrorCount: number;
  readonly maxMillisBehindLatest: number | null;
  readonly avgMillisBehindLatest: number | null;
  readonly perShardMillisBehindLatest: Readonly<Record<string, number | null>>;
  readonly lastPollTimestampMs: number | null;
  readonly lastEventTimestampMs: number | null;
  readonly idleDurationMs: number;
}

export interface KinesisConsumerOptions {
  readonly client: KinesisApiClient;
  readonly checkpointStore: FileCheckpointStore;
  readonly streamName: string;
  readonly recordFormat: IngestRecordFormat;
  readonly privacyMasking: PrivacyMaskingMode;
  readonly stripQuery: boolean;
  readonly cloudFrontFields?: readonly string[] | null;
  readonly initialPosition: KinesisInitialPosition;
  readonly initialTimestamp?: Date;
  readonly pollIntervalMs: number;
  readonly shardDiscoveryIntervalMs: number;
  readonly maxRecordsPerPoll?: number;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly shutdownTimeoutMs?: number;
  readonly randomFn?: () => number;
  readonly nowFn?: () => number;
  readonly onEvents: (
    events: readonly CanonicalHttpEvent[],
    meta: ConsumerEventsBatchMeta,
  ) => void | Promise<void>;
  readonly onError?: (err: Error, context: string) => void;
}

function getErrorName(err: unknown): string {
  if (err !== null && typeof err === 'object' && 'name' in err && typeof err.name === 'string') {
    return err.name;
  }
  return 'Error';
}

function isRetryableTransientError(name: string): boolean {
  return (
    name === 'ProvisionedThroughputExceededException' ||
    name === 'KMSThrottlingException' ||
    name === 'InternalFailure' ||
    name === 'ServiceUnavailableException' ||
    name === 'TimeoutError' ||
    name === 'NetworkingError'
  );
}

/**
 * Computes AWS-recommended exponential backoff with full jitter:
 * `random(0, min(maxBackoffMs, baseBackoffMs * 2^attempt))`.
 */
export function computeFullJitterBackoffMs(
  attempt: number,
  baseBackoffMs: number,
  maxBackoffMs: number,
  randomFn: () => number = Math.random,
): number {
  const capped = Math.min(maxBackoffMs, baseBackoffMs * 2 ** Math.min(attempt, 16));
  return Math.max(1, Math.floor(randomFn() * capped));
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Multi-shard Amazon Kinesis consumer with durable local checkpointing,
 * paginated shard discovery (splits/merges), full-jitter exponential backoff,
 * expired-iterator recovery, consumer lag tracking, and clean graceful shutdown.
 */
export class KinesisConsumer {
  private readonly opts: KinesisConsumerOptions;
  private readonly maxRecordsPerPoll: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly shutdownTimeoutMs: number;
  private readonly randomFn: () => number;
  private readonly nowFn: () => number;

  private shardManager: ShardManager | null = null;
  private abortController: AbortController | null = null;
  private discoveryLoopPromise: Promise<void> | null = null;
  private readonly activeWorkers = new Map<string, Promise<void>>();
  private readonly shardLag = new Map<string, number | null>();

  private running = false;
  private startedAtMs = 0;
  private recordsFetched = 0;
  private eventsParsed = 0;
  private parseErrorCount = 0;
  private throttledCount = 0;
  private expiredIteratorCount = 0;
  private transientErrorCount = 0;
  private lastPollTimestampMs: number | null = null;
  private lastEventTimestampMs: number | null = null;

  public constructor(options: KinesisConsumerOptions) {
    this.opts = options;
    this.maxRecordsPerPoll = options.maxRecordsPerPoll ?? 1000;
    this.baseBackoffMs = options.baseBackoffMs ?? 250;
    this.maxBackoffMs = options.maxBackoffMs ?? 15_000;
    this.shutdownTimeoutMs = options.shutdownTimeoutMs ?? 10_000;
    this.randomFn = options.randomFn ?? Math.random;
    this.nowFn = options.nowFn ?? Date.now;
  }

  public async start(): Promise<void> {
    if (this.running) {
      return;
    }

    await this.opts.checkpointStore.open();
    this.shardManager = new ShardManager(
      this.opts.client,
      this.opts.streamName,
      this.opts.checkpointStore.getClosedShardIds(),
    );

    this.abortController = new AbortController();
    this.running = true;
    this.startedAtMs = this.nowFn();

    await this.refreshShardsAndSpawnWorkers();
    this.discoveryLoopPromise = this.runDiscoveryLoop(this.abortController.signal);
  }

  public async stop(): Promise<void> {
    if (!this.running) {
      return;
    }
    this.running = false;
    this.abortController?.abort();

    const pending: Promise<void>[] = [];
    if (this.discoveryLoopPromise !== null) {
      pending.push(this.discoveryLoopPromise);
    }
    for (const worker of this.activeWorkers.values()) {
      pending.push(worker);
    }

    if (pending.length > 0) {
      let timeoutHandle: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          Promise.allSettled(pending),
          new Promise<void>((resolve) => {
            timeoutHandle = setTimeout(resolve, this.shutdownTimeoutMs);
            timeoutHandle.unref();
          }),
        ]);
      } finally {
        if (timeoutHandle !== undefined) {
          clearTimeout(timeoutHandle);
        }
      }
    }

    this.activeWorkers.clear();
    this.discoveryLoopPromise = null;
    await this.opts.checkpointStore.close();
  }

  /**
   * Registers SIGTERM and SIGINT handlers that cleanly flush checkpoints and
   * close the lockfile before invoking the optional completion callback.
   */
  public attachSignalHandlers(onShutdownComplete?: () => void): () => void {
    const handler = (): void => {
      void this.stop().finally(() => {
        onShutdownComplete?.();
      });
    };
    process.once('SIGTERM', handler);
    process.once('SIGINT', handler);
    return () => {
      process.off('SIGTERM', handler);
      process.off('SIGINT', handler);
    };
  }

  public getTelemetry(): ConsumerTelemetrySnapshot {
    const lagValues: number[] = [];
    const perShardObj: Record<string, number | null> = {};
    for (const [shardId, lag] of this.shardLag.entries()) {
      perShardObj[shardId] = lag;
      if (lag !== null) {
        lagValues.push(lag);
      }
    }

    const maxLag = lagValues.length > 0 ? Math.max(...lagValues) : null;
    const avgLag =
      lagValues.length > 0
        ? Math.round((lagValues.reduce((a, b) => a + b, 0) / lagValues.length) * 100) / 100
        : null;

    const nowMs = this.nowFn();
    const idleAnchor = this.lastEventTimestampMs ?? this.startedAtMs;
    const idleDurationMs = this.running && idleAnchor > 0 ? Math.max(0, nowMs - idleAnchor) : 0;

    const allShards = this.shardManager?.getAllShards() ?? [];
    const closedCount = allShards.filter((s) => s.status === 'closed').length;

    return {
      running: this.running,
      streamName: this.opts.streamName,
      activeShardCount: this.activeWorkers.size,
      closedShardCount: closedCount,
      totalKnownShards: allShards.length,
      recordsFetched: this.recordsFetched,
      eventsParsed: this.eventsParsed,
      parseErrorCount: this.parseErrorCount,
      throttledCount: this.throttledCount,
      expiredIteratorCount: this.expiredIteratorCount,
      transientErrorCount: this.transientErrorCount,
      maxMillisBehindLatest: maxLag,
      avgMillisBehindLatest: avgLag,
      perShardMillisBehindLatest: perShardObj,
      lastPollTimestampMs: this.lastPollTimestampMs,
      lastEventTimestampMs: this.lastEventTimestampMs,
      idleDurationMs,
    };
  }

  private async runDiscoveryLoop(signal: AbortSignal): Promise<void> {
    let attempt = 0;
    const isAborted = (): boolean => signal.aborted;
    while (!isAborted()) {
      await abortableSleep(this.opts.shardDiscoveryIntervalMs, signal);
      if (isAborted()) {
        break;
      }
      try {
        await this.refreshShardsAndSpawnWorkers();
        attempt = 0;
      } catch (err) {
        this.transientErrorCount += 1;
        this.reportError(err, 'shard-discovery');
        const delayMs = computeFullJitterBackoffMs(
          attempt,
          this.baseBackoffMs,
          this.maxBackoffMs,
          this.randomFn,
        );
        attempt += 1;
        await abortableSleep(delayMs, signal);
      }
    }
  }

  private async refreshShardsAndSpawnWorkers(): Promise<void> {
    if (this.shardManager === null || this.abortController === null) {
      return;
    }
    const diff = await this.shardManager.refresh(this.nowFn());
    for (const shardId of diff.readyToConsume) {
      this.ensureShardWorker(shardId, this.abortController.signal);
    }
  }

  private ensureShardWorker(shardId: string, signal: AbortSignal): void {
    if (signal.aborted || this.activeWorkers.has(shardId)) {
      return;
    }
    const promise = this.pollShardLoop(shardId, signal).finally(() => {
      this.activeWorkers.delete(shardId);
    });
    this.activeWorkers.set(shardId, promise);
  }

  private async acquireIterator(shardId: string): Promise<string> {
    const checkpoint = this.opts.checkpointStore.get(shardId);
    if (checkpoint?.sequenceNumber !== null && checkpoint?.sequenceNumber !== undefined) {
      return this.opts.client.getShardIterator({
        streamName: this.opts.streamName,
        shardId,
        shardIteratorType: 'AFTER_SEQUENCE_NUMBER',
        startingSequenceNumber: checkpoint.sequenceNumber,
      });
    }

    if (this.opts.initialPosition === 'AT_TIMESTAMP') {
      return this.opts.client.getShardIterator({
        streamName: this.opts.streamName,
        shardId,
        shardIteratorType: 'AT_TIMESTAMP',
        timestamp: this.opts.initialTimestamp ?? new Date(this.nowFn()),
      });
    }

    return this.opts.client.getShardIterator({
      streamName: this.opts.streamName,
      shardId,
      shardIteratorType: this.opts.initialPosition,
    });
  }

  private async pollShardLoop(shardId: string, signal: AbortSignal): Promise<void> {
    let iterator: string | null = null;
    let backoffAttempt = 0;
    const isAborted = (): boolean => signal.aborted;

    while (!isAborted()) {
      try {
        if (iterator === null) {
          iterator = await this.acquireIterator(shardId);
        }

        const page = await this.opts.client.getRecords(iterator, this.maxRecordsPerPoll);
        backoffAttempt = 0;
        const pollNowMs = this.nowFn();
        this.lastPollTimestampMs = pollNowMs;
        this.shardLag.set(shardId, page.millisBehindLatest);

        if (page.records.length > 0) {
          this.recordsFetched += page.records.length;
          const parsedEvents: CanonicalHttpEvent[] = [];
          const parseErrors: ParseErrorDetail[] = [];
          let lastSeq: string | null = null;

          for (const rec of page.records) {
            lastSeq = rec.sequenceNumber;
            const parsed = parseKinesisRecord(
              {
                shardId,
                sequenceNumber: rec.sequenceNumber,
                partitionKey: rec.partitionKey,
                approximateArrivalTimestampMs: rec.approximateArrivalTimestampMs,
                ingestTimestampMs: pollNowMs,
                rawData: rec.data,
              },
              {
                format: this.opts.recordFormat,
                sanitizer: {
                  privacyMasking: this.opts.privacyMasking,
                  stripQuery: this.opts.stripQuery,
                },
                cloudFrontFields: this.opts.cloudFrontFields ?? null,
              },
            );
            parsedEvents.push(...parsed.events);
            parseErrors.push(...parsed.errors);
          }

          this.eventsParsed += parsedEvents.length;
          this.parseErrorCount += parseErrors.length;
          if (parsedEvents.length > 0) {
            this.lastEventTimestampMs = pollNowMs;
          }

          await this.opts.onEvents(parsedEvents, {
            shardId,
            rawRecordCount: page.records.length,
            millisBehindLatest: page.millisBehindLatest,
            parseErrors,
          });

          if (lastSeq !== null) {
            this.opts.checkpointStore.setSequenceNumber(shardId, lastSeq, pollNowMs);
            await this.opts.checkpointStore.flush();
          }
        }

        if (page.nextShardIterator === null) {
          // Shard is exhausted (closed due to split/merge)
          const existingSeq = this.opts.checkpointStore.get(shardId)?.sequenceNumber ?? null;
          this.opts.checkpointStore.markClosed(shardId, existingSeq, pollNowMs);
          await this.opts.checkpointStore.flush();
          this.shardLag.delete(shardId);

          if (this.shardManager !== null) {
            const unlocked = this.shardManager.markShardClosed(shardId, pollNowMs);
            for (const childId of unlocked) {
              this.ensureShardWorker(childId, signal);
            }
            // Refresh immediately to catch child shards created since last discovery tick
            await this.refreshShardsAndSpawnWorkers();
          }
          return;
        }

        iterator = page.nextShardIterator;

        // If caught up (empty batch or near live edge), sleep pollIntervalMs;
        // if catching up with a full batch, yield briefly while respecting rate limits.
        const sleepDurationMs =
          page.records.length === 0 || (page.millisBehindLatest ?? 0) < 1000
            ? this.opts.pollIntervalMs
            : Math.min(this.opts.pollIntervalMs, 200);

        await abortableSleep(sleepDurationMs, signal);
      } catch (err) {
        if (isAborted()) {
          return;
        }

        const errName = getErrorName(err);
        if (errName === 'ExpiredIteratorException') {
          this.expiredIteratorCount += 1;
          iterator = null;
          this.reportError(err, `expired-iterator:${shardId}`);
          // Re-acquire iterator immediately from last committed checkpoint
          await abortableSleep(Math.min(50, this.baseBackoffMs), signal);
          continue;
        }

        if (errName === 'ProvisionedThroughputExceededException') {
          this.throttledCount += 1;
        } else if (isRetryableTransientError(errName)) {
          this.transientErrorCount += 1;
        } else {
          this.transientErrorCount += 1;
        }

        this.reportError(err, `poll:${shardId}`);
        const delayMs = computeFullJitterBackoffMs(
          backoffAttempt,
          this.baseBackoffMs,
          this.maxBackoffMs,
          this.randomFn,
        );
        backoffAttempt += 1;
        await abortableSleep(delayMs, signal);
      }
    }
  }

  private reportError(err: unknown, context: string): void {
    if (this.opts.onError !== undefined) {
      this.opts.onError(err instanceof Error ? err : new Error(String(err)), context);
    }
  }
}
