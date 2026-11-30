import { isIP } from 'node:net';
import type { IngestRecordFormat, PrivacyMaskingMode } from '../config/env.js';
import {
  computeEventId,
  type CanonicalHttpEvent,
  type KinesisRecordEnvelope,
  type MetadataValue,
} from './canonical-event.js';
import {
  sanitizeExtraMetadata,
  sanitizeReferrer,
  sanitizeUrlPathAndQuery,
  sanitizeUserAgent,
} from './sanitizer.js';

export type DetectedRecordFormat = Exclude<IngestRecordFormat, 'auto'>;

export interface ParseErrorDetail {
  readonly lineNumber: number;
  readonly reason: string;
  readonly snippet: string;
}

export interface ParseRecordOptions {
  readonly format: IngestRecordFormat;
  readonly sanitizer?: {
    readonly privacyMasking?: PrivacyMaskingMode;
    readonly stripQuery?: boolean;
  };
  readonly cloudFrontFields?: readonly string[] | null;
}

export interface ParseRecordResult {
  readonly events: readonly CanonicalHttpEvent[];
  readonly errors: readonly ParseErrorDetail[];
  readonly formatDetected: DetectedRecordFormat | null;
}

/**
 * Default AWS CloudFront Real-Time Log TSV field order. Override via
 * CLOUDFRONT_TSV_FIELDS when using custom CloudFront real-time field sets.
 */
export const DEFAULT_CLOUDFRONT_TSV_FIELDS: readonly string[] = Object.freeze([
  'timestamp',
  'c-ip',
  'time-to-first-byte',
  'sc-status',
  'sc-bytes',
  'cs-method',
  'cs-protocol',
  'cs-host',
  'cs-uri-stem',
  'cs-bytes',
  'x-edge-location',
  'x-edge-request-id',
  'x-host-header',
  'time-taken',
  'cs-protocol-version',
  'c-ip-version',
  'cs-user-agent',
  'cs-referer',
  'cs-uri-query',
]);

/**
 * Verified 22-column wire field order for CloudFront real-time log configuration
 * `afterburner-rt-logs-100pct` (intentionally omits `c-ip` and provides
 * `x-edge-location`, `c-country`, `asn`, `x-host-header`, and edge cache/origin metrics).
 */
export const AFTERBURNER_CLOUDFRONT_TSV_FIELDS: readonly string[] = Object.freeze([
  'timestamp',
  'time-to-first-byte',
  'sc-status',
  'sc-bytes',
  'cs-method',
  'cs-protocol',
  'cs-uri-stem',
  'cs-bytes',
  'x-edge-location',
  'x-edge-request-id',
  'x-host-header',
  'time-taken',
  'cs-protocol-version',
  'x-edge-response-result-type',
  'ssl-protocol',
  'x-edge-result-type',
  'sc-content-type',
  'x-edge-detailed-result-type',
  'c-country',
  'origin-fbl',
  'origin-lbl',
  'asn',
]);

function resolveCloudFrontFieldSchema(
  columns: readonly string[],
  explicitFields: readonly string[] | null | undefined,
): readonly string[] {
  if (explicitFields !== null && explicitFields !== undefined && explicitFields.length > 0) {
    return explicitFields;
  }

  // Auto-detect the verified 22-column `afterburner-rt-logs-100pct` layout when
  // column 1 is `time-to-first-byte` (non-IP) and column 2 is HTTP `sc-status`.
  if (
    columns.length === AFTERBURNER_CLOUDFRONT_TSV_FIELDS.length &&
    isIP((columns[1] ?? '').trim()) === 0 &&
    parseStatusCode(columns[2]) !== null
  ) {
    return AFTERBURNER_CLOUDFRONT_TSV_FIELDS;
  }

  return DEFAULT_CLOUDFRONT_TSV_FIELDS;
}

function deriveCloudFrontOriginLabel(mapped: Readonly<Record<string, string>>): string | null {
  const country = normalizeNullableString(mapped['c-country']);
  const asn = normalizeNullableString(mapped['asn']);
  const edge = normalizeNullableString(mapped['x-edge-location']);

  const parts: string[] = [];
  if (country !== null) {
    parts.push(country);
  }
  if (asn !== null) {
    parts.push(/^AS/i.test(asn) ? asn.toUpperCase() : `AS${asn}`);
  }
  if (edge !== null) {
    parts.push(edge);
  }
  return parts.length > 0 ? parts.join('.') : null;
}

