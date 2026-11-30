import { createHash } from 'node:crypto';

export type MetadataValue = string | number | boolean | null;

export interface KinesisRecordEnvelope {
  readonly shardId: string;
  readonly sequenceNumber: string;
  readonly partitionKey: string;
  readonly approximateArrivalTimestampMs: number | null;
  readonly rawData: string | Uint8Array;
  readonly ingestTimestampMs?: number;
}

/**
 * Canonical normalized representation of a single HTTP request log record.
 * Nullable fields MUST remain null when absent in the source payload rather
 * than fabricating synthetic defaults.
 */
export interface CanonicalHttpEvent {
  readonly eventId: string;
  readonly eventTimestampMs: number;
  readonly kinesisArrivalTimestampMs: number | null;
  readonly ingestTimestampMs: number;
  readonly clientIp: string | null;
  readonly clientHostname: string | null;
  readonly destinationHostname: string | null;
  readonly httpHost: string | null;
  readonly httpMethod: string | null;
  readonly urlPath: string | null;
  readonly queryParamsSanitized: string | null;
  readonly httpVersion: string | null;
  readonly statusCode: number | null;
  readonly responseBytes: number | null;
  readonly durationMs: number | null;
  readonly referrer: string | null;
  readonly userAgent: string | null;
  readonly extraMetadata: Readonly<Record<string, MetadataValue>>;
  readonly kinesisShardId: string;
  readonly kinesisSequenceNumber: string;
  readonly kinesisPartitionKey: string;
  /**
   * Preserved strictly for local debugging/quarantine; omitted from wire
   * telemetry payloads (`PublicSafeEvent`).
   */
  readonly rawRecord: string;
}

/**
 * Browser-facing event representation emitted over SSE/API telemetry.
 * In default teaching mode (`PRIVACY_MASKING=none`), exposes full unmasked
 * client hostname/IP, destination/virtual host, path, query, referrer, UA,
 * and metadata. In opt-in strict mode (`PRIVACY_MASKING=strict`), redacts
 * client IP/query/secrets per configured policy.
 */
export interface PublicSafeEvent {
  readonly eventId: string;
  readonly eventTimestampMs: number;
  readonly kinesisArrivalTimestampMs: number | null;
  readonly ingestTimestampMs: number;
  readonly clientDisplay: string;
  readonly clientHostname: string | null;
  readonly clientIp: string | null;
  readonly destinationHostname: string | null;
  readonly httpHost: string | null;
  readonly httpMethod: string | null;
  readonly urlPath: string;
  readonly queryParamsSanitized: string | null;
  readonly httpVersion: string | null;
  readonly statusCode: number | null;
  readonly responseBytes: number | null;
  readonly durationMs: number | null;
  readonly referrer: string | null;
  readonly userAgent: string | null;
  readonly extraMetadata: Readonly<Record<string, MetadataValue>>;
  readonly kinesisShardId: string;
}

/**
 * Computes a deterministic event identifier for bounded deduplication across
 * consumer restarts. Prefers an explicit upstream request ID when present;
 * otherwise hashes (shardId, sequenceNumber, subRecordIndex).
 */
export function computeEventId(
  shardId: string,
  sequenceNumber: string,
  subRecordIndex: number,
  logicalRequestId?: string | null,
): string {
  const trimmedLogical = logicalRequestId?.trim();
  if (trimmedLogical !== undefined && trimmedLogical.length > 0 && trimmedLogical !== '-') {
    return `req:${createHash('sha256').update(trimmedLogical).digest('hex').slice(0, 24)}`;
  }

  return `kin:${createHash('sha256')
    .update(`${shardId}\0${sequenceNumber}\0${subRecordIndex}`)
    .digest('hex')
    .slice(0, 24)}`;
}
