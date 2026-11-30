import { randomBytes } from 'node:crypto';
import type { IpPrivacyMode, PrivacyMaskingMode } from '../src/config/env.js';
import type { CanonicalHttpEvent } from '../src/schema/canonical-event.js';
import { formatLogstalgiaLine } from '../src/schema/sanitizer.js';

export type GeneratorOutputFormat = 'logstalgia' | 'json';

export interface GeneratorOptions {
  readonly ratePerSec: number;
  readonly activeSeconds: number;
  readonly idleSeconds: number;
  readonly format: GeneratorOutputFormat;
  readonly privacyMasking: PrivacyMaskingMode;
  readonly ipPrivacyMode: IpPrivacyMode;
  readonly ipHmacSecret: string | null;
  readonly seed: number;
  readonly hostname: string;
}

export interface GeneratorSummary {
  readonly eventsEmitted: number;
  readonly targetRatePerSec: number;
  readonly activeSecondsConfigured: number;
  readonly idleSecondsConfigured: number;
  readonly activeElapsedSec: number;
  readonly idleElapsedSec: number;
  readonly totalElapsedSec: number;
  readonly achievedActiveRatePerSec: number;
  readonly firstEventEpochSec: number | null;
  readonly lastEventEpochSec: number | null;
  readonly format: GeneratorOutputFormat;
  readonly privacyMasking: PrivacyMaskingMode;
  readonly ipPrivacyMode: IpPrivacyMode;
  readonly seed: number;
}

const SAMPLE_CLIENT_HOSTNAMES: readonly (string | null)[] = Object.freeze([
  'student-laptop-01.erau.edu',
  'student-laptop-02.erau.edu',
  'student-laptop-03.erau.edu',
  'lab-workstation-04.campus.local',
  'lab-workstation-07.campus.local',
  'hpc-node-02.erau.edu',
  'faculty-mbp.erau.edu',
  'classroom-demo-01.erau.edu',
  'mobile-client-09.wifi.erau.edu',
  'research-desktop.math.erau.edu',
  null,
  null,
]);

const SAMPLE_DESTINATION_HOSTS: readonly string[] = Object.freeze([
  'logstalgia.adriandrummond.com',
  'logstalgia.adriandrummond.com',
  'api.logstalgia.adriandrummond.com',
  'cdn.logstalgia.adriandrummond.com',
]);

const SAMPLE_PATHS: readonly string[] = Object.freeze([
  '/',
  '/index.html',
  '/api/v1/health',
  '/api/v1/telemetry/stream',
  '/api/v1/events',
  '/api/v1/search',
  '/hls/stream.m3u8',
  '/hls/seg_0001.m4s',
  '/assets/app.js',
  '/assets/styles.css',
  '/images/hero.webp',
  '/docs/architecture',
  '/login',
  '/static/favicon.ico',
  '/api/v1/metrics',
]);

const SAMPLE_QUERIES: readonly (string | null)[] = Object.freeze([
  null,
  null,
  'course=MA553&demo=live',
  'page=2&sort=latency',
  'window=60s&format=hls',
]);

const SAMPLE_METHODS: readonly string[] = Object.freeze(['GET', 'GET', 'GET', 'GET', 'POST', 'HEAD']);

const SAMPLE_USER_AGENTS: readonly string[] = Object.freeze([
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0',
  'curl/8.7.1',
]);

const SAMPLE_REFERRERS: readonly (string | null)[] = Object.freeze([
  'https://adriandrummond.com/',
  'https://github.com/drumadrian/logstalgia-server',
  'https://logstalgia.adriandrummond.com/?view=live',
  null,
]);

/**
 * Mulberry32 deterministic 32-bit PRNG for reproducible traffic workloads.
 */
export function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pickStatusCode(r: number): number {
  if (r < 0.78) return 200;
  if (r < 0.84) return 204;
  if (r < 0.90) return 304;
  if (r < 0.94) return 404;
  if (r < 0.97) return 429;
  if (r < 0.99) return 500;
  return 503;
}

