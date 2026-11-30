import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { KinesisRecordEnvelope } from '../../src/schema/canonical-event.js';
import {
  AFTERBURNER_CLOUDFRONT_TSV_FIELDS,
  DEFAULT_CLOUDFRONT_TSV_FIELDS,
  detectLineFormat,
  parseKinesisRecord,
  parseNcsaTimestampMs,
} from '../../src/schema/parsers.js';
import { formatLogstalgiaLine } from '../../src/schema/sanitizer.js';

function makeEnvelope(
  rawData: string | Uint8Array,
  overrides: Partial<KinesisRecordEnvelope> = {},
): KinesisRecordEnvelope {
  return {
    shardId: 'shardId-000000000000',
    sequenceNumber: '49590338271490256608559692538361571095921575989136588898',
    partitionKey: 'pk-1',
    approximateArrivalTimestampMs: 1_764_453_000_000,
    ingestTimestampMs: 1_764_453_000_250,
    rawData,
    ...overrides,
  };
}

describe('parseNcsaTimestampMs', () => {
  it('parses NCSA timestamps with negative and positive UTC offsets accurately', () => {
    const ms = parseNcsaTimestampMs('10/Oct/2026:13:55:36 -0700');
    assert.equal(ms, Date.UTC(2026, 9, 10, 20, 55, 36));

    const utcMs = parseNcsaTimestampMs('29/Nov/2026:22:15:00 +0000');
    assert.equal(utcMs, Date.UTC(2026, 10, 29, 22, 15, 0));
  });

  it('returns null for malformed NCSA timestamps', () => {
    assert.equal(parseNcsaTimestampMs('not-a-timestamp'), null);
    assert.equal(parseNcsaTimestampMs('32/Foo/2026:99:99:99 +0000'), null);
  });
});

