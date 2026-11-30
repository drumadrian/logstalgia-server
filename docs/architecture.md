# System Architecture — Logstalgia Server

## 1. Design Goals & Architectural Principles

`logstalgia-server` transforms live HTTP request logs arriving on an **Amazon Kinesis Data Stream** into a real-time, publicly viewable, mobile-compatible video visualization at `https://logstalgia.adriandrummond.com`, while serving as a rigorous experimental platform for **MA 553 (High-Performance Scientific Computing)**.

Key architectural invariants:

1. **Single Shared Renderer Invariant:** Exactly **one** C++ Logstalgia instance and **one** FFmpeg encoder process serve all concurrent browser viewers. Viewer fan-out is handled by Nginx serving static CMAF/fMP4 HLS segments from RAM (`/dev/shm/logstalgia-hls`), decoupling per-viewer bandwidth from rendering/encoding CPU cost.
2. **Strict Separation of Video Encoding from Node.js:** Node.js 22 LTS handles asynchronous Kinesis polling, schema parsing, PII sanitization, rolling-window analytics, and lightweight SSE telemetry. OpenGL rendering (Logstalgia / Mesa `llvmpipe`) and H.264 video encoding (FFmpeg `libx264`) execute strictly in separate native OS processes.
3. **Lossless Record Accounting Under Visual Load:** Every ingested HTTP record is parsed, deduplicated, counted, and retained in the 60-second rolling window for metrics and replay experiments—even when burst traffic exceeds the visual density or pipe throughput that Logstalgia can meaningfully render as individual animated balls.
4. **Minimal Maintainable Stack:** No external database, Redis, Kafka, OpenSearch, Docker, Kubernetes, heavy frontend framework, or Rust runtime. Durable state is restricted to an atomic local checkpoint file with exclusive file locking (`flock`), and ephemeral video segments live in RAM (`tmpfs` / `/dev/shm`).
5. **Strict Infrastructure Isolation:** Deployed on a standalone EC2 instance with a dedicated IAM Role/Instance Profile, standalone Security Group, and additive Route 53 `A` record for `logstalgia.adriandrummond.com`. Zero shared state or interaction with `study.adriandrummond.com`, `afterburner-cloudfront-rt-logs`, OpenSearch clusters, or ERAU Vega HPC workloads.

---

## 2. Four-Layer Subsystem Architecture

```text
+=============================================================================+
| LAYER 1: LIVE KINESIS INGESTION (Node.js 22 / TypeScript)                   |
|   AWS SDK v3 (@aws-sdk/client-kinesis) via EC2 IMDSv2 IAM Role              |
|   - ShardManager: paginated ListShards, periodic split/merge discovery      |
|   - Per-shard async pollers with exponential backoff + full jitter          |
|   - Atomic CheckpointStore (write temp -> fsync -> rename + flock guard)    |
|   - Pluggable Parsers (auto | json | cloudfront-tsv | clf-combined)         |
|   - Sanitizer (query redaction, header/secret stripping, IP privacy mode)   |
+======================================+======================================+
                                       | CanonicalHttpEvent (sanitized)
                                       v
+=============================================================================+
| LAYER 2: 60-SECOND ROLLING EVENT WINDOW & ORDERING ENGINE                   |
|   - Bounded EventId deduplication map (prevents replay double-counting)     |
|   - Configurable cross-shard micro-reorder watermark (REORDER_WATERMARK_MS) |
|   - Primary production structure: TimeBucketRingWindow (600 x 100 ms, O(1)) |
|   - Benchmark alternatives: MinHeapWindow O(log N), NaiveArrayWindow        |
|     O(N log N), and optional Phase 6 C++ N-API native arena ring buffer     |
|   - Feeds live SSE telemetry (/api/telemetry/stream) + /metrics + /healthz  |
+======================================+======================================+
                                       | Emit each live event ONCE (formatted
                                       | 11-column Logstalgia custom log line)
                                       v
+=============================================================================+
| LAYER 3: CONTINUOUS SHARED RENDERER & LIVE VIDEO PIPELINE                   |
|   - Managed Logstalgia child process (pinned v1.1.5 + optional C++ patches) |
|   - Capture path chosen empirically in Phase 2 (PPM pipe vs Xvfb + x11grab) |
|   - FFmpeg libx264: 1280x720 @ 30fps, yuv420p, main@3.1, VBV 2.5-3.0 Mbps,  |
|     1.0s closed GOPs (-g 30 -keyint_min 30 -sc_threshold 0)                 |
|   - CMAF/fMP4 HLS written atomically (temp_file) to /dev/shm/logstalgia-hls |
|     65 x 1s segments (~20 MB RAM) -> continuous 65-second sliding DVR       |
+======================================+======================================+
                                       | Static HTTP/2 files + SSE proxy
                                       v
+=============================================================================+
| LAYER 4: VIEWER-CONTROLLED WEB SPA & INDEPENDENT 60s REPLAY                 |
|   - Nginx HTTPS (443) with Let's Encrypt TLS + security headers             |
|   - Vanilla TypeScript + CSS dark obsidian SPA                              |
|   - Native HLS on iOS/iPadOS/macOS Safari; hls.js on Chrome/Firefox/Edge    |
|   - Independent per-viewer "Replay 60s" / "Return to Live" via HLS DVR      |
|     window (zero server-side renderer restart or per-viewer CPU cost)       |
+=============================================================================+
```