const NCSA_MONTHS: Readonly<Record<string, number>> = Object.freeze({
  Jan: 0,
  Feb: 1,
  Mar: 2,
  Apr: 3,
  May: 4,
  Jun: 5,
  Jul: 6,
  Aug: 7,
  Sep: 8,
  Oct: 9,
  Nov: 10,
  Dec: 11,
});

const CLF_COMBINED_REGEX =
  /^(?:(?<vhost>[a-zA-Z0-9._:-]+)\s+)?(?<clientAddr>\S+)\s+\S+\s+\S+\s+\[(?<timestamp>[^\]]+)\]\s+"(?<request>[^"]*)"\s+(?<status>\d{3}|-)\s+(?<bytes>\d+|-)(?:\s+"(?<referrer>[^"]*)"\s+"(?<userAgent>[^"]*)")?(?:\s+(?<pid>\S+))?$/;

const NCSA_TIME_REGEX =
  /^(\d{2})\/([A-Z][a-z]{2})\/(\d{4}):(\d{2}):(\d{2}):(\d{2})\s+([+-])(\d{2})(\d{2})$/;

function decodePayload(rawData: string | Uint8Array): string {
  if (typeof rawData === 'string') {
    return rawData;
  }
  return Buffer.from(rawData).toString('utf8');
}

function safeDecodeUriComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function normalizeNullableString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed === '-') {
    return null;
  }
  return trimmed;
}

function parseNonNegativeInt(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) {
      return null;
    }
    const parsed = Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

function parseStatusCode(value: unknown): number | null {
  const parsed = parseNonNegativeInt(value);
  if (parsed === null || parsed < 100 || parsed > 599) {
    return null;
  }
  return parsed;
}

function parseDurationMs(value: unknown, assumeSeconds = false): number | null {
  let num: number | null = null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    num = value;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length > 0 && trimmed !== '-') {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed)) {
        num = parsed;
      }
    }
  }
  if (num === null || num < 0) {
    return null;
  }
  return assumeSeconds ? Math.round(num * 1000 * 1000) / 1000 : num;
}

function parseFlexibleTimestampMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e11 ? Math.round(value * 1000) : Math.round(value);
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0 || trimmed === '-') {
      return null;
    }

    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const numeric = Number(trimmed);
      if (Number.isFinite(numeric) && numeric > 0) {
        return numeric < 1e11 ? Math.round(numeric * 1000) : Math.round(numeric);
      }
    }

    const ncsaMs = parseNcsaTimestampMs(trimmed);
    if (ncsaMs !== null) {
      return ncsaMs;
    }

    const parsedDate = Date.parse(trimmed);
    if (Number.isFinite(parsedDate) && parsedDate > 0) {
      return parsedDate;
    }
  }

  return null;
}

export function parseNcsaTimestampMs(raw: string): number | null {
  const match = NCSA_TIME_REGEX.exec(raw.trim());
  if (match === null) {
    return null;
  }

  const day = Number.parseInt(match[1] ?? '', 10);
  const monthKey = match[2] ?? '';
  const month = NCSA_MONTHS[monthKey];
  const year = Number.parseInt(match[3] ?? '', 10);
  const hour = Number.parseInt(match[4] ?? '', 10);
  const minute = Number.parseInt(match[5] ?? '', 10);
  const second = Number.parseInt(match[6] ?? '', 10);
  const sign = match[7] === '-' ? -1 : 1;
  const tzHours = Number.parseInt(match[8] ?? '', 10);
  const tzMinutes = Number.parseInt(match[9] ?? '', 10);

  if (month === undefined || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }

  const utcWithoutOffset = Date.UTC(year, month, day, hour, minute, second);
  const offsetMs = sign * (tzHours * 60 + tzMinutes) * 60_000;
  return utcWithoutOffset - offsetMs;
}

