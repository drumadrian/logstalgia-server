import type {
  GetRecordsPage,
  GetShardIteratorParams,
  KinesisApiClient,
  KinesisShardDescriptor,
  KinesisStreamSummaryInfo,
  ListShardsPage,
  RawKinesisRecord,
} from './shard-manager.js';

interface InternalShard {
  readonly shardId: string;
  readonly parentShardId: string | null;
  readonly adjacentParentShardId: string | null;
  readonly startingSequenceNumber: string;
  endingSequenceNumber: string | null;
  readonly records: RawKinesisRecord[];
  throttleRemaining: number;
  expiredIteratorRemaining: number;
  transientErrorRemaining: number;
  pendingDuplicateIndices: number[];
}

interface DecodedIterator {
  readonly shardId: string;
  readonly nextIndex: number;
  readonly generation: number;
}

export interface MockPutRecordOptions {
  readonly shardId?: string;
  readonly approximateArrivalTimestampMs?: number;
}

export interface MockStreamOptions {
  readonly streamName?: string;
  readonly region?: string;
  readonly accountId?: string;
  readonly initialShardCount?: number;
  readonly listShardsPageSize?: number;
  readonly nowFn?: () => number;
}

function makeAwsError(name: string, message: string): Error {
  const err = new Error(message);
  err.name = name;
  return err;
}

function formatSeq(num: number): string {
  return String(num).padStart(20, '0');
}

