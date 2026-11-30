import {
  DescribeStreamSummaryCommand,
  GetRecordsCommand,
  GetShardIteratorCommand,
  KinesisClient,
  ListShardsCommand,
  type ShardIteratorType,
} from '@aws-sdk/client-kinesis';

export interface KinesisStreamSummaryInfo {
  readonly streamName: string;
  readonly streamArn: string;
  readonly streamStatus: string;
  readonly openShardCount: number;
  readonly retentionPeriodHours: number;
}

export interface KinesisShardDescriptor {
  readonly shardId: string;
  readonly parentShardId: string | null;
  readonly adjacentParentShardId: string | null;
  readonly startingSequenceNumber: string;
  readonly endingSequenceNumber: string | null;
}

export interface ListShardsPage {
  readonly shards: readonly KinesisShardDescriptor[];
  readonly nextToken: string | null;
}

export interface GetShardIteratorParams {
  readonly streamName: string;
  readonly shardId: string;
  readonly shardIteratorType: ShardIteratorType;
  readonly startingSequenceNumber?: string;
  readonly timestamp?: Date;
}

export interface RawKinesisRecord {
  readonly sequenceNumber: string;
  readonly partitionKey: string;
  readonly approximateArrivalTimestampMs: number | null;
  readonly data: Uint8Array;
}

export interface GetRecordsPage {
  readonly records: readonly RawKinesisRecord[];
  readonly nextShardIterator: string | null;
  readonly millisBehindLatest: number | null;
}

/**
 * Minimal read-only Amazon Kinesis Data Streams interface matching our
 * least-privilege IAM policy (`DescribeStreamSummary`, `ListShards`,
 * `GetShardIterator`, `GetRecords`). Implemented by both AWS SDK v3
 * (`AwsKinesisClientAdapter`) and local `MockKinesisStream`.
 */
export interface KinesisApiClient {
  describeStreamSummary(streamName: string): Promise<KinesisStreamSummaryInfo>;
  listShards(streamName: string, nextToken?: string): Promise<ListShardsPage>;
  getShardIterator(params: GetShardIteratorParams): Promise<string>;
  getRecords(shardIterator: string, limit?: number): Promise<GetRecordsPage>;
  close?(): void;
}

/**
 * Production AWS SDK v3 Kinesis client adapter. Uses EC2 IMDSv2 IAM Instance
 * Profile or standard AWS SDK credential chain — zero hardcoded credentials.
 */
export class AwsKinesisClientAdapter implements KinesisApiClient {
  private readonly client: KinesisClient;

  public constructor(region: string, existingClient?: KinesisClient) {
    this.client = existingClient ?? new KinesisClient({ region });
  }

  public async describeStreamSummary(streamName: string): Promise<KinesisStreamSummaryInfo> {
    const out = await this.client.send(
      new DescribeStreamSummaryCommand({ StreamName: streamName }),
    );
    const summary = out.StreamDescriptionSummary;
    if (summary === undefined) {
      throw new Error(`DescribeStreamSummary returned empty payload for stream "${streamName}"`);
    }
    return {
      streamName: summary.StreamName ?? streamName,
      streamArn: summary.StreamARN ?? '',
      streamStatus: summary.StreamStatus ?? 'UNKNOWN',
      openShardCount: summary.OpenShardCount ?? 0,
      retentionPeriodHours: summary.RetentionPeriodHours ?? 24,
    };
  }

  public async listShards(streamName: string, nextToken?: string): Promise<ListShardsPage> {
    const command =
      nextToken !== undefined
        ? new ListShardsCommand({ NextToken: nextToken })
        : new ListShardsCommand({ StreamName: streamName });

    const out = await this.client.send(command);
    const shards: KinesisShardDescriptor[] = [];
    for (const shard of out.Shards ?? []) {
      if (shard.ShardId === undefined) {
        continue;
      }
      shards.push({
        shardId: shard.ShardId,
        parentShardId: shard.ParentShardId ?? null,
        adjacentParentShardId: shard.AdjacentParentShardId ?? null,
        startingSequenceNumber: shard.SequenceNumberRange?.StartingSequenceNumber ?? '0',
        endingSequenceNumber: shard.SequenceNumberRange?.EndingSequenceNumber ?? null,
      });
    }

    return {
      shards,
      nextToken: out.NextToken ?? null,
    };
  }