export function detectLineFormat(line: string): DetectedRecordFormat | null {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.startsWith('{')) {
    return 'json';
  }
  if (trimmed.includes('\t') && trimmed.split('\t').length >= 5) {
    return 'cloudfront-tsv';
  }
  if (CLF_COMBINED_REGEX.test(trimmed)) {
    return 'clf-combined';
  }
  return null;
}

function firstString(obj: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const val = normalizeNullableString(obj[key]);
    if (val !== null) {
      return val;
    }
  }
  return null;
}

function firstDefined(obj: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null) {
      return obj[key];
    }
  }
  return undefined;
}

function extractExtraMetadata(
  obj: Record<string, unknown>,
  consumedKeys: ReadonlySet<string>,
  privacyMasking: PrivacyMaskingMode,
): Readonly<Record<string, MetadataValue>> {
  const rawMeta: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (consumedKeys.has(key)) {
      continue;
    }
    rawMeta[key] = value;
  }
  return sanitizeExtraMetadata(rawMeta, privacyMasking);
}

const JSON_CONSUMED_KEYS = new Set<string>([
  'eventId',
  'requestId',
  'request_id',
  'x-edge-request-id',
  'x_edge_request_id',
  'timestamp',
  'eventTimestampMs',
  'event_timestamp_ms',
  'ts',
  'time',
  'eventTime',
  'clientIp',
  'client_ip',
  'c-ip',
  'c_ip',
  'remoteAddr',
  'remote_addr',
  'ip',
  'clientHostname',
  'client_hostname',
  'clientHost',
  'client_host',
  'remoteHost',
  'remote_host',
  'destinationHostname',
  'destination_hostname',
  'httpHost',
  'http_host',
  'host',
  'cs-host',
  'cs_host',
  'vhost',
  'x-host-header',
  'httpMethod',
  'http_method',
  'method',
  'cs-method',
  'cs_method',
  'urlPath',
  'url_path',
  'path',
  'uri',
  'cs-uri-stem',
  'cs_uri_stem',
  'url',
  'query',
  'queryString',
  'query_string',
  'cs-uri-query',
  'cs_uri_query',
  'httpVersion',
  'http_version',
  'protocol',
  'cs-protocol-version',
  'statusCode',
  'status_code',
  'status',
  'sc-status',
  'sc_status',
  'responseBytes',
  'response_bytes',
  'bytes',
  'sc-bytes',
  'sc_bytes',
  'durationMs',
  'duration_ms',
  'latencyMs',
  'latency_ms',
  'time-taken',
  'time_taken',
  'referrer',
  'referer',
  'cs-referer',
  'cs_referer',
  'userAgent',
  'user_agent',
  'cs-user-agent',
  'cs_user_agent',
]);

