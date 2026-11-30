import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import {
  buildSyntheticEvent,
  createSeededRng,
  formatSyntheticOutput,
  parseCliArgs,
  runSyntheticGenerator,
} from '../../scripts/synthetic-generator.js';
import { UPSTREAM_LOGSTALGIA_CUSTOM_REGEX } from '../../src/schema/sanitizer.js';

describe('synthetic-generator', () => {
  it('generates deterministic unmasked Logstalgia custom lines with realistic hostnames/IPs matching upstream regex', () => {
    const rngA = createSeededRng(553);
    const rngB = createSeededRng(553);

    const evA = buildSyntheticEvent(1, 1_764_500_000_000, rngA, 'logstalgia.adriandrummond.com');
    const evB = buildSyntheticEvent(1, 1_764_500_000_000, rngB, 'logstalgia.adriandrummond.com');
    assert.deepEqual(evA, evB);

    const line = formatSyntheticOutput(evA, {
      format: 'logstalgia',
      privacyMasking: 'none',
      ipPrivacyMode: 'full',
      ipHmacSecret: null,
    });

    assert.match(line, UPSTREAM_LOGSTALGIA_CUSTOM_REGEX);
    const cols = line.split('|');
    assert.equal(cols.length, 11);
    assert.equal(cols[0], '1764500000');
    // Unmasked hostname or full IPv4 (no /24 subnet masking)
    assert.equal((cols[1] ?? '').includes('/24'), false);
    assert.ok((cols[9] ?? '').includes('logstalgia.adriandrummond.com'));
  });

  it('emits valid JSON events including clientHostname and destinationHostname in json mode', () => {
    const rng = createSeededRng(42);
    const ev = buildSyntheticEvent(7, 1_764_500_001_000, rng, 'logstalgia.adriandrummond.com');
    const jsonLine = formatSyntheticOutput(ev, {
      format: 'json',
      privacyMasking: 'none',
      ipPrivacyMode: 'full',
      ipHmacSecret: null,
    });
    const parsed = JSON.parse(jsonLine) as Record<string, unknown>;
    assert.equal(parsed['requestId'], 'syn:000000000007');
    assert.equal(parsed['timestamp'], 1_764_500_001_000);
    assert.equal('clientHostname' in parsed, true);
    assert.equal('destinationHostname' in parsed, true);
  });

  it('defaults to zero privacy masking and parses explicit overrides accurately', () => {
    const defaults = parseCliArgs([]);
    assert.equal(defaults.privacyMasking, 'none');
    assert.equal(defaults.ipPrivacyMode, 'full');

    const parsed = parseCliArgs([
      '--rate',
      '250',
      '--active-sec',
      '10',
      '--idle-sec',
      '5',
      '--format',
      'json',
      '--privacy-masking',
      'strict',
      '--seed',
      '99',
    ]);
    assert.equal(parsed.ratePerSec, 250);
    assert.equal(parsed.activeSeconds, 10);
    assert.equal(parsed.idleSeconds, 5);
    assert.equal(parsed.format, 'json');
    assert.equal(parsed.privacyMasking, 'strict');
    assert.equal(parsed.ipPrivacyMode, 'subnet');
    assert.equal(parsed.seed, 99);

    assert.throws(() => parseCliArgs(['--rate', '-5']));
    assert.throws(() => parseCliArgs(['--format', 'csv']));
    assert.throws(() => parseCliArgs(['--privacy-masking', 'bogus']));
  });

  it('runs a short active + idle workload emitting hostnames and IP fallbacks with zero writes during idle', async () => {
    const sink = new PassThrough();
    let captured = '';
    sink.on('data', (chunk: Buffer) => {
      captured += chunk.toString('utf8');
    });

    const summary = await runSyntheticGenerator(
      {
        ratePerSec: 100,
        activeSeconds: 0.25,
        idleSeconds: 0.2,
        format: 'logstalgia',
        privacyMasking: 'none',
        ipPrivacyMode: 'full',
        ipHmacSecret: null,
        seed: 553,
        hostname: 'logstalgia.adriandrummond.com',
      },
      sink,
    );

    sink.end();
    const lines = captured.trim().split('\n').filter(Boolean);
    assert.equal(lines.length, summary.eventsEmitted);
    assert.ok(summary.eventsEmitted >= 15 && summary.eventsEmitted <= 35);
    assert.ok(summary.idleElapsedSec >= 0.18);
    assert.equal(summary.privacyMasking, 'none');
    assert.equal(summary.ipPrivacyMode, 'full');

    let sawHostname = false;
    for (const line of lines) {
      assert.match(line, UPSTREAM_LOGSTALGIA_CUSTOM_REGEX);
      const host = line.split('|')[1] ?? '';
      if (host.endsWith('.erau.edu') || host.endsWith('.campus.local')) {
        sawHostname = true;
      }
    }
    assert.equal(sawHostname, true);
  });
});