function hashPartitionKey(key: string): number {
  let h = 2166136261;
  for (let i = 0; i < key.length; i += 1) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * Deterministic in-memory multi-shard Amazon Kinesis Data Streams emulator
 * for offline development, unit/integration testing, and CI verification.
 * Supports shard splits, paginated ListShards, programmable throttling,
 * expired iterators, duplicate replays, out-of-order timestamps, and idle periods.
 */
export class MockKinesisStream implements KinesisApiClient {
  private readonly streamName: string;
  private readonly streamArn: string;
  private readonly listShardsPageSize: number;
  private readonly nowFn: () => number;
  private readonly shards = new Map<string, InternalShard>();
  private readonly shardOrder: string[] = [];

  private nextShardNumericId = 0;
  private nextSeqNumericId = 1;
  private iteratorGeneration = 0;

  public constructor(options: MockStreamOptions = {}) {
    this.streamName = options.streamName ?? 'logstalgia';
    const region = options.region ?? 'us-east-1';
    const accountId = options.accountId ?? '000000000000';
    this.streamArn = `arn:aws:kinesis:${region}:${accountId}:stream/${this.streamName}`;
    this.listShardsPageSize = Math.max(1, options.listShardsPageSize ?? 100);
    this.nowFn = options.nowFn ?? Date.now;

    const initialCount = Math.max(1, options.initialShardCount ?? 1);
    for (let i = 0; i < initialCount; i += 1) {
      this.createShard(null, null);
    }
  }

  public getShardIds(): readonly string[] {
    return [...this.shardOrder];
  }

  public getOpenShardIds(): readonly string[] {
    return this.shardOrder.filter((id) => this.shards.get(id)?.endingSequenceNumber === null);
  }

  /**
   * Appends a single record to an open shard (explicit or partition-key hashed).
   */
  public putRecord(
    partitionKey: string,
    data: string | Uint8Array,
    options: MockPutRecordOptions = {},
  ): { shardId: string; sequenceNumber: string } {
    let target: InternalShard | undefined;
    if (options.shardId !== undefined) {
      target = this.shards.get(options.shardId);
      if (target === undefined) {
        throw new Error(`MockKinesisStream: unknown shardId "${options.shardId}"`);
      }
      if (target.endingSequenceNumber !== null) {
        throw new Error(`MockKinesisStream: shard "${options.shardId}" is closed`);
      }
    } else {
      const openIds = this.getOpenShardIds();
      if (openIds.length === 0) {
        throw new Error('MockKinesisStream: no open shards available');
      }
      const chosenId = openIds[hashPartitionKey(partitionKey) % openIds.length];
      target = chosenId !== undefined ? this.shards.get(chosenId) : undefined;
    }

    if (target === undefined) {
      throw new Error('MockKinesisStream: failed to resolve target shard');
    }

    const sequenceNumber = formatSeq(this.nextSeqNumericId);
    this.nextSeqNumericId += 1;

    const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : Uint8Array.from(data);
    target.records.push({
      sequenceNumber,
      partitionKey,
      approximateArrivalTimestampMs: options.approximateArrivalTimestampMs ?? this.nowFn(),
      data: bytes,
    });

    return { shardId: target.shardId, sequenceNumber };
  }

  /**
   * Splits an open shard into two newly opened child shards and closes the parent.
   */
  public splitShard(parentShardId: string): readonly [string, string] {
    const parent = this.shards.get(parentShardId);
    if (parent === undefined) {
      throw new Error(`MockKinesisStream: unknown parent shard "${parentShardId}"`);
    }
    if (parent.endingSequenceNumber !== null) {
      throw new Error(`MockKinesisStream: shard "${parentShardId}" is already closed`);
    }

    const lastRec = parent.records[parent.records.length - 1];
    parent.endingSequenceNumber = lastRec?.sequenceNumber ?? parent.startingSequenceNumber;

    const childA = this.createShard(parentShardId, null);
    const childB = this.createShard(parentShardId, null);
    return [childA, childB];
  }

  public injectThrottle(shardId: string, count = 1): void {
    this.requireShard(shardId).throttleRemaining += count;
  }

  public injectExpiredIterator(shardId: string, count = 1): void {
    this.requireShard(shardId).expiredIteratorRemaining += count;
  }

  public injectTransientError(shardId: string, count = 1): void {
    this.requireShard(shardId).transientErrorRemaining += count;
  }

  /**
   * Queues a duplicate replay of record `recordIndex` on the next GetRecords poll
   * of `shardId`, simulating at-least-once Kinesis retry/re-read delivery.
   */
  public injectDuplicateDelivery(shardId: string, recordIndex = 0): void {
    const shard = this.requireShard(shardId);
    if (recordIndex >= 0 && recordIndex < shard.records.length) {
      shard.pendingDuplicateIndices.push(recordIndex);
    }
  }

  public describeStreamSummary(streamName: string): Promise<KinesisStreamSummaryInfo> {
    if (streamName !== this.streamName) {
      return Promise.reject(
        makeAwsError('ResourceNotFoundException', `Stream ${streamName} not found`),
      );
    }
    return Promise.resolve({
      streamName: this.streamName,
      streamArn: this.streamArn,
      streamStatus: 'ACTIVE',
      openShardCount: this.getOpenShardIds().length,
      retentionPeriodHours: 24,
    });
  }

  public listShards(streamName: string, nextToken?: string): Promise<ListShardsPage> {
    if (nextToken === undefined && streamName !== this.streamName) {
      return Promise.reject(
        makeAwsError('ResourceNotFoundException', `Stream ${streamName} not found`),
      );
    }

    const offset = nextToken !== undefined ? Number.parseInt(nextToken, 10) : 0;
    const sliceIds = this.shardOrder.slice(offset, offset + this.listShardsPageSize);
    const descriptors: KinesisShardDescriptor[] = [];

    for (const id of sliceIds) {
      const s = this.shards.get(id);
      if (s === undefined) {
        continue;
      }
      descriptors.push({
        shardId: s.shardId,
        parentShardId: s.parentShardId,
        adjacentParentShardId: s.adjacentParentShardId,
        startingSequenceNumber: s.startingSequenceNumber,
        endingSequenceNumber: s.endingSequenceNumber,
      });
    }

    const nextOffset = offset + this.listShardsPageSize;
    return Promise.resolve({
      shards: descriptors,
      nextToken: nextOffset < this.shardOrder.length ? String(nextOffset) : null,
    });
  }

  public getShardIterator(params: GetShardIteratorParams): Promise<string> {
    if (params.streamName !== this.streamName) {
      return Promise.reject(
        makeAwsError('ResourceNotFoundException', `Stream ${params.streamName} not found`),
      );
    }

    const shard = this.shards.get(params.shardId);
    if (shard === undefined) {
      return Promise.reject(
        makeAwsError('ResourceNotFoundException', `Shard ${params.shardId} not found`),
      );
    }

    let nextIndex = 0;
    if (params.shardIteratorType === 'TRIM_HORIZON') {
      nextIndex = 0;
    } else if (params.shardIteratorType === 'LATEST') {
      nextIndex = shard.records.length;
    } else if (params.shardIteratorType === 'AT_SEQUENCE_NUMBER') {
      const idx = shard.records.findIndex(
        (r) => r.sequenceNumber === params.startingSequenceNumber,
      );
      nextIndex = idx >= 0 ? idx : shard.records.length;
    } else if (params.shardIteratorType === 'AFTER_SEQUENCE_NUMBER') {
      const idx = shard.records.findIndex(
        (r) => r.sequenceNumber === params.startingSequenceNumber,
      );
      nextIndex = idx >= 0 ? idx + 1 : shard.records.length;
    } else {
      // AT_TIMESTAMP
      const targetMs = params.timestamp?.getTime() ?? this.nowFn();
      const idx = shard.records.findIndex(
        (r) => (r.approximateArrivalTimestampMs ?? 0) >= targetMs,
      );
      nextIndex = idx >= 0 ? idx : shard.records.length;
    }

    this.iteratorGeneration += 1;
    return Promise.resolve(
      this.encodeIterator({
        shardId: params.shardId,
        nextIndex,
        generation: this.iteratorGeneration,
      }),
    );
  }

  public getRecords(shardIterator: string, limit = 1000): Promise<GetRecordsPage> {
    const decoded = this.decodeIterator(shardIterator);
    const shard = this.shards.get(decoded.shardId);
    if (shard === undefined) {
      return Promise.reject(makeAwsError('InvalidArgumentException', 'Invalid shard iterator'));
    }

    if (shard.expiredIteratorRemaining > 0) {
      shard.expiredIteratorRemaining -= 1;
      return Promise.reject(
        makeAwsError('ExpiredIteratorException', `Iterator expired on ${shard.shardId}`),
      );
    }

    if (shard.throttleRemaining > 0) {
      shard.throttleRemaining -= 1;
      return Promise.reject(
        makeAwsError(
          'ProvisionedThroughputExceededException',
          `Rate exceeded for shard ${shard.shardId}`,
        ),
      );
    }

    if (shard.transientErrorRemaining > 0) {
      shard.transientErrorRemaining -= 1;
      return Promise.reject(
        makeAwsError(
          'ServiceUnavailableException',
          `Transient failure on shard ${shard.shardId}`,
        ),
      );
    }

    const batch: RawKinesisRecord[] = [];

    // Prepend any injected duplicate deliveries
    while (shard.pendingDuplicateIndices.length > 0 && batch.length < limit) {
      const dupIdx = shard.pendingDuplicateIndices.shift();
      if (dupIdx !== undefined) {
        const rec = shard.records[dupIdx];
        if (rec !== undefined) {
          batch.push(rec);
        }
      }
    }

    const remainingLimit = Math.max(0, limit - batch.length);
    const sliceEnd = Math.min(shard.records.length, decoded.nextIndex + remainingLimit);
    for (let i = decoded.nextIndex; i < sliceEnd; i += 1) {
      const rec = shard.records[i];
      if (rec !== undefined) {
        batch.push(rec);
      }
    }

    const isClosedAndDrained =
      shard.endingSequenceNumber !== null &&
      sliceEnd >= shard.records.length &&
      shard.pendingDuplicateIndices.length === 0;

    let millisBehindLatest = 0;
    const latestRec = shard.records[shard.records.length - 1];
    if (!isClosedAndDrained && latestRec !== undefined && sliceEnd < shard.records.length) {
      const lastReadRec = batch[batch.length - 1];
      const latestTs = latestRec.approximateArrivalTimestampMs ?? this.nowFn();
      const headTs = lastReadRec?.approximateArrivalTimestampMs ?? latestTs;
      millisBehindLatest = Math.max(0, latestTs - headTs);
    }

    const nextShardIterator = isClosedAndDrained
      ? null
      : this.encodeIterator({
          shardId: shard.shardId,
          nextIndex: sliceEnd,
          generation: decoded.generation,
        });

    return Promise.resolve({
      records: batch,
      nextShardIterator,
      millisBehindLatest,
    });
  }

  private createShard(parentShardId: string | null, adjacentParentShardId: string | null): string {
    const shardId = `shardId-${String(this.nextShardNumericId).padStart(12, '0')}`;
    this.nextShardNumericId += 1;

    const startingSequenceNumber = formatSeq(this.nextSeqNumericId);
    this.nextSeqNumericId += 1;

    this.shards.set(shardId, {
      shardId,
      parentShardId,
      adjacentParentShardId,
      startingSequenceNumber,
      endingSequenceNumber: null,
      records: [],
      throttleRemaining: 0,
      expiredIteratorRemaining: 0,
      transientErrorRemaining: 0,
      pendingDuplicateIndices: [],
    });
    this.shardOrder.push(shardId);
    return shardId;
  }

  private requireShard(shardId: string): InternalShard {
    const shard = this.shards.get(shardId);
    if (shard === undefined) {
      throw new Error(`MockKinesisStream: unknown shard "${shardId}"`);
    }
    return shard;
  }

  private encodeIterator(it: DecodedIterator): string {
    return Buffer.from(JSON.stringify(it), 'utf8').toString('base64url');
  }

  private decodeIterator(token: string): DecodedIterator {
    try {
      const parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8')) as DecodedIterator;
      if (typeof parsed.shardId !== 'string' || typeof parsed.nextIndex !== 'number') {
        throw new Error('malformed');
      }
      return parsed;
    } catch {
      throw makeAwsError('InvalidArgumentException', 'Malformed shard iterator');
    }
  }
}
