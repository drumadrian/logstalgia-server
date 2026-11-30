import { createHmac } from 'node:crypto';
import { isIPv4, isIPv6 } from 'node:net';
import type { IpPrivacyMode, PrivacyMaskingMode } from '../config/env.js';
import type { CanonicalHttpEvent, MetadataValue, PublicSafeEvent } from './canonical-event.js';

export interface SanitizerOptions {
  readonly privacyMasking: PrivacyMaskingMode;
  readonly stripQuery: boolean;
  readonly ipPrivacyMode: IpPrivacyMode;
  readonly ipHmacSecret: string | null;
}

export const DEFAULT_SANITIZER_OPTIONS: SanitizerOptions = Object.freeze({
  privacyMasking: 'none',
  stripQuery: false,
  ipPrivacyMode: 'full',
  ipHmacSecret: null,
});

export interface SanitizedUrlParts {
  readonly urlPath: string | null;
  readonly queryParamsSanitized: string | null;
}

export interface FormatLogstalgiaOptions {
  readonly privacyMasking?: PrivacyMaskingMode;
  readonly stripQuery?: boolean;
  readonly ipPrivacyMode?: IpPrivacyMode;
  readonly ipHmacSecret?: string | null;
  /**
   * Optional render timestamp override (ms) used when clamping late-arriving
   * events to the live wall clock so Logstalgia --sync never drops them.
   */
  readonly renderTimestampMs?: number;
  /**
   * Optional explicit PID / grouping token for `--paddle-mode pid`.
   */
  readonly pidToken?: string;
}

/**
 * Exact PCRE2-equivalent custom log regex verified from upstream
 * `acaudwell/Logstalgia` v1.1.5 (`src/custom.cpp:17`).
 */
export const UPSTREAM_LOGSTALGIA_CUSTOM_REGEX =
  /^([^|]*)\|([^|]*)\|([^|]*)\|([^|]*)\|([^|]*)(?:\|([^|]*))?(?:\|#?([^|]*))?(?:\|([^|]*))?(?:\|([^|]*))?(?:\|([^|]*))?(?:\|([^|]*))?$/;

const SENSITIVE_KEY_PATTERN =
  /(auth|cookie|token|secret|passw|api[_-]?key|jwt|session|cred|private|bearer|signature|x-amz-security)/i;

const SENSITIVE_VALUE_PATTERN =
  /(?:\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b)/i;

/**
 * Strips control characters, newlines, pipes (`|`), and non-ASCII bytes so
 * values cannot break Logstalgia's pipe-delimited parser (`CustomAccessLog`)
 * or trigger upstream `filterLogLine` corruption.
 */
export function stripLogstalgiaUnsafeChars(value: string, maxLength = 512): string {
  let out = '';
  const limit = Math.min(value.length, maxLength);
  for (let i = 0; i < limit; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      continue;
    }
    const ch = value.charAt(i);
    if (ch === '|') {
      out += '_';
    } else if (code > 0x7e) {
      out += '?';
    } else {
      out += ch;
    }
  }
  return out.trim();
}

/**
 * Normalizes URL path and query string according to `privacyMasking` and
 * `stripQuery`:
 * - Default (`privacyMasking='none'`, `stripQuery=false`): preserves full
 *   unmasked path and full query string (keys AND values) with wire-safe
 *   delimiter/control-char neutralization only.
 * - `stripQuery=true`: strips query string completely.
 * - Opt-in `privacyMasking='strict'` with `stripQuery=false`: retains only
 *   sanitized parameter keys (never values) and strips URL credentials.
 */
