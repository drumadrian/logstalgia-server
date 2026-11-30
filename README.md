# logstalgia-server

Open-source, real-time HTTP traffic visualization server powered by **Logstalgia**, **Amazon Kinesis Data Streams**, **FFmpeg (CMAF/HLS)**, and **Node.js 22 LTS / TypeScript** on **AWS EC2 (Ubuntu 24.04 LTS)**.

Developed as an isolated production web service (`https://logstalgia.adriandrummond.com`) and high-performance scientific computing research platform for **MA 553 (Embry-Riddle Aeronautical University)**.

---

## Architecture Overview

A single shared headless rendering and video encoding pipeline serves all concurrent browser and mobile viewers independently, preserving every ingested HTTP record for accurate rolling metrics while keeping heavy video encoding outside the Node.js event loop.

```text
+-----------------------+     +----------------------------------------------+
|  Amazon Kinesis       |     |  Node.js 22 / TypeScript Ingestion Service   |
|  Data Stream          |---->|  - Paginated ListShards + per-shard polling  |
|  (logstalgia)         |     |  - Atomic local checkpoint store             |
+-----------------------+     |  - Pluggable parsers (JSON / CF-TSV / CLF)   |
                              |  - PII/secret redaction & IP privacy modes   |
                              |  - 60-Second Rolling Event Window + Dedup    |
                              |  - Local HTTP/SSE server (127.0.0.1:3080)    |
                              +----------------------+-----------------------+
                                                     |
                                                     | pipe-delimited custom log
                                                     | (1 line per live event,
                                                     |  non-blocking bounded bridge)
                                                     v
                              +----------------------------------------------+
                              |  Single Shared Headless Renderer & Encoder   |
                              |  - C++ Logstalgia (OpenGL / Mesa llvmpipe)   |
                              |  - FFmpeg libx264 (720p30, 1s closed GOPs)   |
                              |  - CMAF/fMP4 HLS -> /dev/shm/logstalgia-hls  |
                              |    (65s rolling RAM DVR buffer, ~20 MB RAM)  |
                              +----------------------+-----------------------+
                                                     |
                                                     v
                              +----------------------------------------------+
                              |  Nginx + Let's Encrypt HTTPS (Port 443)      |
                              |  - Static SPA (vanilla TS + CSS + hls.js)    |
                              |  - Native iOS/macOS Safari HLS + 60s DVR     |
                              |  - SSE telemetry proxy (/api/telemetry/*)    |
                              +----------------------------------------------+
```

---

## Technology Stack & Guardrails

- **Ingestion, API & Web UI:** Node.js 22 LTS, strict TypeScript, vanilla HTML/CSS/TypeScript SPA (`hls.js` for non-Safari browsers, native `<video>` HLS on Safari).
- **Native Visualization & High-Performance Compute:** C++ (`acaudwell/Logstalgia` v1.1.5 + optional isolated C++ patches and N-API benchmark addon).
- **Video Encoding & Streaming:** FFmpeg (`libx264`, CMAF/fMP4 HLS in `/dev/shm`), Nginx, Certbot.
- **Scientific Analysis & Paper:** Python 3 (strictly post-hoc benchmark analysis, Matplotlib figures, LaTeX tables) and `pdflatex` (`report/`).
- **Minimal Stack:** No databases, Redis, Kafka, OpenSearch, Docker, Kubernetes, heavy frontend frameworks, or Rust.
- **Strict Isolation:** Deployed on its own EC2 instance, IAM role/instance profile, Security Group, and additive Route 53 `A` record (`logstalgia.adriandrummond.com`).

---

## Quickstart (Local Development — Phase 1)

### Prerequisites
- **Node.js 22 LTS** (`node -v` >= `22.0.0`)
- **npm** (`npm -v`)

### Setup & Verification

```bash
git clone https://github.com/drumadrian/logstalgia-server.git
cd logstalgia-server
cp .env.example .env
npm install
npm run check
```

`npm run check` runs ESLint (`npm run lint`), TypeScript strict typechecking (`npm run typecheck`), Node's native test runner (`npm test`), and the production TypeScript build (`npm run build`).

### Native Logstalgia Build & Local Capture Proof of Concept (Phase 2)

