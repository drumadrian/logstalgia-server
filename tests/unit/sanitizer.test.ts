import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { CanonicalHttpEvent } from '../../src/schema/canonical-event.js';
import {
  formatLogstalgiaLine,
  sanitizeClientIdentifier,
  sanitizeExtraMetadata,
  sanitizeReferrer,
  sanitizeUrlPathAndQuery,
  sanitizeUserAgent,
  toPublicSafeEvent,
  UPSTREAM_LOGSTALGIA_CUSTOM_REGEX,
} from '../../src/schema/sanitizer.js';

function makeCanonicalEvent(overrides: Partial<CanonicalHttpEvent> = {}): CanonicalHttpEvent {
  return {
    eventId: 'kin:0123456789abcdef01234567',
    eventTimestampMs: 1_764_453_005_900,
    kinesisArrivalTimestampMs: 1_764_453_006_000,
    ingestTimestampMs: 1_764_453_006_050,
    clientIp: '198.51.100.42',
    clientHostname: null,
    destinationHostname: 'logstalgia.adriandrummond.com',
    httpHost: 'logstalgia.adriandrummond.com',
    httpMethod: 'GET',
    urlPath: '/api/v1/stream',
    queryParamsSanitized: null,
    httpVersion: 'HTTP/2',
    statusCode: 200,
    responseBytes: 8192,
    durationMs: 14.2,
    referrer: 'https://adriandrummond.com/projects',
    userAgent: 'Mozilla/5.0 (Macintosh)',
    extraMetadata: { edge: 'IAD89' },
    kinesisShardId: 'shardId-000000000000',
    kinesisSequenceNumber: '10001',
    kinesisPartitionKey: 'pk-1',
    rawRecord: '{"secret":"must-never-leak","token":"abc"}',
    ...overrides,
  };
}

describe('sanitizeUrlPathAndQuery', () => {
  it('strips query strings completely when stripQuery=true', () => {
    const out = sanitizeUrlPathAndQuery(
      '/login?email=user@example.com&password=secret#section',
      'token=xyz',
      true,
    );
    assert.equal(out.urlPath, '/login');
    assert.equal(out.queryParamsSanitized, null);
  });

  it('retains only sanitized parameter keys (zero values) when stripQuery=false', () => {
    const out = sanitizeUrlPathAndQuery(
      '/search?q=private+data&api_key=sk-live-12345&q=duplicate',
      'page=3',
      false,
    );
    assert.equal(out.urlPath, '/search');
    assert.equal(out.queryParamsSanitized, 'q&api_key&page');
    assert.ok(!out.queryParamsSanitized.includes('private'));
    assert.ok(!out.queryParamsSanitized.includes('sk-live'));
    assert.ok(!out.queryParamsSanitized.includes('3'));
  });

  it('strips credentials and origin when a full proxy URL is supplied as path', () => {
    const out = sanitizeUrlPathAndQuery(
      'https://admin:supersecret@internal.example.com/admin/panel?key=abc',
      null,
      true,
    );
    assert.equal(out.urlPath, '/admin/panel');
    assert.equal(out.queryParamsSanitized, null);
  });
});

describe('sanitizeClientIdentifier', () => {
  it('masks IPv4 to /24, IPv6 to /48, and IPv4-mapped IPv6 cleanly in subnet mode', () => {
    assert.equal(sanitizeClientIdentifier('198.51.100.42', null, 'subnet', null), '198.51.100.0/24');
    assert.equal(
      sanitizeClientIdentifier('2001:0db8:abcd:0012::99', null, 'subnet', null),
      '2001:db8:abcd::/48',
    );
    assert.equal(
      sanitizeClientIdentifier('::ffff:203.0.113.88', null, 'subnet', null),
      '203.0.113.0/24',
    );
    assert.equal(
      sanitizeClientIdentifier(null, 'host42.campus.erau.edu', 'subnet', null),
      'campus.erau.edu',
    );
  });

  it('produces deterministic, unlinkable HMAC pseudonyms in hmac-pseudonym mode', () => {
    const secretA = '0123456789abcdef0123456789abcdef';
    const secretB = 'fedcba9876543210fedcba9876543210';

    const p1 = sanitizeClientIdentifier('198.51.100.42', null, 'hmac-pseudonym', secretA);
    const p2 = sanitizeClientIdentifier('198.51.100.42', null, 'hmac-pseudonym', secretA);
    const p3 = sanitizeClientIdentifier('198.51.100.43', null, 'hmac-pseudonym', secretA);
    const p4 = sanitizeClientIdentifier('198.51.100.42', null, 'hmac-pseudonym', secretB);

    assert.match(p1, /^anon-[0-9a-f]{12}$/);
    assert.equal(p1, p2);
    assert.notEqual(p1, p3);
    assert.notEqual(p1, p4);
  });

  it('preserves full IP in full mode and returns unknown when absent', () => {
    assert.equal(sanitizeClientIdentifier('198.51.100.42', null, 'full', null), '198.51.100.42');
    assert.equal(sanitizeClientIdentifier(null, null, 'subnet', null), 'unknown');
  });
});