export function sanitizeUrlPathAndQuery(
  rawPath: string | null,
  rawQuery: string | null,
  stripQuery: boolean,
  privacyMasking: PrivacyMaskingMode = 'none',
): SanitizedUrlParts {
  if (rawPath === null && rawQuery === null) {
    return { urlPath: null, queryParamsSanitized: null };
  }

  let pathPart = rawPath ?? '';
  let combinedQuery = '';

  // Strip fragment if embedded
  const hashIdx = pathPart.indexOf('#');
  if (hashIdx >= 0) {
    pathPart = pathPart.slice(0, hashIdx);
  }

  // If a full URL was logged as the path (e.g., proxy request), extract pathname + query
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(pathPart)) {
    try {
      const parsed = new URL(pathPart);
      pathPart = parsed.pathname;
      if (parsed.search.length > 1) {
        combinedQuery = parsed.search.slice(1);
      }
    } catch {
      pathPart = pathPart.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/]+/, '');
    }
  }

  // Separate query embedded in rawPath
  const qIdx = pathPart.indexOf('?');
  if (qIdx >= 0) {
    const embeddedQuery = pathPart.slice(qIdx + 1);
    pathPart = pathPart.slice(0, qIdx);
    combinedQuery = combinedQuery.length > 0 ? `${combinedQuery}&${embeddedQuery}` : embeddedQuery;
  }

  if (rawQuery !== null) {
    const cleanedRawQuery = rawQuery.replace(/^\?/, '').split('#')[0] ?? '';
    if (cleanedRawQuery.length > 0 && cleanedRawQuery !== '-') {
      combinedQuery =
        combinedQuery.length > 0 ? `${combinedQuery}&${cleanedRawQuery}` : cleanedRawQuery;
    }
  }

  const sanitizedPath = stripLogstalgiaUnsafeChars(pathPart, 512);
  const finalPath = sanitizedPath.length > 0 ? sanitizedPath : null;

  if (stripQuery || combinedQuery.length === 0) {
    return {
      urlPath: finalPath,
      queryParamsSanitized: null,
    };
  }

  if (privacyMasking === 'none') {
    const safeQuery = stripLogstalgiaUnsafeChars(combinedQuery, 512);
    return {
      urlPath: finalPath,
      queryParamsSanitized: safeQuery.length > 0 ? safeQuery : null,
    };
  }

  // Opt-in strict mode: retain ONLY sanitized query parameter names, never values.
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const pair of combinedQuery.split('&')) {
    if (pair.length === 0) {
      continue;
    }
    const eqIdx = pair.indexOf('=');
    const rawKey = eqIdx >= 0 ? pair.slice(0, eqIdx) : pair;
    const safeKey = stripLogstalgiaUnsafeChars(rawKey, 64).replace(/[^a-zA-Z0-9._-]/g, '_');
    if (safeKey.length > 0 && !seen.has(safeKey)) {
      seen.add(safeKey);
      keys.push(safeKey);
    }
    if (keys.length >= 20) {
      break;
    }
  }

  return {
    urlPath: finalPath,
    queryParamsSanitized: keys.length > 0 ? keys.join('&') : null,
  };
}

