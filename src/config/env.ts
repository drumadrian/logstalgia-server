export type IngestRecordFormat = 'auto' | 'json' | 'cloudfront-tsv' | 'clf-combined';
export type KinesisInitialPosition = 'TRIM_HORIZON' | 'LATEST' | 'AT_TIMESTAMP';
export type PrivacyMaskingMode = 'none' | 'strict';
export type IpPrivacyMode = 'full' | 'subnet' | 'hmac-pseudonym';
export type CaptureMode = 'ppm-direct' | 'ppm-xvfb-run' | 'xvfb-x11grab';
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface AppConfig {
  readonly nodeEnv: string;
  readonly logLevel: LogLevel;
  readonly hostname: string;
  readonly httpHost: string;
  readonly httpPort: number;
  readonly useMockKinesis: boolean;
  readonly awsRegion: string;
  readonly streamName: string;
  readonly ingestRecordFormat: IngestRecordFormat;
  readonly cloudFrontTsvFields: readonly string[] | null;
  readonly initialPosition: KinesisInitialPosition;
  readonly pollIntervalMs: number;
  readonly shardDiscoveryIntervalMs: number;
  readonly checkpointPath: string;
  readonly windowDurationMs: number;
  readonly reorderWatermarkMs: number;
  readonly privacyMasking: PrivacyMaskingMode;
  readonly sanitizeStripQuery: boolean;
  readonly ipPrivacyMode: IpPrivacyMode;
  readonly ipHmacSecret: string | null;
  readonly logstalgiaBin: string;
  readonly logstalgiaWidth: number;
  readonly logstalgiaHeight: number;
  readonly logstalgiaFps: number;
  readonly captureMode: CaptureMode;
  readonly x11Display: string | null;
  readonly lpNumThreads: number | null;
  readonly ffmpegThreads: number | null;
  readonly hlsOutputDir: string;
  readonly hlsSegmentSeconds: number;
  readonly hlsPlaylistSegments: number;
}

export class ConfigError extends Error {
  public readonly key: string;

  public constructor(key: string, message: string) {
    super(`Invalid configuration for ${key}: ${message}`);
    this.name = 'ConfigError';
    this.key = key;
  }
}

const VALID_FORMATS: readonly IngestRecordFormat[] = [
  'auto',
  'json',
  'cloudfront-tsv',
  'clf-combined',
];
const VALID_INITIAL_POSITIONS: readonly KinesisInitialPosition[] = [
  'TRIM_HORIZON',
  'LATEST',
  'AT_TIMESTAMP',
];
const VALID_PRIVACY_MASKING_MODES: readonly PrivacyMaskingMode[] = ['none', 'strict'];
const VALID_IP_PRIVACY_MODES: readonly IpPrivacyMode[] = ['full', 'subnet', 'hmac-pseudonym'];
const VALID_CAPTURE_MODES: readonly CaptureMode[] = ['ppm-direct', 'ppm-xvfb-run', 'xvfb-x11grab'];
const VALID_LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error'];

function readString(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
  fallback: string,
): string {
  const raw = env[key];
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  return raw.trim();
}

function readOptionalString(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
): string | null {
  const raw = env[key];
  if (raw === undefined || raw.trim() === '') {
    return null;
  }
  return raw.trim();
}

function readBoolean(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
  fallback: boolean,
): boolean {
  const raw = env[key];
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') {
    return true;
  }
  if (normalized === 'false' || normalized === '0' || normalized === 'no') {
    return false;
  }
  throw new ConfigError(key, `expected boolean (true/false), received "${raw}"`);
}

function readInt(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  if (!/^-?\d+$/.test(raw.trim())) {
    throw new ConfigError(key, `expected integer, received "${raw}"`);
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new ConfigError(key, `expected integer in [${min}, ${max}], received ${raw}`);
  }
  return parsed;
}

function readOptionalInt(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
  min: number,
  max: number,
): number | null {
  const raw = env[key];
  if (raw === undefined || raw.trim() === '') {
    return null;
  }
  return readInt(env, key, min, min, max);
}

function readEnum<T extends string>(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
  validValues: readonly T[],
  fallback: T,
): T {
  const raw = env[key];
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const normalized = raw.trim();
  if ((validValues as readonly string[]).includes(normalized)) {
    return normalized as T;
  }
  throw new ConfigError(
    key,
    `expected one of [${validValues.join(', ')}], received "${normalized}"`,
  );
}

function parseCloudFrontFields(raw: string | null): readonly string[] | null {
  if (raw === null) {
    return null;
  }
  const fields = raw
    .split(',')
    .map((field) => field.trim())
    .filter((field) => field.length > 0);
  if (fields.length === 0) {
    throw new ConfigError('CLOUDFRONT_TSV_FIELDS', 'must contain at least one field name');
  }
  return Object.freeze(fields);
}