describe('metadata, referrer, and user-agent redaction', () => {
  it('drops Authorization, Cookie, token, secret, and JWT values from metadata', () => {
    const clean = sanitizeExtraMetadata({
      Authorization: 'Bearer abcdef1234567890',
      'Set-Cookie': 'sid=123',
      x_api_key: 'secret',
      tokenHint: 'anything',
      jwtPayload: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.signature12345',
      nestedHeaders: { cookie: 'secret' },
      edgeLocation: 'IAD89-P1',
      cacheHit: true,
      retries: 0,
    });

    assert.deepEqual(clean, {
      edgeLocation: 'IAD89-P1',
      cacheHit: true,
      retries: 0,
    });
  });

  it('redacts embedded bearer tokens in userAgent and strips query/credentials from referrer', () => {
    assert.equal(
      sanitizeReferrer('https://user:pass@example.com/path?token=123#frag'),
      'https://example.com/path',
    );
    assert.equal(
      sanitizeUserAgent('CustomClient/1.0 Bearer supersecrettokenvalue123 | injected\nline'),
      'CustomClient/1.0 [REDACTED] _ injectedline',
    );
  });
});

describe('formatLogstalgiaLine & toPublicSafeEvent', () => {
  it('emits an 11-column line matching upstream acaudwell/Logstalgia CustomAccessLog regex and validate() invariants', () => {
    const event = makeCanonicalEvent({
      urlPath: '/weird|path\r\nwith\tpipes/🚀',
      referrer: 'https://example.com/a|b',
      userAgent: 'Agent|1.0',
      httpHost: 'host|evil.example.com',
      statusCode: 503,
      responseBytes: 1024,
    });

    const line = formatLogstalgiaLine(event, {
      ipPrivacyMode: 'subnet',
      ipHmacSecret: null,
      pidToken: 'shard|0',
    });

    assert.equal(line.includes('\n'), false);
    assert.equal(line.includes('\r'), false);

    const match = UPSTREAM_LOGSTALGIA_CUSTOM_REGEX.exec(line);
    assert.ok(match !== null, `Line failed upstream CustomAccessLog regex: ${line}`);

    const cols = line.split('|');
    assert.equal(cols.length, 11);
    assert.equal(cols[0], '1764453005'); // Unix epoch seconds (>= 1)
    assert.equal(cols[1], '198.51.100.0/24'); // non-empty sanitized hostname
    assert.equal(cols[2], '/weird_pathwithpipes/??'); // non-empty sanitized ASCII path
    assert.equal(cols[3], '503');
    assert.equal(cols[4], '1024');
    assert.equal(cols[5], '0'); // 5xx => failure (0)
    assert.equal(cols[6], 'FF2233'); // 5xx hex colour
    assert.equal(cols[7], 'https://example.com/a_b');
    assert.equal(cols[8], 'Agent_1.0');
    assert.equal(cols[9], 'host_evil.example.com');
    assert.equal(cols[10], 'shard_0');
  });

  it('supports clamping late events via renderTimestampMs and safe non-empty fallbacks', () => {
    const sparseEvent = makeCanonicalEvent({
      eventTimestampMs: 0,
      clientIp: null,
      clientHostname: null,
      urlPath: null,
      statusCode: null,
      responseBytes: null,
      referrer: null,
      userAgent: null,
      httpHost: null,
      destinationHostname: null,
    });

    const line = formatLogstalgiaLine(sparseEvent, {
      ipPrivacyMode: 'subnet',
      ipHmacSecret: null,
      renderTimestampMs: 1_764_454_000_000,
    });

    const match = UPSTREAM_LOGSTALGIA_CUSTOM_REGEX.exec(line);
    assert.ok(match !== null);
    const cols = line.split('|');
    assert.equal(cols[0], '1764454000');
    assert.equal(cols[1], 'unknown');
    assert.equal(cols[2], '/');
    assert.equal(cols[3], '000');
    assert.equal(cols[4], '0');
    assert.equal(cols[5], '1');
  });

  it('produces a PublicSafeEvent that omits rawRecord and masks clientIp', () => {
    const event = makeCanonicalEvent();
    const pub = toPublicSafeEvent(event, {
      ipPrivacyMode: 'subnet',
      ipHmacSecret: null,
    });

    assert.equal(pub.clientDisplay, '198.51.100.0/24');
    assert.equal('rawRecord' in pub, false);
    assert.equal('clientIp' in pub, false);
    assert.equal(pub.urlPath, '/api/v1/stream');
  });
});