function pickClientIp(rng: () => number): string {
  // RFC 5737 TEST-NET-1/2/3 synthetic addresses (unmasked full IPs)
  const netIdx = Math.floor(rng() * 3);
  const hostOctet = 1 + Math.floor(rng() * 250);
  if (netIdx === 0) return `192.0.2.${hostOctet}`;
  if (netIdx === 1) return `198.51.100.${hostOctet}`;
  return `203.0.113.${hostOctet}`;
}

export function buildSyntheticEvent(
  seq: number,
  nowMs: number,
  rng: () => number,
  hostname: string,
): CanonicalHttpEvent {
  const path = SAMPLE_PATHS[Math.floor(rng() * SAMPLE_PATHS.length)] ?? '/';
  const query = SAMPLE_QUERIES[Math.floor(rng() * SAMPLE_QUERIES.length)] ?? null;
  const method = SAMPLE_METHODS[Math.floor(rng() * SAMPLE_METHODS.length)] ?? 'GET';
  const statusCode = pickStatusCode(rng());
  const responseBytes =
    statusCode === 204 || statusCode === 304
      ? 0
      : 256 + Math.floor(rng() * (path.endsWith('.m4s') ? 320_000 : 16_384));
  const durationMs = Math.round((1.5 + rng() * 65) * 10) / 10;
  const referrer = SAMPLE_REFERRERS[Math.floor(rng() * SAMPLE_REFERRERS.length)] ?? null;
  const userAgent = SAMPLE_USER_AGENTS[Math.floor(rng() * SAMPLE_USER_AGENTS.length)] ?? null;
  const clientIp = pickClientIp(rng);
  const clientHostname =
    SAMPLE_CLIENT_HOSTNAMES[Math.floor(rng() * SAMPLE_CLIENT_HOSTNAMES.length)] ?? null;
  const destHost =
    hostname !== 'logstalgia.adriandrummond.com'
      ? hostname
      : (SAMPLE_DESTINATION_HOSTS[Math.floor(rng() * SAMPLE_DESTINATION_HOSTS.length)] ?? hostname);
  const shardIdx = seq % 4;
  const seqStr = String(seq).padStart(12, '0');

  return {
    eventId: `syn:${seqStr}`,
    eventTimestampMs: nowMs,
    kinesisArrivalTimestampMs: nowMs,
    ingestTimestampMs: nowMs,
    clientIp,
    clientHostname,
    destinationHostname: destHost,
    httpHost: destHost,
    httpMethod: method,
    urlPath: path,
    queryParamsSanitized: query,
    httpVersion: 'HTTP/2',
    statusCode,
    responseBytes,
    durationMs,
    referrer,
    userAgent,
    extraMetadata: { synthetic: true, shardIndex: shardIdx },
    kinesisShardId: `shardId-00000000000${shardIdx}`,
    kinesisSequenceNumber: seqStr,
    kinesisPartitionKey: clientHostname ?? clientIp,
    rawRecord: '',
  };
}

export function formatSyntheticOutput(
  event: CanonicalHttpEvent,
  options: Pick<GeneratorOptions, 'format' | 'privacyMasking' | 'ipPrivacyMode' | 'ipHmacSecret'>,
): string {
  if (options.format === 'logstalgia') {
    return formatLogstalgiaLine(event, {
      privacyMasking: options.privacyMasking,
      ipPrivacyMode: options.ipPrivacyMode,
      ipHmacSecret: options.ipHmacSecret,
    });
  }

  return JSON.stringify({
    requestId: event.eventId,
    timestamp: event.eventTimestampMs,
    clientIp: event.clientIp,
    clientHostname: event.clientHostname,
    destinationHostname: event.destinationHostname,
    httpHost: event.httpHost,
    method: event.httpMethod,
    path: event.urlPath,
    query: event.queryParamsSanitized,
    httpVersion: event.httpVersion,
    status: event.statusCode,
    bytes: event.responseBytes,
    durationMs: event.durationMs,
    referrer: event.referrer,
    userAgent: event.userAgent,
  });
}