```bash
# Build pinned upstream acaudwell/Logstalgia v1.1.5 into gitignored native/build/baseline/
./native/build-logstalgia.sh baseline

# Run reproducible 60s (30s active @ 100 req/s + 30s idle @ 0 req/s) CMAF/fMP4 HLS capture test
./scripts/experiment-a-capture.sh --mode paced-re --active-sec 30 --idle-sec 30 --rate 100
```

---

## Project Roadmap & Status

| Phase | Scope | Status |
| --- | --- | --- |
| **Phase 1** | Repository skeleton, upstream Logstalgia source research, architecture docs, typed config, canonical schema, pluggable parsers, PII sanitizer, unit tests | **Complete** |
| **Phase 2** | Native Logstalgia reproducible builder (`v1.1.5`), synthetic traffic generator, 60s active/idle Experiment A (`--output-ppm-stream` + `-re` pacing) & `ffprobe` CMAF/HLS verification | **Complete** (Linux `Xvfb` Exp. B deferred to Phase 5 EC2) |
| **Phase 3** | Kinesis shard manager, atomic checkpoint store, consumer + deterministic mock stream, 60s rolling-window algorithms (`TimeBucketRing`, `MinHeap`, `NaiveArray`), zero-masking classroom visibility default, and verified `logstalgia` stream ARN | **Complete** |
| **Phase 4** | Managed Logstalgia/FFmpeg CMAF-HLS pipeline, `/healthz`, `/metrics`, SSE telemetry, responsive dark-theme SPA with 60s DVR replay | Planned |
| **Phase 5** | Approval-gated AWS EC2 deployment, least-privilege IAM (IMDSv2), systemd hardening, Nginx, Route 53, Certbot HTTPS | Planned |
| **Phase 6** | MA 553 HPC profiling & multi-trial benchmarks (10–10,000 req/s), compiler flags (`-O2`, `-O3 -march=native`, LTO, PGO), threading & Amdahl's Law analysis | Planned |
| **Phase 7** | 20-section MA 553 LaTeX research report (`report/main.tex`), figures, tables, and open-source reproducibility audit | Planned |

---

## Documentation

- [System Architecture](docs/architecture.md) — 4-layer design, event ordering, late-arrival & backpressure policy, privacy controls, and isolation contract.
- [Upstream Logstalgia Research](docs/logstalgia-research.md) — Source-verified analysis of `acaudwell/Logstalgia` v1.1.5 (`823a1a4`) and `acaudwell/Core` (`f7fa400`), license obligations, custom format regex, non-blocking `stdin`, and PPM vs `Xvfb` timing mechanics.

---

## Traffic Visibility, Security & Cost Notice

- **Classroom Visibility Default (`PRIVACY_MASKING=none`):** Designed for university teaching and live classroom demonstrations, the pipeline defaults to zero privacy masking: Logstalgia (`-x`) displays full unmasked client hostnames (falling back to full unmasked IPv4/IPv6), destination/virtual host (`httpHost` / `destinationHostname`), full URL paths and query strings, referrers, user agents, and HTTP metadata while strictly neutralizing wire delimiters (`|`, `\r`, `\n`). Optional privacy redaction (`PRIVACY_MASKING=strict`, `/24` & `/48` subnet masking or `hmac-pseudonym`, query/header stripping) remains available via explicit opt-in.
- **Zero Browser Credentials & Dedicated Kinesis Stream:** Browsers connect strictly to HTTPS on Nginx; AWS IAM credentials never leave EC2 IMDSv2. Dedicated stream ARN: `arn:aws:kinesis:us-east-1:101845606311:stream/logstalgia` (`PROVISIONED`, 1 shard, 24h retention, ~$0.36/day).
- **Cost Discipline:** High-rate load testing (10–10,000 req/s) and all automated CI/unit/integration tests run exclusively against `src/kinesis/mock-stream.ts`—never against live AWS Kinesis shards.

## License

`logstalgia-server` is licensed under the [MIT License](LICENSE). Upstream `acaudwell/Logstalgia` is licensed under **GPL-3.0-or-later** and is invoked as a separate process; see [LICENSE](LICENSE) for full third-party attribution and GPLv3 compliance notes.