  public async getShardIterator(params: GetShardIteratorParams): Promise<string> {
    const input: {
      StreamName: string;
      ShardId: string;
      ShardIteratorType: ShardIteratorType;
      StartingSequenceNumber?: string;
      Timestamp?: Date;
    } = {
      StreamName: params.streamName,
      ShardId: params.shardId,
      ShardIteratorType: params.shardIteratorType,
    };

    if (params.startingSequenceNumber !== undefined) {
      input.StartingSequenceNumber = params.startingSequenceNumber;
    }
    if (params.timestamp !== undefined) {
      input.Timestamp = params.timestamp;
    }

    const out = await this.client.send(new GetShardIteratorCommand(input));
    if (out.ShardIterator === undefined) {
      throw new Error(
        `GetShardIterator returned no iterator for ${params.streamName}/${params.shardId}`,
      );
    }
    return out.ShardIterator;
  }

  public async getRecords(shardIterator: string, limit = 1000): Promise<GetRecordsPage> {
    const out = await this.client.send(
      new GetRecordsCommand({
        ShardIterator: shardIterator,
        Limit: limit,
      }),
    );

    const records: RawKinesisRecord[] = [];
    for (const rec of out.Records ?? []) {
      if (rec.SequenceNumber === undefined || rec.Data === undefined) {
        continue;
      }
      records.push({
        sequenceNumber: rec.SequenceNumber,
        partitionKey: rec.PartitionKey ?? '',
        approximateArrivalTimestampMs:
          rec.ApproximateArrivalTimestamp !== undefined
            ? rec.ApproximateArrivalTimestamp.getTime()
            : null,
        data: rec.Data,
      });
    }

    return {
      records,
      nextShardIterator: out.NextShardIterator ?? null,
      millisBehindLatest: out.MillisBehindLatest ?? null,
    };
  }

  public close(): void {
    this.client.destroy();
  }
}

export type ManagedShardStatus = 'pending_parent' | 'ready' | 'draining' | 'closed';

export interface ManagedShardState {
  readonly descriptor: KinesisShardDescriptor;
  readonly status: ManagedShardStatus;
  readonly discoveredAtMs: number;
  readonly closedAtMs: number | null;
}

export interface ShardRefreshDiff {
  readonly totalKnownShards: number;
  readonly newlyDiscovered: readonly string[];
  readonly readyToConsume: readonly string[];
  readonly closedShards: readonly string[];
}

/**
 * Tracks Amazon Kinesis shard topology via paginated `ListShards`, handling
 * shard splits, merges, parent-before-child ordering, and closed shards.
 */
export class ShardManager {
  private readonly client: KinesisApiClient;
  private readonly streamName: string;
  private readonly shards = new Map<string, ManagedShardState>();
  private readonly locallyClosedShards = new Set<string>();

  public constructor(
    client: KinesisApiClient,
    streamName: string,
    previouslyClosedShards: readonly string[] = [],
  ) {
    this.client = client;
    this.streamName = streamName;
    for (const shardId of previouslyClosedShards) {
      this.locallyClosedShards.add(shardId);
    }
  }