export function parseCliArgs(argv: readonly string[]): GeneratorOptions {
  let ratePerSec = 100;
  let activeSeconds = 30;
  let idleSeconds = 30;
  let format: GeneratorOutputFormat = 'logstalgia';
  let privacyMasking: PrivacyMaskingMode = 'none';
  let ipPrivacyMode: IpPrivacyMode | null = null;
  let ipHmacSecret: string | null = process.env['IP_HMAC_SECRET'] ?? null;
  let seed = 553;
  let hostname = 'logstalgia.adriandrummond.com';

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--rate' && next !== undefined) {
      ratePerSec = Number(next);
      i += 1;
    } else if (arg === '--active-sec' && next !== undefined) {
      activeSeconds = Number(next);
      i += 1;
    } else if (arg === '--idle-sec' && next !== undefined) {
      idleSeconds = Number(next);
      i += 1;
    } else if (arg === '--format' && next !== undefined) {
      if (next !== 'logstalgia' && next !== 'json') {
        throw new Error(`Invalid --format "${next}". Expected logstalgia|json.`);
      }
      format = next;
      i += 1;
    } else if (arg === '--privacy-masking' && next !== undefined) {
      if (next !== 'none' && next !== 'strict') {
        throw new Error(`Invalid --privacy-masking "${next}". Expected none|strict.`);
      }
      privacyMasking = next;
      i += 1;
    } else if (arg === '--ip-privacy' && next !== undefined) {
      if (next !== 'full' && next !== 'subnet' && next !== 'hmac-pseudonym') {
        throw new Error(`Invalid --ip-privacy "${next}". Expected full|subnet|hmac-pseudonym.`);
      }
      ipPrivacyMode = next;
      i += 1;
    } else if (arg === '--hmac-secret' && next !== undefined) {
      ipHmacSecret = next;
      i += 1;
    } else if (arg === '--seed' && next !== undefined) {
      seed = Number.parseInt(next, 10);
      i += 1;
    } else if (arg === '--hostname' && next !== undefined) {
      hostname = next;
      i += 1;
    } else if (arg === '--help' || arg === '-h') {
      process.stderr.write(
        'Usage: synthetic-generator [--rate N] [--active-sec N] [--idle-sec N] ' +
          '[--format logstalgia|json] [--privacy-masking none|strict] ' +
          '[--ip-privacy full|subnet|hmac-pseudonym] [--seed N] [--hostname HOST]\n',
      );
      process.exit(0);
    }
  }

  if (!Number.isFinite(ratePerSec) || ratePerSec < 0 || ratePerSec > 50_000) {
    throw new Error(`Invalid --rate: ${ratePerSec} (expected 0..50000)`);
  }
  if (!Number.isFinite(activeSeconds) || activeSeconds < 0) {
    throw new Error(`Invalid --active-sec: ${activeSeconds}`);
  }
  if (!Number.isFinite(idleSeconds) || idleSeconds < 0) {
    throw new Error(`Invalid --idle-sec: ${idleSeconds}`);
  }

  const resolvedIpMode: IpPrivacyMode =
    ipPrivacyMode ?? (privacyMasking === 'strict' ? 'subnet' : 'full');

  if (resolvedIpMode === 'hmac-pseudonym' && (ipHmacSecret === null || ipHmacSecret.length < 16)) {
    ipHmacSecret = randomBytes(24).toString('hex');
  }

  return {
    ratePerSec,
    activeSeconds,
    idleSeconds,
    format,
    privacyMasking,
    ipPrivacyMode: resolvedIpMode,
    ipHmacSecret,
    seed,
    hostname,
  };
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function writeChunk(stream: NodeJS.WritableStream, chunk: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error): void => {
      stream.off('drain', onDrain);
      reject(err);
    };
    const onDrain = (): void => {
      stream.off('error', onError);
      resolve();
    };
    stream.once('error', onError);
    const ok = stream.write(chunk);
    if (ok) {
      stream.off('error', onError);
      resolve();
    } else {
      stream.once('drain', onDrain);
    }
  });
}

/**
 * Runs a wall-clock-paced synthetic workload:
 * 1) Active phase: emits `ratePerSec` events/s in 50 ms pacing ticks for `activeSeconds`.
 * 2) Idle phase: holds stdout open without writing a single byte for `idleSeconds`.
 */