function parseJsonLine(
  line: string,
  envelope: KinesisRecordEnvelope,
  subRecordIndex: number,
  ingestTimestampMs: number,
  stripQuery: boolean,
  privacyMasking: PrivacyMaskingMode,
): CanonicalHttpEvent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`invalid JSON: ${msg}`);
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('JSON record must be a flat object');
  }

  const obj = parsed as Record<string, unknown>;
  const rawTimestamp = firstDefined(obj, [
    'eventTimestampMs',
    'event_timestamp_ms',
    'timestamp',
    'ts',
    'time',
    'eventTime',
  ]);
  const eventTimestampMs =
    parseFlexibleTimestampMs(rawTimestamp) ??
    envelope.approximateArrivalTimestampMs ??
    ingestTimestampMs;

  const rawPath = firstString(obj, [
    'urlPath',
    'url_path',
    'path',
    'cs-uri-stem',
    'cs_uri_stem',
    'uri',
    'url',
  ]);
  const rawQuery = firstString(obj, [
    'query',
    'queryString',
    'query_string',
    'cs-uri-query',
    'cs_uri_query',
  ]);
  const sanitizedUrl = sanitizeUrlPathAndQuery(rawPath, rawQuery, stripQuery, privacyMasking);

  const durationMs =
    parseDurationMs(
      firstDefined(obj, ['durationMs', 'duration_ms', 'latencyMs', 'latency_ms']),
      false,
    ) ?? parseDurationMs(firstDefined(obj, ['time-taken', 'time_taken']), true);

  const logicalRequestId = firstString(obj, [
    'eventId',
    'requestId',
    'request_id',
    'x-edge-request-id',
    'x_edge_request_id',
  ]);

  const httpHost = firstString(obj, [
    'httpHost',
    'http_host',
    'x-host-header',
    'cs-host',
    'cs_host',
    'host',
    'vhost',
  ]);
  const destinationHostname =
    firstString(obj, ['destinationHostname', 'destination_hostname']) ?? httpHost;

  return {
    eventId: computeEventId(
      envelope.shardId,
      envelope.sequenceNumber,
      subRecordIndex,
      logicalRequestId,
    ),
    eventTimestampMs,
    kinesisArrivalTimestampMs: envelope.approximateArrivalTimestampMs,
    ingestTimestampMs,
    clientIp: firstString(obj, [
      'clientIp',
      'client_ip',
      'c-ip',
      'c_ip',
      'remoteAddr',
      'remote_addr',
      'ip',
    ]),
    clientHostname: firstString(obj, [
      'clientHostname',
      'client_hostname',
      'clientHost',
      'client_host',
      'remoteHost',
      'remote_host',
    ]),
    destinationHostname,
    httpHost,
    httpMethod:
      firstString(obj, ['httpMethod', 'http_method', 'method', 'cs-method', 'cs_method'])?.toUpperCase() ??
      null,
    urlPath: sanitizedUrl.urlPath,
    queryParamsSanitized: sanitizedUrl.queryParamsSanitized,
    httpVersion: firstString(obj, ['httpVersion', 'http_version', 'cs-protocol-version', 'protocol']),
    statusCode: parseStatusCode(
      firstDefined(obj, ['statusCode', 'status_code', 'status', 'sc-status', 'sc_status']),
    ),
    responseBytes: parseNonNegativeInt(
      firstDefined(obj, ['responseBytes', 'response_bytes', 'sc-bytes', 'sc_bytes', 'bytes']),
    ),
    durationMs,
    referrer: sanitizeReferrer(
      firstString(obj, ['referrer', 'referer', 'cs-referer', 'cs_referer']),
      privacyMasking,
    ),
    userAgent: sanitizeUserAgent(
      firstString(obj, ['userAgent', 'user_agent', 'cs-user-agent', 'cs_user_agent']),
      privacyMasking,
    ),
    extraMetadata: extractExtraMetadata(obj, JSON_CONSUMED_KEYS, privacyMasking),
    kinesisShardId: envelope.shardId,
    kinesisSequenceNumber: envelope.sequenceNumber,
    kinesisPartitionKey: envelope.partitionKey,
    rawRecord: line,
  };
}

