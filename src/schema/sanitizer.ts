import { createHmac } from 'node:crypto';
import { isIPv4, isIPv6 } from 'node:net';
import type { IpPrivacyMode } from '../config/env.js';
import type { CanonicalHttpEvent, MetadataValue, PublicSafeEvent } from './canonical-event.js';

export interface SanitizerOptions {
  readonly stripQuery: boolean;
  readonly ipPrivacyMode: IpPrivacyMode;
  readonly ipHmacSecret: string | null;
}

export interface SanitizedUrlParts {
  readonly urlPath: string | null;
  readonly queryParamsSanitized: string | null;
}

export interface FormatLogstalgiaOptions {
  readonly ipPrivacyMode: IpPrivacyMode;
  readonly ipHmacSecret: string | null;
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
export function stripLogstalgiaUnsafeChars(value: string, maxLength = 256): string {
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
 * Redacts query string values while normalizing the path component.
 * - If `stripQuery` is true, drops query strings completely.
 * - If `stripQuery` is false, preserves sanitized parameter NAMES only (never
 *   parameter values).
 */
export function sanitizeUrlPathAndQuery(
  rawPath: string | null,
  rawQuery: string | null,
  stripQuery: boolean,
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

  // If a full URL was logged as the path (e.g., proxy request), strip scheme/credentials/host
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(pathPart)) {
    try {
      const parsed = new URL(pathPart);
      pathPart = parsed.pathname;
      if (parsed.search.length > 1) {
        combinedQuery = parsed.search.slice(1);
      }
    } catch {
      // Fallback: strip userinfo credentials if present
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

  // Retain ONLY sanitized query parameter names, never values.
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
  // Handle IPv4-mapped IPv6 like ::ffff:198.51.100.42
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
  const right = halves.length === 2 && (halves[1] ?? '').length > 0 ? (halves[1] ?? '').split(':') : [];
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
 * Formats a client IP or hostname according to the configured privacy mode:
 * - `full`: cleaned IP/hostname verbatim
 * - `subnet`: masks IPv4 to `/24` (`a.b.c.0/24`) and IPv6 to `/48` (`g1:g2:g3::/48`);
 *   masks multi-label hostnames by stripping the leftmost label
 * - `hmac-pseudonym`: deterministic keyed HMAC-SHA256 pseudonym (`anon-<12hex>`)
 */
export function sanitizeClientIdentifier(
  clientIp: string | null,
  clientHostname: string | null,
  mode: IpPrivacyMode,
  hmacSecret: string | null,
): string {
  const raw = clientIp ?? clientHostname;
  if (raw === null) {
    return 'unknown';
  }
  const cleaned = stripLogstalgiaUnsafeChars(raw, 128);
  if (cleaned.length === 0 || cleaned === '-') {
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
    // Strip IPv4-mapped prefix cleanly if present (::ffff:a.b.c.d -> a.b.c.0/24)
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

  // Hostname fallback: drop leftmost label when 3+ labels exist
  const labels = cleaned.split('.');
  if (labels.length >= 3) {
    return labels.slice(1).join('.');
  }
  return cleaned;
}

/**
 * Strips credentials, query strings, and fragments from referrer URLs.
 */
export function sanitizeReferrer(rawReferrer: string | null): string | null {
  if (rawReferrer === null) {
    return null;
  }
  const trimmed = rawReferrer.trim();
  if (trimmed.length === 0 || trimmed === '-') {
    return null;
  }

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const safe = stripLogstalgiaUnsafeChars(`${parsed.protocol}//${parsed.host}${parsed.pathname}`, 256);
      return safe.length > 0 ? safe : null;
    } catch {
      return null;
    }
  }

  // Non-URL referrer: strip query/fragment/sensitive patterns
  const withoutQuery = trimmed.split('?')[0]?.split('#')[0] ?? '';
  if (SENSITIVE_VALUE_PATTERN.test(withoutQuery)) {
    return null;
  }
  const safe = stripLogstalgiaUnsafeChars(withoutQuery, 256);
  return safe.length > 0 ? safe : null;
}

/**
 * Sanitizes User-Agent strings, stripping control characters, pipes, and any
 * accidentally embedded bearer tokens or JWTs.
 */
export function sanitizeUserAgent(rawUa: string | null): string | null {
  if (rawUa === null) {
    return null;
  }
  const trimmed = rawUa.trim();
  if (trimmed.length === 0 || trimmed === '-') {
    return null;
  }
  const redacted = trimmed.replace(SENSITIVE_VALUE_PATTERN, '[REDACTED]');
  const safe = stripLogstalgiaUnsafeChars(redacted, 160);
  return safe.length > 0 ? safe : null;
}

/**
 * Filters extra metadata to drop any sensitive keys (Authorization, Cookie,
 * tokens, secrets, API keys) and coerce safe primitives only.
 */
export function sanitizeExtraMetadata(
  raw: Readonly<Record<string, unknown>>,
): Readonly<Record<string, MetadataValue>> {
  const result: Record<string, MetadataValue> = {};

  for (const [key, value] of Object.entries(raw)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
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
      if (SENSITIVE_VALUE_PATTERN.test(value)) {
        continue;
      }
      result[safeKey] = stripLogstalgiaUnsafeChars(value, 160);
    }
    // Nested objects/arrays (e.g. raw headers maps) are intentionally dropped
    // unless explicitly promoted to typed canonical fields.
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
  options: FormatLogstalgiaOptions,
): string {
  const effectiveMs = options.renderTimestampMs ?? event.eventTimestampMs;
  const timestampSec = Math.max(1, Math.floor(effectiveMs / 1000));

  const hostname = sanitizeClientIdentifier(
    event.clientIp,
    event.clientHostname,
    options.ipPrivacyMode,
    options.ipHmacSecret,
  );

  const rawPath = event.urlPath !== null ? stripLogstalgiaUnsafeChars(event.urlPath, 256) : '';
  const path = rawPath.length > 0 ? rawPath : '/';

  const responseCode = event.statusCode !== null ? String(event.statusCode) : '000';
  const responseSize =
    event.responseBytes !== null && event.responseBytes >= 0 ? Math.trunc(event.responseBytes) : 0;

  const success = event.statusCode === null || event.statusCode < 400 ? '1' : '0';
  const colour = statusCodeToHexColour(event.statusCode);
  const referrer = event.referrer !== null ? stripLogstalgiaUnsafeChars(event.referrer, 200) : '';
  const userAgent = event.userAgent !== null ? stripLogstalgiaUnsafeChars(event.userAgent, 160) : '';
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
 * Converts a CanonicalHttpEvent into a strictly browser-safe PublicSafeEvent
 * with raw payloads omitted and client IP masked per configuration.
 */
export function toPublicSafeEvent(
  event: CanonicalHttpEvent,
  options: Pick<SanitizerOptions, 'ipPrivacyMode' | 'ipHmacSecret'>,
): PublicSafeEvent {
  return {
    eventId: event.eventId,
    eventTimestampMs: event.eventTimestampMs,
    kinesisArrivalTimestampMs: event.kinesisArrivalTimestampMs,
    ingestTimestampMs: event.ingestTimestampMs,
    clientDisplay: sanitizeClientIdentifier(
      event.clientIp,
      event.clientHostname,
      options.ipPrivacyMode,
      options.ipHmacSecret,
    ),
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