export async function runSyntheticGenerator(
  options: GeneratorOptions,
  output: NodeJS.WritableStream = process.stdout,
): Promise<GeneratorSummary> {
  const rng = createSeededRng(options.seed);
  const startWallNs = process.hrtime.bigint();
  const activeTargetNs = BigInt(Math.round(options.activeSeconds * 1e9));
  const tickIntervalMs = 50;

  let eventsEmitted = 0;
  let firstEventEpochSec: number | null = null;
  let lastEventEpochSec: number | null = null;
  const runState = { stopped: false };

  const stopHandler = (): void => {
    runState.stopped = true;
  };
  process.once('SIGINT', stopHandler);
  process.once('SIGTERM', stopHandler);

  while (!runState.stopped) {
    const elapsedNs = process.hrtime.bigint() - startWallNs;
    if (elapsedNs >= activeTargetNs) {
      break;
    }

    const elapsedSec = Number(elapsedNs) / 1e9;
    const expectedCumulative = Math.floor(elapsedSec * options.ratePerSec);
    const dueNow = Math.max(0, expectedCumulative - eventsEmitted);

    if (dueNow > 0) {
      const nowMs = Date.now();
      const nowSec = Math.floor(nowMs / 1000);
      firstEventEpochSec ??= nowSec;
      lastEventEpochSec = nowSec;

      const lines: string[] = [];
      for (let i = 0; i < dueNow; i += 1) {
        eventsEmitted += 1;
        const event = buildSyntheticEvent(eventsEmitted, nowMs, rng, options.hostname);
        lines.push(formatSyntheticOutput(event, options));
      }

      try {
        await writeChunk(output, `${lines.join('\n')}\n`);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'EPIPE') {
          runState.stopped = true;
          break;
        }
        throw err;
      }
    }

    const remainingMs = Number(activeTargetNs - (process.hrtime.bigint() - startWallNs)) / 1e6;
    if (remainingMs <= 0) {
      break;
    }
    await sleepMs(Math.min(tickIntervalMs, Math.max(1, Math.floor(remainingMs))));
  }

  const activeEndNs = process.hrtime.bigint();
  const activeElapsedSec = Number(activeEndNs - startWallNs) / 1e9;

  const idleTargetNs = BigInt(Math.round(options.idleSeconds * 1e9));
  while (!runState.stopped) {
    const idleElapsedNs = process.hrtime.bigint() - activeEndNs;
    if (idleElapsedNs >= idleTargetNs) {
      break;
    }
    const remainingMs = Number(idleTargetNs - idleElapsedNs) / 1e6;
    await sleepMs(Math.min(200, Math.max(1, Math.floor(remainingMs))));
  }

  const endWallNs = process.hrtime.bigint();
  const idleElapsedSec = Number(endWallNs - activeEndNs) / 1e9;
  const totalElapsedSec = Number(endWallNs - startWallNs) / 1e9;

  process.off('SIGINT', stopHandler);
  process.off('SIGTERM', stopHandler);

  return {
    eventsEmitted,
    targetRatePerSec: options.ratePerSec,
    activeSecondsConfigured: options.activeSeconds,
    idleSecondsConfigured: options.idleSeconds,
    activeElapsedSec: Math.round(activeElapsedSec * 1000) / 1000,
    idleElapsedSec: Math.round(idleElapsedSec * 1000) / 1000,
    totalElapsedSec: Math.round(totalElapsedSec * 1000) / 1000,
    achievedActiveRatePerSec:
      activeElapsedSec > 0 ? Math.round((eventsEmitted / activeElapsedSec) * 100) / 100 : 0,
    firstEventEpochSec,
    lastEventEpochSec,
    format: options.format,
    privacyMasking: options.privacyMasking,
    ipPrivacyMode: options.ipPrivacyMode,
    seed: options.seed,
  };
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith('synthetic-generator.js') ||
    process.argv[1].endsWith('synthetic-generator.ts'));

if (isDirectEntry) {
  const options = parseCliArgs(process.argv.slice(2));
  runSyntheticGenerator(options)
    .then((summary) => {
      process.stderr.write(`${JSON.stringify(summary)}\n`);
    })
    .catch((err: unknown) => {
      process.stderr.write(`synthetic-generator error: ${String(err)}\n`);
      process.exit(1);
    });
}