---

## 3. Dedicated AWS Kinesis Stream & Canonical Event Model

### Verified Dedicated Amazon Kinesis Data Stream
- **Stream Name:** `logstalgia`
- **Region:** `us-east-1`
- **ARN:** `arn:aws:kinesis:us-east-1:101845606311:stream/logstalgia`
- **Capacity Mode:** `PROVISIONED` (`1` open shard, `24`-hour retention, max record size `1024 KiB`)
- **Isolation:** The EC2 server IAM role (`logstalgia-server-ec2-role`) has read-only access strictly to `stream/logstalgia` and zero access to unrelated infrastructure. Local development and CI unit/integration suites run strictly against `src/kinesis/mock-stream.ts` (zero synthetic benchmark writes against AWS).

### Optional Read-Only CloudFront Live Mirror Forwarder (`deploy/aws/lambda-forwarder/`)
To mirror live visits from `https://afterburner.adriandrummond.com` into `stream/logstalgia` without modifying CloudFront distribution `EO98WBGQD5LJ8`, real-time log config `afterburner-rt-logs-100pct`, `study.adriandrummond.com`, or any existing IAM roles:
- **Zero-Dependency Lambda (`logstalgia-cloudfront-forwarder`):** `nodejs22.x`, `arm64`, `128 MB` RAM, `10 s` timeout, standard non-VPC (inside AWS Lambda free tier at project volume).
- **Byte-for-Byte Passthrough:** Consumes `afterburner-cloudfront-rt-logs` via a standard Kinesis Event Source Mapping (`StartingPosition=LATEST`, `BatchSize=100`, `MaximumBatchingWindowInSeconds=0`, `BisectBatchOnFunctionError=true`, `MaximumRetryAttempts=2`, `MaximumRecordAgeInSeconds=120`) and calls `PutRecords` onto `logstalgia` preserving raw decoded `Buffer` bytes and `PartitionKey` verbatim with bounded partial-failure retry.
- **Least-Privilege Dedicated Role (`LogstalgiaKinesisForwarderRole`):** Read-only on `stream/afterburner-cloudfront-rt-logs`, write-only (`PutRecord`/`PutRecords`) on `stream/logstalgia`, and CloudWatch Logs write scoped to `/aws/lambda/logstalgia-cloudfront-forwarder` (7-day retention).
- **Verified 22-Column Wire Schema:** `src/schema/parsers.ts` (`AFTERBURNER_CLOUDFRONT_TSV_FIELDS`, both auto-detected and explicitly wired via `CLOUDFRONT_TSV_FIELDS`) matches the exact 22-column order of `afterburner-rt-logs-100pct`. Because that CloudFront config omits `c-ip`, the parser synthesizes a clean `<c-country>.AS<asn>.<x-edge-location>` source label (e.g., `US.AS11809.PHL51-P1`) so Logstalgia visualizes distinct networks and CloudFront edge PoPs on the left rail.