function expandIpv6ToGroups(ip: string): string[] | null {
  let normalized = ip.toLowerCase();
  const lastColon = normalized.lastIndexOf(':');
  if (lastColon >= 0 && normalized.includes('.')) {
    const ipv4Tail = normalized.slice(lastColon + 1);
    if (!isIPv4(ipv4Tail)) {
      return null;
    }
    const octets = ipv4Tail.split('.').map((o) => Number.parseInt(o, 10));
    if (octets.length !== 4 || octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) {
      return null;
    }
    const hi = (((octets[0] ?? 0) << 8) | (octets[1] ?? 0)).toString(16);
    const lo = (((octets[2] ?? 0) << 8) | (octets[3] ?? 0)).toString(16);
    normalized = `${normalized.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = normalized.split('::');
  if (halves.length > 2) {
    return null;
  }

  const left = (halves[0] ?? '').length > 0 ? (halves[0] ?? '').split(':') : [];
  const right =
    halves.length === 2 && (halves[1] ?? '').length > 0 ? (halves[1] ?? '').split(':') : [];
  const missing = 8 - (left.length + right.length);

  if (halves.length === 1 && missing !== 0) {
    return null;
  }
  if (missing < 0) {
    return null;
  }

  const zeros = Array.from({ length: missing }, () => '0');
  return [...left, ...zeros, ...right].map((g) => g.replace(/^0+/, '') || '0');
}

/**
 * Formats a client identifier preferring full `clientHostname` first, falling
 * back to `clientIp` (IPv4/IPv6) when no hostname is present:
 * - `full` (default under `PRIVACY_MASKING=none`): unmasked hostname or IP verbatim
 * - `subnet` (opt-in): masks IPv4 to `/24`, IPv6 to `/48`, or multi-label hostnames
 * - `hmac-pseudonym` (opt-in): deterministic keyed HMAC-SHA256 (`anon-<12hex>`)
 */
export function sanitizeClientIdentifier(
  clientIp: string | null,
  clientHostname: string | null,
  mode: IpPrivacyMode = 'full',
  hmacSecret: string | null = null,
): string {
  const cleanHost = clientHostname !== null ? stripLogstalgiaUnsafeChars(clientHostname, 128) : '';
  const cleanIp = clientIp !== null ? stripLogstalgiaUnsafeChars(clientIp, 128) : '';
  const cleaned =
    cleanHost.length > 0 && cleanHost !== '-'
      ? cleanHost
      : cleanIp.length > 0 && cleanIp !== '-'
        ? cleanIp
        : '';

  if (cleaned.length === 0) {
    return 'unknown';
  }

  if (mode === 'full') {
    return cleaned;
  }

  if (mode === 'hmac-pseudonym') {
    if (hmacSecret === null || hmacSecret.length < 16) {
      throw new Error('IP_HMAC_SECRET (>= 16 chars) is required for hmac-pseudonym mode');
    }
    const digest = createHmac('sha256', hmacSecret).update(cleaned).digest('hex').slice(0, 12);
    return `anon-${digest}`;
  }

  // mode === 'subnet'
  if (isIPv4(cleaned)) {
    const octets = cleaned.split('.');
    return `${octets[0] ?? '0'}.${octets[1] ?? '0'}.${octets[2] ?? '0'}.0/24`;
  }

  if (isIPv6(cleaned)) {
    const mappedMatch = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(cleaned);
    if (mappedMatch !== null && mappedMatch[1] !== undefined && isIPv4(mappedMatch[1])) {
      const octets = mappedMatch[1].split('.');
      return `${octets[0] ?? '0'}.${octets[1] ?? '0'}.${octets[2] ?? '0'}.0/24`;
    }
    const groups = expandIpv6ToGroups(cleaned);
    if (groups !== null) {
      return `${groups[0] ?? '0'}:${groups[1] ?? '0'}:${groups[2] ?? '0'}::/48`;
    }
    return 'ipv6-masked';
  }

  const labels = cleaned.split('.');
  if (labels.length >= 3) {
    return labels.slice(1).join('.');
  }
  return cleaned;
}

/**
 * Formats referrer URLs:
 * - Default (`privacyMasking='none'`): preserves full referrer with wire-safe
 *   delimiter/control-char neutralization only.
 * - Opt-in (`privacyMasking='strict'`): strips credentials, query strings, and fragments.
 */
export function sanitizeReferrer(
  rawReferrer: string | null,
  privacyMasking: PrivacyMaskingMode = 'none',
): string | null {
  if (rawReferrer === null) {
    return null;
  }
  const trimmed = rawReferrer.trim();
  if (trimmed.length === 0 || trimmed === '-') {
    return null;
  }

  if (privacyMasking === 'none') {
    const safe = stripLogstalgiaUnsafeChars(trimmed, 512);
    return safe.length > 0 ? safe : null;
  }

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const safe = stripLogstalgiaUnsafeChars(
        `${parsed.protocol}//${parsed.host}${parsed.pathname}`,
        256,
      );
      return safe.length > 0 ? safe : null;
    } catch {
      return null;
    }
  }

  const withoutQuery = trimmed.split('?')[0]?.split('#')[0] ?? '';
  if (SENSITIVE_VALUE_PATTERN.test(withoutQuery)) {
    return null;
  }
  const safe = stripLogstalgiaUnsafeChars(withoutQuery, 256);
  return safe.length > 0 ? safe : null;
}

