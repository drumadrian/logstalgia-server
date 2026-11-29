import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { KinesisRecordEnvelope } from '../../src/schema/canonical-event.js';
import {
  DEFAULT_CLOUDFRONT_TSV_FIELDS,
  detectLineFormat,
  parseKinesisRecord,
  parseNcsaTimestampMs,
} from '../../src/schema/parsers.js';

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
  it('auto-detects and parses JSON log records while preserving nullability and stripping secrets', () => {
    const payload = JSON.stringify({
      requestId: 'req-abc-123',
      timestamp: 1_764_453_001.5,
      clientIp: '198.51.100.42',
      httpHost: 'logstalgia.adriandrummond.com',
      method: 'get',
      path: '/api/v1/search?q=topsecret&token=supersecret&page=2',
      httpVersion: 'HTTP/2',
      status: 200,
      bytes: 4096,
      durationMs: 18.4,
      referer: 'https://example.org/docs/start?session=secret123#top',
      userAgent: 'Mozilla/5.0 TestBrowser',
      authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
      cookie: 'sessionid=secretcookie',
      edgePop: 'IAD89-P1',
    });

    const result = parseKinesisRecord(makeEnvelope(Buffer.from(payload, 'utf8')), {
      format: 'auto',
      sanitizer: { stripQuery: false },
    });

    assert.equal(result.formatDetected, 'json');
    assert.equal(result.errors.length, 0);
    assert.equal(result.events.length, 1);

    const ev = result.events[0];
    assert.ok(ev !== undefined);
    assert.equal(ev.eventTimestampMs, 1_764_453_001_500);
    assert.equal(ev.clientIp, '198.51.100.42');
    assert.equal(ev.clientHostname, null);
    assert.equal(ev.httpHost, 'logstalgia.adriandrummond.com');
    assert.equal(ev.httpMethod, 'GET');
    assert.equal(ev.urlPath, '/api/v1/search');
    assert.equal(ev.queryParamsSanitized, 'q&token&page');
    assert.equal(ev.statusCode, 200);
    assert.equal(ev.responseBytes, 4096);
    assert.equal(ev.durationMs, 18.4);
    assert.equal(ev.referrer, 'https://example.org/docs/start');
    assert.equal(ev.userAgent, 'Mozilla/5.0 TestBrowser');
    assert.equal(ev.extraMetadata['edgePop'], 'IAD89-P1');
    assert.equal(ev.extraMetadata['authorization'], undefined);
    assert.equal(ev.extraMetadata['cookie'], undefined);
    assert.ok(ev.eventId.startsWith('req:'));
  });

  it('parses multi-line CloudFront Real-Time Log TSV payloads and skips comment headers', () => {
    const row1 = [
      '1764453002.125', // timestamp
      '203.0.113.77', // c-ip
      '0.012', // time-to-first-byte
      '200', // sc-status
      '15360', // sc-bytes
      'GET', // cs-method
      'https', // cs-protocol
      'd111111abcdef8.cloudfront.net', // cs-host
      '/assets/app.js', // cs-uri-stem
      '420', // cs-bytes
      'IAD89-C2', // x-edge-location
      'cf-req-0001', // x-edge-request-id
      'logstalgia.adriandrummond.com', // x-host-header
      '0.045', // time-taken (seconds -> 45 ms)
      'HTTP/2.0', // cs-protocol-version
      'IPv4', // c-ip-version
      'Mozilla%2F5.0%20Safari', // cs-user-agent
      'https%3A%2F%2Fexample.com%2Flanding%3Fkey%3Dsecret', // cs-referer
      'api_key=leakme&v=3', // cs-uri-query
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
      sanitizer: { stripQuery: true },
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
    assert.equal(first.queryParamsSanitized, null);
    assert.equal(first.statusCode, 200);
    assert.equal(first.responseBytes, 15360);
    assert.equal(first.durationMs, 45);
    assert.equal(first.referrer, 'https://example.com/landing');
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

  it('parses NCSA Combined Log Format with and without virtual host', () => {
    const line1 =
      '198.51.100.10 - frank [10/Oct/2026:13:55:36 -0700] "GET /index.html?token=abc HTTP/1.1" 200 2326 "https://ref.example.com/home?s=1" "curl/8.7.1"';
    const line2 =
      'api.example.com 203.0.113.99 - - [10/Oct/2026:13:55:37 -0700] "POST /v1/events HTTP/1.1" 502 - "-" "Go-http-client/2.0" worker-4';

    const result = parseKinesisRecord(makeEnvelope(`${line1}\n${line2}`), {
      format: 'auto',
      sanitizer: { stripQuery: true },
    });

    assert.equal(result.formatDetected, 'clf-combined');
    assert.equal(result.errors.length, 0);
    assert.equal(result.events.length, 2);

    const ev1 = result.events[0];
    const ev2 = result.events[1];
    assert.ok(ev1 !== undefined && ev2 !== undefined);

    assert.equal(ev1.eventTimestampMs, Date.UTC(2026, 9, 10, 20, 55, 36));
    assert.equal(ev1.clientIp, '198.51.100.10');
    assert.equal(ev1.httpHost, null);
    assert.equal(ev1.urlPath, '/index.html');
    assert.equal(ev1.queryParamsSanitized, null);
    assert.equal(ev1.statusCode, 200);
    assert.equal(ev1.responseBytes, 2326);
    assert.equal(ev1.referrer, 'https://ref.example.com/home');
    assert.equal(ev1.userAgent, 'curl/8.7.1');

    assert.equal(ev2.httpHost, 'api.example.com');
    assert.equal(ev2.httpMethod, 'POST');
    assert.equal(ev2.statusCode, 502);
    assert.equal(ev2.responseBytes, null);
    assert.equal(ev2.referrer, null);
    assert.equal(ev2.extraMetadata['pid'], 'worker-4');
  });

  it('produces deterministic eventIds for identical Kinesis coordinates and reports malformed lines without throwing', () => {
    const validLine = JSON.stringify({ path: '/ok', status: 200, timestamp: 1764453000 });
    const badLine = '{not valid json';
    const unknownLine = 'completely unstructured garbage';

    const env = makeEnvelope(`${validLine}\n${badLine}\n${unknownLine}`);
    const r1 = parseKinesisRecord(env, { format: 'auto', sanitizer: { stripQuery: true } });
    const r2 = parseKinesisRecord(env, { format: 'auto', sanitizer: { stripQuery: true } });

    assert.equal(r1.events.length, 1);
    assert.equal(r1.errors.length, 2);
    assert.equal(r1.events[0]?.eventId, r2.events[0]?.eventId);
    assert.equal(detectLineFormat(unknownLine), null);
  });
});
