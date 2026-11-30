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
    clientHostname: 'student-laptop-01.erau.edu',
    destinationHostname: 'api.logstalgia.adriandrummond.com',
    httpHost: 'api.logstalgia.adriandrummond.com',
    httpMethod: 'GET',
    urlPath: '/api/v1/stream',
    queryParamsSanitized: 'course=MA553&page=2',
    httpVersion: 'HTTP/2',
    statusCode: 200,
    responseBytes: 8192,
    durationMs: 14.2,
    referrer: 'https://adriandrummond.com/projects?ref=ma553',
    userAgent: 'Mozilla/5.0 (Macintosh)',
    extraMetadata: { edge: 'IAD89' },
    kinesisShardId: 'shardId-000000000000',
    kinesisSequenceNumber: '10001',
    kinesisPartitionKey: 'pk-1',
    rawRecord: '{"raw":"debug-only"}',
    ...overrides,
  };
}

describe('sanitizeUrlPathAndQuery', () => {
  it('preserves full path and query values by default (privacyMasking=none, stripQuery=false)', () => {
    const out = sanitizeUrlPathAndQuery(
      '/api/v1/search?course=MA553&section=01#top',
      'page=2',
      false,
      'none',
    );
    assert.equal(out.urlPath, '/api/v1/search');
    assert.equal(out.queryParamsSanitized, 'course=MA553&section=01&page=2');
  });

  it('strips query strings completely when stripQuery=true', () => {
    const out = sanitizeUrlPathAndQuery(
      '/login?email=user@example.com&password=secret#section',
      'token=xyz',
      true,
      'strict',
    );
    assert.equal(out.urlPath, '/login');
    assert.equal(out.queryParamsSanitized, null);
  });

  it('retains only sanitized parameter keys (zero values) in opt-in strict mode with stripQuery=false', () => {
    const out = sanitizeUrlPathAndQuery(
      '/search?q=private+data&api_key=sk-live-12345&q=duplicate',
      'page=3',
      false,
      'strict',
    );
    assert.equal(out.urlPath, '/search');
    assert.equal(out.queryParamsSanitized, 'q&api_key&page');
    assert.ok(!out.queryParamsSanitized.includes('private'));
    assert.ok(!out.queryParamsSanitized.includes('sk-live'));
    assert.ok(!out.queryParamsSanitized.includes('3'));
  });
});