/**
 * Formats User-Agent strings:
 * - Default (`privacyMasking='none'`): preserves full UA with wire-safe cleaning.
 * - Opt-in (`privacyMasking='strict'`): redacts embedded bearer tokens / JWTs.
 */
export function sanitizeUserAgent(
  rawUa: string | null,
  privacyMasking: PrivacyMaskingMode = 'none',
): string | null {
  if (rawUa === null) {
    return null;
  }
  const trimmed = rawUa.trim();
  if (trimmed.length === 0 || trimmed === '-') {
    return null;
  }
  const candidate =
    privacyMasking === 'strict' ? trimmed.replace(SENSITIVE_VALUE_PATTERN, '[REDACTED]') : trimmed;
  const safe = stripLogstalgiaUnsafeChars(candidate, 256);
  return safe.length > 0 ? safe : null;
}

/**
 * Filters/normalizes extra HTTP metadata:
 * - Default (`privacyMasking='none'`): preserves all primitive metadata keys
 *   and values with wire-safe cleaning.
 * - Opt-in (`privacyMasking='strict'`): drops sensitive keys (`Authorization`,
 *   `Cookie`, `token`, `secret`, `api_key`, `jwt`) and redacts bearer/JWT values.
 */
export function sanitizeExtraMetadata(
  raw: Readonly<Record<string, unknown>>,
  privacyMasking: PrivacyMaskingMode = 'none',
): Readonly<Record<string, MetadataValue>> {
  const result: Record<string, MetadataValue> = {};

  for (const [key, value] of Object.entries(raw)) {
    if (privacyMasking === 'strict' && SENSITIVE_KEY_PATTERN.test(key)) {
      continue;
    }
    const safeKey = stripLogstalgiaUnsafeChars(key, 64);
    if (safeKey.length === 0) {
      continue;
    }

    if (value === null) {
      result[safeKey] = null;
    } else if (typeof value === 'boolean') {
      result[safeKey] = value;
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      result[safeKey] = value;
    } else if (typeof value === 'string') {
      if (privacyMasking === 'strict' && SENSITIVE_VALUE_PATTERN.test(value)) {
        continue;
      }
      result[safeKey] = stripLogstalgiaUnsafeChars(value, 256);
    }
  }

  return Object.freeze(result);
}

/**
 * Returns a deterministic RGB hex color (without `#`) matching HTTP status
 * classes for Logstalgia's 7th custom log column (`response_colour`).
 */
export function statusCodeToHexColour(statusCode: number | null): string {
  if (statusCode === null) {
    return '99AABB';
  }
  if (statusCode < 200) {
    return '00E5FF';
  }
  if (statusCode < 300) {
    return '00FF66';
  }
  if (statusCode < 400) {
    return 'FFCC00';
  }
  if (statusCode < 500) {
    return 'FF6600';
  }
  return 'FF2233';
}

/**
 * Formats a CanonicalHttpEvent into Logstalgia v1.1.5's exact 11-column
 * pipe-delimited custom log format:
 * `timestamp|hostname|path|response_code|response_size|success|response_colour|referrer|user_agent|virtual_host|pid`
 *
 * Guarantees compliance with upstream `CustomAccessLog::parseLine()` and
 * `LogEntry::validate()` (timestamp >= 1, non-empty hostname and path, zero
 * embedded pipes or newlines).
 */
