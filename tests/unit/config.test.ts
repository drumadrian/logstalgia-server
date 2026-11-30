import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ConfigError, loadConfig } from '../../src/config/env.js';

describe('loadConfig', () => {
  it('loads zero-masking university teaching defaults when environment is empty', () => {
    const cfg = loadConfig({});
    assert.equal(cfg.hostname, 'logstalgia.adriandrummond.com');
    assert.equal(cfg.httpHost, '127.0.0.1');
    assert.equal(cfg.httpPort, 3080);
    assert.equal(cfg.streamName, 'logstalgia');
    assert.equal(cfg.awsRegion, 'us-east-1');
    assert.equal(cfg.useMockKinesis, true);
    assert.equal(cfg.ingestRecordFormat, 'auto');
    assert.equal(cfg.initialPosition, 'LATEST');
    assert.equal(cfg.pollIntervalMs, 1000);
    assert.equal(cfg.windowDurationMs, 60000);
    assert.equal(cfg.reorderWatermarkMs, 500);
    assert.equal(cfg.privacyMasking, 'none');
    assert.equal(cfg.sanitizeStripQuery, false);
    assert.equal(cfg.ipPrivacyMode, 'full');
    assert.equal(cfg.ipHmacSecret, null);
    assert.equal(cfg.logstalgiaWidth, 1280);
    assert.equal(cfg.logstalgiaHeight, 720);
    assert.equal(cfg.logstalgiaFps, 30);
    assert.equal(cfg.captureMode, 'ppm-direct');
    assert.equal(cfg.x11Display, null);
    assert.equal(cfg.lpNumThreads, null);
    assert.equal(cfg.ffmpegThreads, null);
    assert.equal(cfg.hlsSegmentSeconds, 1);
    assert.equal(cfg.hlsPlaylistSegments, 65);
  });

  it('supports KINESIS_STREAM_NAME alias, CAPTURE_MODE, DISPLAY, LP_NUM_THREADS, and FFMPEG_THREADS', () => {
    const cfg = loadConfig({
      KINESIS_STREAM_NAME: 'logstalgia-ec2',
      CAPTURE_MODE: 'xvfb-x11grab',
      DISPLAY: ':99',
      LP_NUM_THREADS: '2',
      FFMPEG_THREADS: '2',
    });
    assert.equal(cfg.streamName, 'logstalgia-ec2');
    assert.equal(cfg.captureMode, 'xvfb-x11grab');
    assert.equal(cfg.x11Display, ':99');
    assert.equal(cfg.lpNumThreads, 2);
    assert.equal(cfg.ffmpegThreads, 2);
  });

  it('defaults to subnet IP masking and query stripping when PRIVACY_MASKING=strict is explicitly enabled', () => {
    const cfg = loadConfig({ PRIVACY_MASKING: 'strict' });
    assert.equal(cfg.privacyMasking, 'strict');
    assert.equal(cfg.ipPrivacyMode, 'subnet');
    assert.equal(cfg.sanitizeStripQuery, true);
  });

  it('parses valid explicit overrides including hmac-pseudonym mode and CloudFront fields', () => {
    const cfg = loadConfig({
      NODE_ENV: 'production',
      LOG_LEVEL: 'debug',
      HTTP_PORT: '3090',
      USE_MOCK_KINESIS: 'false',
      AWS_REGION: 'us-west-2',
      STREAM_NAME: 'logstalgia-prod',
      INGEST_RECORD_FORMAT: 'cloudfront-tsv',
      CLOUDFRONT_TSV_FIELDS: 'timestamp, c-ip, sc-status, cs-uri-stem',
      INITIAL_POSITION: 'TRIM_HORIZON',
      POLL_INTERVAL_MS: '250',
      REORDER_WATERMARK_MS: '0',
      PRIVACY_MASKING: 'strict',
      SANITIZE_STRIP_QUERY: 'false',
      IP_PRIVACY_MODE: 'hmac-pseudonym',
      IP_HMAC_SECRET: 'super-secret-key-at-least-16-chars',
    });

    assert.equal(cfg.nodeEnv, 'production');
    assert.equal(cfg.logLevel, 'debug');
    assert.equal(cfg.httpPort, 3090);
    assert.equal(cfg.useMockKinesis, false);
    assert.equal(cfg.awsRegion, 'us-west-2');
    assert.equal(cfg.streamName, 'logstalgia-prod');
    assert.equal(cfg.ingestRecordFormat, 'cloudfront-tsv');
    assert.deepEqual(cfg.cloudFrontTsvFields, ['timestamp', 'c-ip', 'sc-status', 'cs-uri-stem']);
    assert.equal(cfg.initialPosition, 'TRIM_HORIZON');
    assert.equal(cfg.pollIntervalMs, 250);
    assert.equal(cfg.reorderWatermarkMs, 0);
    assert.equal(cfg.privacyMasking, 'strict');
    assert.equal(cfg.sanitizeStripQuery, false);
    assert.equal(cfg.ipPrivacyMode, 'hmac-pseudonym');
    assert.equal(cfg.ipHmacSecret, 'super-secret-key-at-least-16-chars');
  });

  it('rejects hmac-pseudonym mode without a sufficiently long IP_HMAC_SECRET', () => {
    assert.throws(
      () => loadConfig({ IP_PRIVACY_MODE: 'hmac-pseudonym' }),
      (err: unknown) => err instanceof ConfigError && err.key === 'IP_HMAC_SECRET',
    );
    assert.throws(
      () => loadConfig({ IP_PRIVACY_MODE: 'hmac-pseudonym', IP_HMAC_SECRET: 'too-short' }),
      (err: unknown) => err instanceof ConfigError && err.key === 'IP_HMAC_SECRET',
    );
  });

  it('rejects out-of-range integers and invalid enums', () => {
    assert.throws(
      () => loadConfig({ POLL_INTERVAL_MS: '100' }),
      (err: unknown) => err instanceof ConfigError && err.key === 'POLL_INTERVAL_MS',
    );
    assert.throws(
      () => loadConfig({ HTTP_PORT: '70000' }),
      (err: unknown) => err instanceof ConfigError && err.key === 'HTTP_PORT',
    );
    assert.throws(
      () => loadConfig({ INGEST_RECORD_FORMAT: 'xml' }),
      (err: unknown) => err instanceof ConfigError && err.key === 'INGEST_RECORD_FORMAT',
    );
    assert.throws(
      () => loadConfig({ PRIVACY_MASKING: 'partial' }),
      (err: unknown) => err instanceof ConfigError && err.key === 'PRIVACY_MASKING',
    );
    assert.throws(
      () => loadConfig({ AWS_REGION: 'invalid_region!' }),
      (err: unknown) => err instanceof ConfigError && err.key === 'AWS_REGION',
    );
    assert.throws(
      () => loadConfig({ USE_MOCK_KINESIS: 'maybe' }),
      (err: unknown) => err instanceof ConfigError && err.key === 'USE_MOCK_KINESIS',
    );
  });
});