### Canonical Event Normalization
Because upstream producers writing to the `logstalgia` Kinesis stream may emit JSON objects, CloudFront Real-Time Log TSV rows, or NCSA Common/Combined Log Format lines (and may batch multiple newline-delimited log lines inside a single Kinesis record), `src/schema/parsers.ts` normalizes all inputs into a strongly typed `CanonicalHttpEvent`:

- **Deterministic Event Identity (`eventId`):** Derived from a producer request ID if available (`x-edge-request-id`, `requestId`), or otherwise a SHA-256 digest of `(kinesisShardId, kinesisSequenceNumber, subRecordIndex)`. This guarantees deterministic deduplication across consumer restarts.
- **Explicit Nullability:** Missing source attributes are stored strictly as `null`—never fabricated.
- **Client & Destination Host Preservation:** Preserves `clientHostname`, `clientIp`, `httpHost`, and `destinationHostname`. When formatting for Logstalgia (`-x`), the source column prefers full unmasked `clientHostname` and falls back to full unmasked `clientIp` (IPv4/IPv6), while column 10 (`virtual_host`) exposes `httpHost ?? destinationHostname`.

---

## 4. Event Ordering, Watermarking & Late-Arrival Policy

Amazon Kinesis guarantees strict ordering **within a single shard** via monotonically increasing sequence numbers, but provides **no global total order across multiple shards** or across distributed HTTP edge nodes whose clocks/flush buffers vary.

We enforce an explicit, measurable ordering policy:

1. **Per-Shard Sequential Consumption:** Each open shard runs an independent async consumer loop advancing strictly by `NextShardIterator` and persisting checkpoints only after records are admitted into Layer 2.
2. **Configurable Cross-Shard Micro-Reorder Watermark (`REORDER_WATERMARK_MS`, default `500` ms):**
   - Incoming events are buffered briefly until `watermark = now - REORDER_WATERMARK_MS`, then drained in ascending `eventTimestampMs` order to the Logstalgia renderer bridge.
   - Setting `REORDER_WATERMARK_MS=0` disables cross-shard buffering for minimum latency.
3. **Late-Arriving Events (`now - 60_000 <= eventTimestampMs < watermark`):**
   - Still inserted into the 60-second rolling window for accurate throughput/status metrics.
   - Increments `late_events_count`.
   - Forwarded to Logstalgia with its render timestamp clamped to `Math.floor(Date.now() / 1000)` so Logstalgia's `--sync` / `currtime` clock never silently drops it as expired.
4. **Expired-on-Arrival Events (`eventTimestampMs < now - 60_000`):**
   - Increments `expired_on_arrival_count`.
   - Excluded from the active 60-second rolling window and live renderer so stale backlog bursts after outages do not corrupt live metrics or freeze Logstalgia's simulation clock.
5. **Bounded Deduplication:** A `Map<string, number>` (`eventId -> expiryMs`) pruned in lockstep with rolling-window bucket expiration prevents double counting after Kinesis `AFTER_SEQUENCE_NUMBER` retries or checkpoint recovery.

---

## 5. Backpressure & Fault Isolation

To guarantee stability from 0 req/s (idle) through 10,000+ req/s (synthetic stress tests):