  /**
   * Fetches the complete shard list across all pagination tokens and updates
   * internal shard states (detecting splits, merges, and newly closed shards).
   */
  public async refresh(nowMs = Date.now()): Promise<ShardRefreshDiff> {
    const discoveredDescriptors: KinesisShardDescriptor[] = [];
    let nextToken: string | undefined;

    do {
      const page = await this.client.listShards(this.streamName, nextToken);
      discoveredDescriptors.push(...page.shards);
      nextToken = page.nextToken ?? undefined;
    } while (nextToken !== undefined);

    const newlyDiscovered: string[] = [];

    for (const desc of discoveredDescriptors) {
      const existing = this.shards.get(desc.shardId);
      if (existing === undefined) {
        newlyDiscovered.push(desc.shardId);
        this.shards.set(desc.shardId, {
          descriptor: desc,
          status: this.locallyClosedShards.has(desc.shardId) ? 'closed' : 'ready',
          discoveredAtMs: nowMs,
          closedAtMs: this.locallyClosedShards.has(desc.shardId) ? nowMs : null,
        });
      } else {
        this.shards.set(desc.shardId, {
          ...existing,
          descriptor: desc,
        });
      }
    }

    this.recomputeStatuses();

    const readyToConsume: string[] = [];
    const closedShards: string[] = [];
    for (const [shardId, state] of this.shards.entries()) {
      if (state.status === 'ready' || state.status === 'draining') {
        readyToConsume.push(shardId);
      } else if (state.status === 'closed') {
        closedShards.push(shardId);
      }
    }

    return {
      totalKnownShards: this.shards.size,
      newlyDiscovered,
      readyToConsume,
      closedShards,
    };
  }

  /**
   * Marks a shard as exhausted (`NextShardIterator === null`), immediately
   * unlocking any child shards resulting from a split or merge.
   */
  public markShardClosed(shardId: string, nowMs = Date.now()): readonly string[] {
    this.locallyClosedShards.add(shardId);
    const existing = this.shards.get(shardId);
    if (existing !== undefined) {
      this.shards.set(shardId, {
        ...existing,
        status: 'closed',
        closedAtMs: existing.closedAtMs ?? nowMs,
      });
    }

    const beforeReady = new Set(this.getConsumableShardIds());
    this.recomputeStatuses();
    const newlyUnlocked: string[] = [];
    for (const id of this.getConsumableShardIds()) {
      if (!beforeReady.has(id)) {
        newlyUnlocked.push(id);
      }
    }
    return newlyUnlocked;
  }

  public getShard(shardId: string): ManagedShardState | undefined {
    return this.shards.get(shardId);
  }

  public getAllShards(): readonly ManagedShardState[] {
    return Array.from(this.shards.values());
  }

  /**
   * Returns shard IDs ready to be actively polled (neither closed nor waiting
   * on an unexhausted parent shard).
   */
  public getConsumableShardIds(): readonly string[] {
    const out: string[] = [];
    for (const [shardId, state] of this.shards.entries()) {
      if (state.status === 'ready' || state.status === 'draining') {
        out.push(shardId);
      }
    }
    return out;
  }

  private recomputeStatuses(): void {
    for (const [shardId, state] of this.shards.entries()) {
      if (this.locallyClosedShards.has(shardId)) {
        if (state.status !== 'closed') {
          this.shards.set(shardId, { ...state, status: 'closed' });
        }
        continue;
      }

      const parentPending = this.isParentStillUnfinished(state.descriptor.parentShardId);
      const adjacentPending = this.isParentStillUnfinished(state.descriptor.adjacentParentShardId);

      let nextStatus: ManagedShardStatus;
      if (parentPending || adjacentPending) {
        nextStatus = 'pending_parent';
      } else if (state.descriptor.endingSequenceNumber !== null) {
        nextStatus = 'draining';
      } else {
        nextStatus = 'ready';
      }

      if (nextStatus !== state.status) {
        this.shards.set(shardId, { ...state, status: nextStatus });
      }
    }
  }

  private isParentStillUnfinished(parentId: string | null): boolean {
    if (parentId === null) {
      return false;
    }
    // If parent is no longer returned by ListShards (expired past retention),
    // treat it as finished so child shards are never deadlocked.
    if (!this.shards.has(parentId)) {
      return false;
    }
    return !this.locallyClosedShards.has(parentId);
  }
}