export function loadConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): AppConfig {
  // Default to zero privacy masking (`none`) for full university teaching visibility.
  const privacyMasking = readEnum(env, 'PRIVACY_MASKING', VALID_PRIVACY_MASKING_MODES, 'none');
  const defaultIpMode: IpPrivacyMode = privacyMasking === 'strict' ? 'subnet' : 'full';
  const defaultStripQuery = privacyMasking === 'strict';

  const ipPrivacyMode = readEnum(env, 'IP_PRIVACY_MODE', VALID_IP_PRIVACY_MODES, defaultIpMode);
  const sanitizeStripQuery = readBoolean(env, 'SANITIZE_STRIP_QUERY', defaultStripQuery);
  const ipHmacSecret = readOptionalString(env, 'IP_HMAC_SECRET');

  if (ipPrivacyMode === 'hmac-pseudonym') {
    if (ipHmacSecret === null || ipHmacSecret.length < 16) {
      throw new ConfigError(
        'IP_HMAC_SECRET',
        'must be at least 16 characters when IP_PRIVACY_MODE=hmac-pseudonym',
      );
    }
  }

  const streamName =
    readOptionalString(env, 'KINESIS_STREAM_NAME') ?? readString(env, 'STREAM_NAME', 'logstalgia');
  if (!/^[a-zA-Z0-9_.-]{1,128}$/.test(streamName)) {
    throw new ConfigError('STREAM_NAME', `invalid Kinesis stream name "${streamName}"`);
  }

  const awsRegion = readString(env, 'AWS_REGION', 'us-east-1');
  if (!/^[a-z]{2}-[a-z-]+-\d+$/.test(awsRegion)) {
    throw new ConfigError('AWS_REGION', `invalid AWS region format "${awsRegion}"`);
  }

  const legacyXvfb = readBoolean(env, 'USE_XVFB_RUN', false);
  const captureMode = readEnum(
    env,
    'CAPTURE_MODE',
    VALID_CAPTURE_MODES,
    legacyXvfb ? 'ppm-xvfb-run' : 'ppm-direct',
  );

  return Object.freeze({
    nodeEnv: readString(env, 'NODE_ENV', 'development'),
    logLevel: readEnum(env, 'LOG_LEVEL', VALID_LOG_LEVELS, 'info'),
    hostname: readString(env, 'HOSTNAME', 'logstalgia.adriandrummond.com'),
    httpHost: readString(env, 'HTTP_HOST', '127.0.0.1'),
    httpPort: readInt(env, 'HTTP_PORT', 3080, 1, 65535),
    useMockKinesis: readBoolean(env, 'USE_MOCK_KINESIS', true),
    awsRegion,
    streamName,
    ingestRecordFormat: readEnum(env, 'INGEST_RECORD_FORMAT', VALID_FORMATS, 'auto'),
    cloudFrontTsvFields: parseCloudFrontFields(readOptionalString(env, 'CLOUDFRONT_TSV_FIELDS')),
    initialPosition: readEnum(env, 'INITIAL_POSITION', VALID_INITIAL_POSITIONS, 'LATEST'),
    // Kinesis GetRecords enforces 5 req/sec per shard (200 ms floor).
    pollIntervalMs: readInt(env, 'POLL_INTERVAL_MS', 1000, 200, 60000),
    shardDiscoveryIntervalMs: readInt(env, 'SHARD_DISCOVERY_INTERVAL_MS', 30000, 5000, 3600000),
    checkpointPath: readString(env, 'CHECKPOINT_PATH', './state/kinesis-checkpoints.json'),
    windowDurationMs: readInt(env, 'WINDOW_DURATION_MS', 60000, 1000, 3600000),
    reorderWatermarkMs: readInt(env, 'REORDER_WATERMARK_MS', 500, 0, 10000),
    privacyMasking,
    sanitizeStripQuery,
    ipPrivacyMode,
    ipHmacSecret,
    logstalgiaBin: readString(env, 'LOGSTALGIA_BIN', 'logstalgia'),
    logstalgiaWidth: readInt(env, 'LOGSTALGIA_WIDTH', 1280, 320, 3840),
    logstalgiaHeight: readInt(env, 'LOGSTALGIA_HEIGHT', 720, 240, 2160),
    logstalgiaFps: readInt(env, 'LOGSTALGIA_FPS', 30, 10, 60),
    captureMode,
    x11Display: readOptionalString(env, 'DISPLAY'),
    lpNumThreads: readOptionalInt(env, 'LP_NUM_THREADS', 1, 64),
    ffmpegThreads: readOptionalInt(env, 'FFMPEG_THREADS', 1, 64),
    hlsOutputDir: readString(env, 'HLS_OUTPUT_DIR', '/dev/shm/logstalgia-hls'),
    hlsSegmentSeconds: readInt(env, 'HLS_SEGMENT_SECONDS', 1, 1, 10),
    hlsPlaylistSegments: readInt(env, 'HLS_PLAYLIST_SEGMENTS', 65, 5, 300),
  });
}