describe('sanitizeClientIdentifier', () => {
  it('prefers full unmasked clientHostname first and falls back to full unmasked IPv4/IPv6 in default full mode', () => {
    assert.equal(
      sanitizeClientIdentifier('198.51.100.42', 'student-laptop-01.erau.edu', 'full', null),
      'student-laptop-01.erau.edu',
    );
    assert.equal(sanitizeClientIdentifier('198.51.100.42', null, 'full', null), '198.51.100.42');
    assert.equal(
      sanitizeClientIdentifier('2001:db8:abcd::42', null, 'full', null),
      '2001:db8:abcd::42',
    );
    assert.equal(sanitizeClientIdentifier(null, null, 'full', null), 'unknown');
  });

  it('supports opt-in subnet masking for IPv4 /24, IPv6 /48, IPv4-mapped IPv6, and multi-label hostnames', () => {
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

  it('supports opt-in deterministic keyed HMAC pseudonyms', () => {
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
});

describe('metadata, referrer, and user-agent handling', () => {
  it('passes through full referrer, UA, and primitive metadata by default (privacyMasking=none) with wire safety', () => {
    const clean = sanitizeExtraMetadata(
      {
        edgeLocation: 'IAD89-P1',
        x_course: 'MA553',
        cacheHit: true,
        retries: 0,
      },
      'none',
    );
    assert.deepEqual(clean, {
      edgeLocation: 'IAD89-P1',
      x_course: 'MA553',
      cacheHit: true,
      retries: 0,
    });
    assert.equal(
      sanitizeReferrer('https://example.com/path?course=MA553', 'none'),
      'https://example.com/path?course=MA553',
    );
    assert.equal(
      sanitizeUserAgent('CustomClient/1.0 | pipe\ninjection', 'none'),
      'CustomClient/1.0 _ pipeinjection',
    );
  });

  it('drops Authorization, Cookie, token, secret, and JWT values in opt-in strict mode', () => {
    const clean = sanitizeExtraMetadata(
      {
        Authorization: 'Bearer abcdef1234567890',
        'Set-Cookie': 'sid=123',
        x_api_key: 'secret',
        tokenHint: 'anything',
        jwtPayload: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.signature12345',
        nestedHeaders: { cookie: 'secret' },
        edgeLocation: 'IAD89-P1',
      },
      'strict',
    );

    assert.deepEqual(clean, { edgeLocation: 'IAD89-P1' });
    assert.equal(
      sanitizeReferrer('https://user:pass@example.com/path?token=123#frag', 'strict'),
      'https://example.com/path',
    );
    assert.equal(
      sanitizeUserAgent('CustomClient/1.0 Bearer supersecrettokenvalue123 | injected\nline', 'strict'),
      'CustomClient/1.0 [REDACTED] _ injectedline',
    );
  });
});

describe('formatLogstalgiaLine & toPublicSafeEvent', () => {
  it('emits unmasked clientHostname, full path+query, destination vhost, and wire-safe delimiters by default', () => {
    const event = makeCanonicalEvent({
      clientHostname: 'student-laptop-01.erau.edu',
      urlPath: '/weird|path\r\nwith\tpipes/🚀',
      queryParamsSanitized: 'course=MA553|demo=1',
      referrer: 'https://example.com/a|b?q=1',
      userAgent: 'Agent|1.0',
      httpHost: 'api.logstalgia.adriandrummond.com',
      statusCode: 503,
      responseBytes: 1024,
    });

    const line = formatLogstalgiaLine(event, { pidToken: 'shard|0' });

    assert.equal(line.includes('\n'), false);
    assert.equal(line.includes('\r'), false);
    assert.match(line, UPSTREAM_LOGSTALGIA_CUSTOM_REGEX);

    const cols = line.split('|');
    assert.equal(cols.length, 11);
    assert.equal(cols[0], '1764453005');
    assert.equal(cols[1], 'student-laptop-01.erau.edu');
    assert.equal(cols[2], '/weird_pathwithpipes/???course=MA553_demo=1');
    assert.equal(cols[3], '503');
    assert.equal(cols[4], '1024');
    assert.equal(cols[5], '0');
    assert.equal(cols[6], 'FF2233');
    assert.equal(cols[7], 'https://example.com/a_b?q=1');
    assert.equal(cols[8], 'Agent_1.0');
    assert.equal(cols[9], 'api.logstalgia.adriandrummond.com');
    assert.equal(cols[10], 'shard_0');
  });

  it('falls back to full unmasked clientIp when clientHostname is absent', () => {
    const event = makeCanonicalEvent({
      clientHostname: null,
      clientIp: '203.0.113.88',
      queryParamsSanitized: null,
    });

    const line = formatLogstalgiaLine(event);
    assert.match(line, UPSTREAM_LOGSTALGIA_CUSTOM_REGEX);
    const cols = line.split('|');
    assert.equal(cols[1], '203.0.113.88');
    assert.equal(cols[2], '/api/v1/stream');
    assert.equal(cols[9], 'api.logstalgia.adriandrummond.com');
  });

  it('supports clamping late events via renderTimestampMs and safe non-empty fallbacks', () => {
    const sparseEvent = makeCanonicalEvent({
      eventTimestampMs: 0,
      clientIp: null,
      clientHostname: null,
      urlPath: null,
      queryParamsSanitized: null,
      statusCode: null,
      responseBytes: null,
      referrer: null,
      userAgent: null,
      httpHost: null,
      destinationHostname: null,
    });

    const line = formatLogstalgiaLine(sparseEvent, {
      renderTimestampMs: 1_764_454_000_000,
    });

    assert.match(line, UPSTREAM_LOGSTALGIA_CUSTOM_REGEX);
    const cols = line.split('|');
    assert.equal(cols[0], '1764454000');
    assert.equal(cols[1], 'unknown');
    assert.equal(cols[2], '/');
    assert.equal(cols[3], '000');
    assert.equal(cols[4], '0');
    assert.equal(cols[5], '1');
  });

  it('exposes full unmasked host/IP in PublicSafeEvent by default and masks when strict/subnet is requested', () => {
    const event = makeCanonicalEvent();

    const teachingPub = toPublicSafeEvent(event);
    assert.equal(teachingPub.clientDisplay, 'student-laptop-01.erau.edu');
    assert.equal(teachingPub.clientHostname, 'student-laptop-01.erau.edu');
    assert.equal(teachingPub.clientIp, '198.51.100.42');
    assert.equal(teachingPub.httpHost, 'api.logstalgia.adriandrummond.com');
    assert.equal(teachingPub.queryParamsSanitized, 'course=MA553&page=2');
    assert.equal('rawRecord' in teachingPub, false);

    const strictPub = toPublicSafeEvent(event, {
      privacyMasking: 'strict',
      ipPrivacyMode: 'subnet',
      ipHmacSecret: null,
    });
    assert.equal(strictPub.clientDisplay, 'erau.edu');
    assert.equal(strictPub.clientIp, null);
    assert.equal(strictPub.clientHostname, null);
  });
});