1. **Non-Blocking Renderer Bridge (`src/renderer/logstalgia-bridge.ts`, Phase 4):**
   - Writes formatted pipe-delimited lines to Logstalgia's `stdin` through a bounded in-memory ring queue.
   - When `child.stdin.write()` returns `false` (kernel pipe buffer full), the bridge queues up to a bounded high-water mark and sheds oldest/excess visual lines while incrementing `renderer_dropped_events_count`—NEVER stalling Kinesis checkpointing or blowing up Node.js heap memory.
   - Every ingested event remains counted in Layer 2 metrics regardless of visual shedding.
2. **Idle-Stream Resilience:**
   - When Kinesis delivers zero records for 60+ seconds (or hours), the Node.js service emits SSE heartbeats displaying `"Idle — waiting for traffic"`, while Logstalgia and FFmpeg continue producing valid 1-second HLS segments so browsers stay connected without playback errors.
3. **Atomic HLS Writes in RAM:**
   - FFmpeg writes to `/dev/shm/logstalgia-hls` with `-hls_flags delete_segments+independent_segments+temp_file`, eliminating disk I/O wear and preventing Nginx from serving partially written `.m4s` or `.m3u8` files.
4. **End-to-End Liveness Probes (`/healthz`):**
   - Verifies four independent invariants: (a) Kinesis consumer loop heartbeat freshness, (b) Logstalgia PID alive, (c) FFmpeg PID alive, and (d) newest HLS manifest/segment mtime `< 5 s` (catching frozen OpenGL or encoder deadlocks immediately).

---

## 6. Traffic Visibility, Wire Safety & Infrastructure Security Controls

Because `logstalgia-server` is a **university teaching project and live classroom demonstration**, the default configuration is **`PRIVACY_MASKING=none`** (full unmasked client hostnames/IPs, destination/virtual hosts, paths, query strings, referrers, user agents, and HTTP metadata passthrough, with Logstalgia `-x` preventing upstream hostname masking). Optional strict masking (`PRIVACY_MASKING=strict`, `IP_PRIVACY_MODE=subnet|hmac-pseudonym`, `SANITIZE_STRIP_QUERY=true`) remains available via explicit opt-in configuration.

| Control Area | Enforcement |
| --- | --- |
| Full classroom traffic visibility (default) | `PRIVACY_MASKING=none`, `IP_PRIVACY_MODE=full`, `SANITIZE_STRIP_QUERY=false`; Logstalgia displays unmasked `clientHostname` (falling back to unmasked IPv4/IPv6), full path+query, and `virtual_host` (`httpHost ?? destinationHostname`). |
| Optional privacy redaction (opt-in) | Setting `PRIVACY_MASKING=strict` enables `/24` IPv4 & `/48` IPv6 subnet masking (or `hmac-pseudonym`), strips query values / query strings, and drops sensitive headers (`Authorization`, `Cookie`, tokens, JWTs). |
| Delimiter / control-character wire safety | Always active regardless of `PRIVACY_MASKING`: `sanitizer.ts` strips `\r`, `\n`, control chars (`0x00–0x1F`, `0x7F`), replaces `|` with `_`, and normalizes non-ASCII bytes so Logstalgia's 11-column pipe parser cannot be broken. |
| AWS credential & repo hygiene | EC2 IAM Instance Profile with IMDSv2 enforced (`HttpTokens=required`, hop limit `1`), least-privilege read-only IAM policy scoped strictly to `arn:aws:kinesis:us-east-1:101845606311:stream/logstalgia`. Zero AWS keys, `.env` secrets, or SSH keys in git or browser bundles. |
| Internal API exposure | Node.js telemetry/health server binds strictly to `127.0.0.1:3080`; only Nginx ports `80`/`443` and admin-CIDR SSH `22` are exposed on the EC2 Security Group. |
| Unprivileged OS execution | Dedicated `logstalgia` system user (no login shell, no sudo) with systemd hardening (`NoNewPrivileges=true`, `PrivateTmp=true`, `ProtectSystem=strict`). |