describe('parseKinesisRecord', () => {
  it('preserves full unmasked hostname, query values, referrer, UA, and metadata by default (PRIVACY_MASKING=none)', () => {
    const payload = JSON.stringify({
      requestId: 'req-abc-123',
      timestamp: 1_764_453_001.5,
      clientIp: '198.51.100.42',
      clientHostname: 'student-laptop-01.erau.edu',
      httpHost: 'logstalgia.adriandrummond.com',
      method: 'get',
      path: '/api/v1/search?course=MA553&page=2',
      httpVersion: 'HTTP/2',
      status: 200,
      bytes: 4096,
      durationMs: 18.4,
      referer: 'https://example.org/docs/start?view=live',
      userAgent: 'Mozilla/5.0 TestBrowser',
      edgePop: 'IAD89-P1',
      customHeader: 'classroom-demo',
    });

    const result = parseKinesisRecord(makeEnvelope(Buffer.from(payload, 'utf8')), {
      format: 'auto',
    });

    assert.equal(result.formatDetected, 'json');
    assert.equal(result.errors.length, 0);
    assert.equal(result.events.length, 1);

    const ev = result.events[0];
    assert.ok(ev !== undefined);
    assert.equal(ev.eventTimestampMs, 1_764_453_001_500);
    assert.equal(ev.clientIp, '198.51.100.42');
    assert.equal(ev.clientHostname, 'student-laptop-01.erau.edu');
    assert.equal(ev.httpHost, 'logstalgia.adriandrummond.com');
    assert.equal(ev.destinationHostname, 'logstalgia.adriandrummond.com');
    assert.equal(ev.httpMethod, 'GET');
    assert.equal(ev.urlPath, '/api/v1/search');
    assert.equal(ev.queryParamsSanitized, 'course=MA553&page=2');
    assert.equal(ev.statusCode, 200);
    assert.equal(ev.responseBytes, 4096);
    assert.equal(ev.durationMs, 18.4);
    assert.equal(ev.referrer, 'https://example.org/docs/start?view=live');
    assert.equal(ev.userAgent, 'Mozilla/5.0 TestBrowser');
    assert.equal(ev.extraMetadata['edgePop'], 'IAD89-P1');
    assert.equal(ev.extraMetadata['customHeader'], 'classroom-demo');
    assert.ok(ev.eventId.startsWith('req:'));
  });

  it('redacts secrets and query values when opt-in PRIVACY_MASKING=strict is specified', () => {
    const payload = JSON.stringify({
      requestId: 'req-strict-1',
      timestamp: 1_764_453_001.5,
      clientIp: '198.51.100.42',
      path: '/api/v1/search?q=topsecret&token=supersecret&page=2',
      referer: 'https://example.org/docs/start?session=secret123#top',
      authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
      cookie: 'sessionid=secretcookie',
      edgePop: 'IAD89-P1',
    });

    const result = parseKinesisRecord(makeEnvelope(Buffer.from(payload, 'utf8')), {
      format: 'auto',
      sanitizer: { privacyMasking: 'strict', stripQuery: false },
    });

    const ev = result.events[0];
    assert.ok(ev !== undefined);
    assert.equal(ev.queryParamsSanitized, 'q&token&page');
    assert.equal(ev.referrer, 'https://example.org/docs/start');
    assert.equal(ev.extraMetadata['edgePop'], 'IAD89-P1');
    assert.equal(ev.extraMetadata['authorization'], undefined);
    assert.equal(ev.extraMetadata['cookie'], undefined);
  });

  it('parses multi-line CloudFront Real-Time Log TSV payloads and skips comment headers', () => {
    const row1 = [
      '1764453002.125',
      '203.0.113.77',
      '0.012',
      '200',
      '15360',
      'GET',
      'https',
      'd111111abcdef8.cloudfront.net',
      '/assets/app.js',
      '420',
      'IAD89-C2',
      'cf-req-0001',
      'logstalgia.adriandrummond.com',
      '0.045',
      'HTTP/2.0',
      'IPv4',
      'Mozilla%2F5.0%20Safari',
      'https%3A%2F%2Fexample.com%2Flanding%3Fcourse%3DMA553',
      'v=3&env=demo',
    ].join('\t');

    const row2 = [
      '1764453003.500',
      '2001:db8:abcd:0012::42',
      '-',
      '404',
      '512',
      'HEAD',
      'https',
      'd111111abcdef8.cloudfront.net',
      '/missing/page',
      '210',
      'JFK50-P1',
      '-',
      '-',
      '0.008',
      'HTTP/3.0',
      'IPv6',
      '-',
      '-',
      '-',
    ].join('\t');

    const payload = `#Fields: ${DEFAULT_CLOUDFRONT_TSV_FIELDS.join('\t')}\n${row1}\n\n${row2}\n`;
    const result = parseKinesisRecord(makeEnvelope(payload), {
      format: 'auto',
    });

    assert.equal(result.formatDetected, 'cloudfront-tsv');
    assert.equal(result.errors.length, 0);
    assert.equal(result.events.length, 2);

    const first = result.events[0];
    const second = result.events[1];
    assert.ok(first !== undefined && second !== undefined);

    assert.equal(first.eventTimestampMs, 1_764_453_002_125);
    assert.equal(first.clientIp, '203.0.113.77');
    assert.equal(first.httpHost, 'logstalgia.adriandrummond.com');
    assert.equal(first.destinationHostname, 'd111111abcdef8.cloudfront.net');
    assert.equal(first.urlPath, '/assets/app.js');
    assert.equal(first.queryParamsSanitized, 'v=3&env=demo');
    assert.equal(first.statusCode, 200);
    assert.equal(first.responseBytes, 15360);
    assert.equal(first.durationMs, 45);
    assert.equal(first.referrer, 'https://example.com/landing?course=MA553');
    assert.equal(first.userAgent, 'Mozilla/5.0 Safari');
    assert.equal(first.extraMetadata['x-edge-location'], 'IAD89-C2');

    assert.equal(second.clientIp, '2001:db8:abcd:0012::42');
    assert.equal(second.statusCode, 404);
    assert.equal(second.httpMethod, 'HEAD');
    assert.equal(second.referrer, null);
    assert.equal(second.userAgent, null);
    assert.equal(second.durationMs, 8);
    assert.ok(second.eventId.startsWith('kin:'));
    assert.notEqual(first.eventId, second.eventId);
  });

  it('parses live 22-column afterburner-rt-logs-100pct CloudFront TSV records (auto-detected and explicit)', () => {
    // Exact 22-column wire order verified from `afterburner-rt-logs-100pct`
    const liveRow = [
      '1796080800.425', // timestamp
      '0.018', // time-to-first-byte
      '200', // sc-status
      '14280', // sc-bytes
      'GET', // cs-method
      'https', // cs-protocol
      '/api/v1/flights', // cs-uri-stem
      '512', // cs-bytes
      'MIA3-P1', // x-edge-location
      'AbCdEfGh1234567890==', // x-edge-request-id
      'afterburner.adriandrummond.com', // x-host-header
      '0.032', // time-taken
      'HTTP/2.0', // cs-protocol-version
      'Hit', // x-edge-response-result-type
      'TLSv1.3', // ssl-protocol
      'Hit', // x-edge-result-type
      'text/html', // sc-content-type
      'Hit', // x-edge-detailed-result-type
      'US', // c-country
      '0.005', // origin-fbl
      '0.012', // origin-lbl
      '14956', // asn
    ].join('\t');

    const autoRes = parseKinesisRecord(makeEnvelope(Buffer.from(`${liveRow}\n`, 'utf8')), {
      format: 'auto',
    });
    const explicitRes = parseKinesisRecord(makeEnvelope(Buffer.from(`${liveRow}\n`, 'utf8')), {
      format: 'cloudfront-tsv',
      cloudFrontFields: AFTERBURNER_CLOUDFRONT_TSV_FIELDS,
    });

    for (const res of [autoRes, explicitRes]) {
      assert.equal(res.formatDetected, 'cloudfront-tsv');
      assert.equal(res.errors.length, 0);
      assert.equal(res.events.length, 1);

      const ev = res.events[0];
      assert.ok(ev !== undefined);
      assert.equal(ev.eventTimestampMs, 1_796_080_800_425);
      assert.equal(ev.statusCode, 200);
      assert.equal(ev.responseBytes, 14280);
      assert.equal(ev.httpMethod, 'GET');
      assert.equal(ev.urlPath, '/api/v1/flights');
      assert.equal(ev.httpHost, 'afterburner.adriandrummond.com');
      assert.equal(ev.destinationHostname, 'afterburner.adriandrummond.com');
      assert.equal(ev.durationMs, 32);
      assert.equal(ev.clientIp, null);
      assert.equal(ev.clientHostname, 'US.AS14956.MIA3-P1');
      assert.equal(ev.extraMetadata['x-edge-location'], 'MIA3-P1');
      assert.equal(ev.extraMetadata['x-edge-result-type'], 'Hit');
      assert.equal(ev.extraMetadata['ssl-protocol'], 'TLSv1.3');
      assert.equal(ev.extraMetadata['c-country'], 'US');
      assert.equal(ev.extraMetadata['asn'], '14956');

      const logstalgiaLine = formatLogstalgiaLine(ev, { privacyMasking: 'none' });
      const cols = logstalgiaLine.split('|');
      assert.equal(cols[1], 'US.AS14956.MIA3-P1');
      assert.equal(cols[2], '/api/v1/flights');
      assert.equal(cols[3], '200');
      assert.equal(cols[4], '14280');
      assert.equal(cols[9], 'afterburner.adriandrummond.com');
    }
  });

  it('parses NCSA Combined Log Format with client hostnames, IPs, and virtual hosts', () => {
    const line1 =
      'student-laptop-01.erau.edu - frank [10/Oct/2026:13:55:36 -0700] "GET /index.html?course=MA553 HTTP/1.1" 200 2326 "https://ref.example.com/home?s=1" "curl/8.7.1"';
    const line2 =
      'api.example.com 203.0.113.99 - - [10/Oct/2026:13:55:37 -0700] "POST /v1/events HTTP/1.1" 502 - "-" "Go-http-client/2.0" worker-4';

    const result = parseKinesisRecord(makeEnvelope(`${line1}\n${line2}`), {
      format: 'auto',
    });

    assert.equal(result.formatDetected, 'clf-combined');
    assert.equal(result.errors.length, 0);
    assert.equal(result.events.length, 2);

    const ev1 = result.events[0];
    const ev2 = result.events[1];
    assert.ok(ev1 !== undefined && ev2 !== undefined);

    assert.equal(ev1.eventTimestampMs, Date.UTC(2026, 9, 10, 20, 55, 36));
    assert.equal(ev1.clientHostname, 'student-laptop-01.erau.edu');
    assert.equal(ev1.clientIp, null);
    assert.equal(ev1.urlPath, '/index.html');
    assert.equal(ev1.queryParamsSanitized, 'course=MA553');
    assert.equal(ev1.referrer, 'https://ref.example.com/home?s=1');

    assert.equal(ev2.clientIp, '203.0.113.99');
    assert.equal(ev2.clientHostname, null);
    assert.equal(ev2.httpHost, 'api.example.com');
    assert.equal(ev2.httpMethod, 'POST');
    assert.equal(ev2.statusCode, 502);
    assert.equal(ev2.responseBytes, null);
    assert.equal(ev2.extraMetadata['pid'], 'worker-4');
  });

  it('produces deterministic eventIds for identical Kinesis coordinates and reports malformed lines without throwing', () => {
    const validLine = JSON.stringify({ path: '/ok', status: 200, timestamp: 1764453000 });
    const badLine = '{not valid json';
    const unknownLine = 'completely unstructured garbage';

    const env = makeEnvelope(`${validLine}\n${badLine}\n${unknownLine}`);
    const r1 = parseKinesisRecord(env, { format: 'auto' });
    const r2 = parseKinesisRecord(env, { format: 'auto' });

    assert.equal(r1.events.length, 1);
    assert.equal(r1.errors.length, 2);
    assert.equal(r1.events[0]?.eventId, r2.events[0]?.eventId);
    assert.equal(detectLineFormat(unknownLine), null);
  });
});