function parseCloudFrontTsvLine(
  line: string,
  envelope: KinesisRecordEnvelope,
  subRecordIndex: number,
  ingestTimestampMs: number,
  stripQuery: boolean,
  privacyMasking: PrivacyMaskingMode,
  explicitFields: readonly string[] | null | undefined,
): CanonicalHttpEvent {
  const columns = line.split('\t');
  if (columns.length < 4) {
    throw new Error(`expected at least 4 tab-delimited columns, found ${columns.length}`);
  }

  const fieldSchema = resolveCloudFrontFieldSchema(columns, explicitFields);
  const mapped: Record<string, string> = {};
  const count = Math.min(columns.length, fieldSchema.length);
  for (let i = 0; i < count; i += 1) {
    const fieldName = fieldSchema[i];
    const colVal = columns[i];
    if (fieldName !== undefined && colVal !== undefined) {
      mapped[fieldName] = colVal;
    }
  }

  const parsedTs = parseFlexibleTimestampMs(mapped['timestamp']);
  if (parsedTs === null && envelope.approximateArrivalTimestampMs === null) {
    throw new Error('missing valid timestamp column in CloudFront TSV record');
  }

  const rawPath = normalizeNullableString(mapped['cs-uri-stem']);
  const rawQueryRaw = normalizeNullableString(mapped['cs-uri-query']);
  const rawQuery = rawQueryRaw !== null ? safeDecodeUriComponent(rawQueryRaw) : null;
  const sanitizedUrl = sanitizeUrlPathAndQuery(
    rawPath !== null ? safeDecodeUriComponent(rawPath) : null,
    rawQuery,
    stripQuery,
    privacyMasking,
  );

  const rawUa = normalizeNullableString(mapped['cs-user-agent']);
  const rawReferer = normalizeNullableString(mapped['cs-referer']);
  const httpHost =
    normalizeNullableString(mapped['x-host-header']) ?? normalizeNullableString(mapped['cs-host']);
  const clientIp = normalizeNullableString(mapped['c-ip']);
  const clientHostname = clientIp === null ? deriveCloudFrontOriginLabel(mapped) : null;

  const extraRaw: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(mapped)) {
    if (
      k === 'x-edge-location' ||
      k === 'cs-protocol' ||
      k === 'c-ip-version' ||
      k === 'time-to-first-byte' ||
      k === 'cs-bytes' ||
      k === 'x-edge-result-type' ||
      k === 'x-edge-response-result-type' ||
      k === 'x-edge-detailed-result-type' ||
      k === 'ssl-protocol' ||
      k === 'sc-content-type' ||
      k === 'c-country' ||
      k === 'origin-fbl' ||
      k === 'origin-lbl' ||
      k === 'asn'
    ) {
      const normalized = normalizeNullableString(v);
      if (normalized !== null) {
        extraRaw[k] = normalized;
      }
    }
  }

  return {
    eventId: computeEventId(
      envelope.shardId,
      envelope.sequenceNumber,
      subRecordIndex,
      normalizeNullableString(mapped['x-edge-request-id']),
    ),
    eventTimestampMs: parsedTs ?? envelope.approximateArrivalTimestampMs ?? ingestTimestampMs,
    kinesisArrivalTimestampMs: envelope.approximateArrivalTimestampMs,
    ingestTimestampMs,
    clientIp,
    clientHostname,
    destinationHostname: normalizeNullableString(mapped['cs-host']) ?? httpHost,
    httpHost,
    httpMethod: normalizeNullableString(mapped['cs-method'])?.toUpperCase() ?? null,
    urlPath: sanitizedUrl.urlPath,
    queryParamsSanitized: sanitizedUrl.queryParamsSanitized,
    httpVersion: normalizeNullableString(mapped['cs-protocol-version']),
    statusCode: parseStatusCode(mapped['sc-status']),
    responseBytes: parseNonNegativeInt(mapped['sc-bytes']),
    durationMs: parseDurationMs(mapped['time-taken'], true),
    referrer: sanitizeReferrer(
      rawReferer !== null ? safeDecodeUriComponent(rawReferer) : null,
      privacyMasking,
    ),
    userAgent: sanitizeUserAgent(
      rawUa !== null ? safeDecodeUriComponent(rawUa) : null,
      privacyMasking,
    ),
    extraMetadata: sanitizeExtraMetadata(extraRaw, privacyMasking),
    kinesisShardId: envelope.shardId,
    kinesisSequenceNumber: envelope.sequenceNumber,
    kinesisPartitionKey: envelope.partitionKey,
    rawRecord: line,
  };
}