export function formatLogstalgiaLine(
  event: CanonicalHttpEvent,
  options: FormatLogstalgiaOptions = {},
): string {
  const privacyMasking: PrivacyMaskingMode = options.privacyMasking ?? 'none';
  const ipPrivacyMode: IpPrivacyMode =
    options.ipPrivacyMode ?? (privacyMasking === 'strict' ? 'subnet' : 'full');
  const ipHmacSecret = options.ipHmacSecret ?? null;
  const stripQuery = options.stripQuery ?? privacyMasking === 'strict';

  const effectiveMs = options.renderTimestampMs ?? event.eventTimestampMs;
  const timestampSec = Math.max(1, Math.floor(effectiveMs / 1000));

  const hostname = sanitizeClientIdentifier(
    event.clientIp,
    event.clientHostname,
    ipPrivacyMode,
    ipHmacSecret,
  );

  const rawPath = event.urlPath !== null ? stripLogstalgiaUnsafeChars(event.urlPath, 256) : '';
  const basePath = rawPath.length > 0 ? rawPath : '/';
  const includeQuery =
    privacyMasking === 'none' &&
    !stripQuery &&
    event.queryParamsSanitized !== null &&
    event.queryParamsSanitized.length > 0;
  const safeQuery = includeQuery
    ? stripLogstalgiaUnsafeChars(event.queryParamsSanitized, 256)
    : '';
  const path = safeQuery.length > 0 ? `${basePath}?${safeQuery}` : basePath;

  const responseCode = event.statusCode !== null ? String(event.statusCode) : '000';
  const responseSize =
    event.responseBytes !== null && event.responseBytes >= 0 ? Math.trunc(event.responseBytes) : 0;

  const success = event.statusCode === null || event.statusCode < 400 ? '1' : '0';
  const colour = statusCodeToHexColour(event.statusCode);
  const referrer = event.referrer !== null ? stripLogstalgiaUnsafeChars(event.referrer, 256) : '';
  const userAgent =
    event.userAgent !== null ? stripLogstalgiaUnsafeChars(event.userAgent, 200) : '';
  const vhostSource = event.httpHost ?? event.destinationHostname ?? '';
  const vhost = stripLogstalgiaUnsafeChars(vhostSource, 128);
  const pidSource =
    options.pidToken ??
    (typeof event.extraMetadata['pid'] === 'string' ? event.extraMetadata['pid'] : '');
  const pid = stripLogstalgiaUnsafeChars(pidSource, 64);

  return [
    String(timestampSec),
    hostname,
    path,
    responseCode,
    String(responseSize),
    success,
    colour,
    referrer,
    userAgent,
    vhost,
    pid,
  ].join('|');
}

/**
 * Converts a CanonicalHttpEvent into a browser-facing PublicSafeEvent.
 * Under default `PRIVACY_MASKING=none` / `ipPrivacyMode='full'`, preserves
 * full unmasked clientHostname, clientIp, destination/virtual host, path,
 * query, referrer, userAgent, and metadata while omitting `rawRecord`.
 */
export function toPublicSafeEvent(
  event: CanonicalHttpEvent,
  options: Partial<Pick<SanitizerOptions, 'privacyMasking' | 'ipPrivacyMode' | 'ipHmacSecret'>> = {},
): PublicSafeEvent {
  const privacyMasking: PrivacyMaskingMode = options.privacyMasking ?? 'none';
  const ipPrivacyMode: IpPrivacyMode =
    options.ipPrivacyMode ?? (privacyMasking === 'strict' ? 'subnet' : 'full');
  const ipHmacSecret = options.ipHmacSecret ?? null;
  const unmaskClient = ipPrivacyMode === 'full';

  return {
    eventId: event.eventId,
    eventTimestampMs: event.eventTimestampMs,
    kinesisArrivalTimestampMs: event.kinesisArrivalTimestampMs,
    ingestTimestampMs: event.ingestTimestampMs,
    clientDisplay: sanitizeClientIdentifier(
      event.clientIp,
      event.clientHostname,
      ipPrivacyMode,
      ipHmacSecret,
    ),
    clientHostname: unmaskClient ? event.clientHostname : null,
    clientIp: unmaskClient ? event.clientIp : null,
    destinationHostname: event.destinationHostname,
    httpHost: event.httpHost,
    httpMethod: event.httpMethod,
    urlPath: event.urlPath ?? '/',
    queryParamsSanitized: event.queryParamsSanitized,
    httpVersion: event.httpVersion,
    statusCode: event.statusCode,
    responseBytes: event.responseBytes,
    durationMs: event.durationMs,
    referrer: event.referrer,
    userAgent: event.userAgent,
    extraMetadata: event.extraMetadata,
    kinesisShardId: event.kinesisShardId,
  };
}