function parseClfCombinedLine(
  line: string,
  envelope: KinesisRecordEnvelope,
  subRecordIndex: number,
  ingestTimestampMs: number,
  stripQuery: boolean,
  privacyMasking: PrivacyMaskingMode,
): CanonicalHttpEvent {
  const match = CLF_COMBINED_REGEX.exec(line);
  if (match === null || match.groups === undefined) {
    throw new Error('line does not match NCSA Common/Combined Log Format');
  }

  const groups = match.groups;
  const parsedTs = parseNcsaTimestampMs(groups['timestamp'] ?? '');
  if (parsedTs === null) {
    throw new Error(`unparseable NCSA timestamp "${groups['timestamp'] ?? ''}"`);
  }

  const requestLine = (groups['request'] ?? '').trim();
  const requestParts = requestLine.split(/\s+/);
  const httpMethod =
    requestParts.length >= 2 ? (normalizeNullableString(requestParts[0])?.toUpperCase() ?? null) : null;
  const rawUri =
    requestParts.length >= 2
      ? normalizeNullableString(requestParts[1])
      : normalizeNullableString(requestParts[0]);
  const httpVersion = requestParts.length >= 3 ? normalizeNullableString(requestParts[2]) : null;

  const sanitizedUrl = sanitizeUrlPathAndQuery(rawUri, null, stripQuery, privacyMasking);
  const vhost = normalizeNullableString(groups['vhost']);
  const pid = normalizeNullableString(groups['pid']);
  const clientAddr = normalizeNullableString(groups['clientAddr']);
  const addrIsIp = clientAddr !== null && isIP(clientAddr) !== 0;

  const extraRaw: Record<string, unknown> = {};
  if (pid !== null) {
    extraRaw['pid'] = pid;
  }

  return {
    eventId: computeEventId(envelope.shardId, envelope.sequenceNumber, subRecordIndex, null),
    eventTimestampMs: parsedTs,
    kinesisArrivalTimestampMs: envelope.approximateArrivalTimestampMs,
    ingestTimestampMs,
    clientIp: addrIsIp ? clientAddr : null,
    clientHostname: !addrIsIp ? clientAddr : null,
    destinationHostname: vhost,
    httpHost: vhost,
    httpMethod,
    urlPath: sanitizedUrl.urlPath,
    queryParamsSanitized: sanitizedUrl.queryParamsSanitized,
    httpVersion,
    statusCode: parseStatusCode(groups['status']),
    responseBytes: parseNonNegativeInt(groups['bytes']),
    durationMs: null,
    referrer: sanitizeReferrer(normalizeNullableString(groups['referrer']), privacyMasking),
    userAgent: sanitizeUserAgent(normalizeNullableString(groups['userAgent']), privacyMasking),
    extraMetadata: sanitizeExtraMetadata(extraRaw, privacyMasking),
    kinesisShardId: envelope.shardId,
    kinesisSequenceNumber: envelope.sequenceNumber,
    kinesisPartitionKey: envelope.partitionKey,
    rawRecord: line,
  };
}

/**
 * Parses a Kinesis record envelope (which may contain one or multiple newline-
 * delimited log entries) into validated CanonicalHttpEvents.
 */
export function parseKinesisRecord(
  envelope: KinesisRecordEnvelope,
  options: ParseRecordOptions,
): ParseRecordResult {
  const payload = decodePayload(envelope.rawData);
  const ingestTimestampMs = envelope.ingestTimestampMs ?? Date.now();
  const lines = payload.split(/\r?\n/);
  const cloudFrontFields = options.cloudFrontFields ?? null;
  const privacyMasking: PrivacyMaskingMode = options.sanitizer?.privacyMasking ?? 'none';
  const stripQuery = options.sanitizer?.stripQuery ?? privacyMasking === 'strict';

  const events: CanonicalHttpEvent[] = [];
  const errors: ParseErrorDetail[] = [];
  let formatDetected: DetectedRecordFormat | null =
    options.format === 'auto' ? null : options.format;

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    if (rawLine === undefined) {
      continue;
    }
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      continue;
    }

    const activeFormat: DetectedRecordFormat | null =
      options.format === 'auto' ? detectLineFormat(trimmed) : options.format;

    if (activeFormat === null) {
      errors.push({
        lineNumber: i + 1,
        reason: 'unable to detect log format (expected json, cloudfront-tsv, or clf-combined)',
        snippet: trimmed.slice(0, 120),
      });
      continue;
    }

    formatDetected ??= activeFormat;

    try {
      let event: CanonicalHttpEvent;
      if (activeFormat === 'json') {
        event = parseJsonLine(
          trimmed,
          envelope,
          i,
          ingestTimestampMs,
          stripQuery,
          privacyMasking,
        );
      } else if (activeFormat === 'cloudfront-tsv') {
        event = parseCloudFrontTsvLine(
          trimmed,
          envelope,
          i,
          ingestTimestampMs,
          stripQuery,
          privacyMasking,
          cloudFrontFields,
        );
      } else {
        event = parseClfCombinedLine(
          trimmed,
          envelope,
          i,
          ingestTimestampMs,
          stripQuery,
          privacyMasking,
        );
      }
      events.push(event);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      errors.push({
        lineNumber: i + 1,
        reason,
        snippet: trimmed.slice(0, 120),
      });
    }
  }

  return {
    events,
    errors,
    formatDetected,
  };
}
