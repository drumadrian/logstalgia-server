# logstalgia-server

[![CI](https://github.com/drumadrian/logstalgia-server/actions/workflows/ci.yml/badge.svg)](https://github.com/drumadrian/logstalgia-server/actions/workflows/ci.yml)
[![Node.js 22 LTS](https://img.shields.io/badge/Node.js-22%20LTS-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![YouTube Demo Playlist](https://img.shields.io/badge/YouTube-Live%20Demo%20Playlist-FF0000?logo=youtube&logoColor=white)](https://youtube.com/playlist?list=PLX6sen8jMcfCLwqvD1CXfa9zWYkHogF6I&si=_vObQva7pCD4x15h)

Open-source, real-time HTTP traffic visualization server powered by **Logstalgia**, **Amazon Kinesis Data Streams**, **FFmpeg (CMAF/fMP4 HLS)**, and **Node.js 22 LTS / TypeScript** on **AWS EC2 (Ubuntu 24.04 LTS)**.

Developed as an isolated production web service (`https://logstalgia.adriandrummond.com`) and high-performance scientific computing research platform for **MA 553 (Embry-Riddle Aeronautical University)**.

---

## Demo Videos & Screenshots

[![Watch the Live Demo Playlist on YouTube](docs/media/youtube-demo-thumb.jpg)](https://youtube.com/playlist?list=PLX6sen8jMcfCLwqvD1CXfa9zWYkHogF6I&si=_vObQva7pCD4x15h)

[![Watch on YouTube](https://img.shields.io/badge/Watch%20on%20YouTube-Logstalgia%20Server%20Demo%20Playlist-FF0000?style=for-the-badge&logo=youtube&logoColor=white)](https://youtube.com/playlist?list=PLX6sen8jMcfCLwqvD1CXfa9zWYkHogF6I&si=_vObQva7pCD4x15h)  
Direct link: https://youtube.com/playlist?list=PLX6sen8jMcfCLwqvD1CXfa9zWYkHogF6I&si=_vObQva7pCD4x15h

| Phase 4 — Unmasked Classroom Hostnames (`PRIVACY_MASKING=none`) | Phase 4 — Live Responsive Dark-Theme Web App & 60s DVR HUD |
| --- | --- |
| ![Phase 4 unmasked university hostnames rendered in Logstalgia](docs/media/logstalgia-unmasked-phase4.png) | ![Phase 4 live web app playing CMAF/fMP4 HLS with HUD and 60s DVR controls](docs/media/webapp-live-hud.png) |
| Active Phase 4 end-to-end capture (`00:16:42`, 1,610 requests) showing full unmasked `*.erau.edu` and `*.campus.local` hostnames, IPv4 fallback, and full query strings rendered cleanly via `-x`. | Minimalist dark-obsidian TypeScript SPA (`http://127.0.0.1:3080/`) playing live 720p30 CMAF/fMP4 HLS via local `hls.js` (native HLS on Safari) with 2.6 s live-edge latency, 65 s rolling DVR replay controls, and SSE telemetry. |
| **Phase 2 PoC — Steady-State `/24` Capture (`21:31:25`)** | **Phase 2 PoC — High-Intensity `/api/v1/*` Burst (`21:32:29`)** |
| ![Phase 2 steady-state synthetic traffic capture](docs/media/logstalgia1.jpg) | ![Phase 2 high-intensity API burst capture](docs/media/logstalgia2.jpg) |
| Phase 2 PoC baseline capture (`21:31:25`, 1,241 requests across `/assets/*`, `/api/v1/*`, `/hls/*`, and `/login`) verifying initial `-x` `/24` subnet formatting and 1.000x real-time `-re` pacing. | Phase 2 PoC high-intensity `/api/v1/*` burst capture (`21:32:29`, 670 requests) illustrating concurrent `200`/`304`/`429`/`500`/`503` response dynamics prior to switching to Phase 3–4 unmasked classroom hostnames. |

---

## Architecture Overview

A single shared headless rendering and video encoding pipeline serves all concurrent browser and mobile viewers independently, preserving every ingested HTTP record for accurate rolling metrics while keeping heavy video encoding outside the Node.js event loop.

```text
+-----------------------+     +----------------------------------------------+
|  Amazon Kinesis       |     |  Node.js 22 / TypeScript Ingestion Service   |
|  Data Stream          |---->|  - Paginated ListShards + per-shard polling  |
|  (logstalgia)         |     |  - Atomic local checkpoint store             |
+-----------------------+     |  - Pluggable parsers (JSON / CF-TSV / CLF)   |
                              |  - Wire-safe formatter (PRIVACY_MASKING=none)|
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
                              |  - C++ Logstalgia (-x --no-vsync --sync)     |
                              |  - FFmpeg libx264 (720p30, 1s closed GOPs)   |
                              |  - CMAF/fMP4 HLS -> /dev/shm/logstalgia-hls  |
                              |    (65s rolling RAM DVR buffer, ~20 MB RAM)  |
                              +----------------------+-----------------------+
                                                     |
                                                     v
                              +----------------------------------------------+
                              |  Nginx + Let's Encrypt HTTPS (Port 443)      |
                              |  - Static SPA (vanilla TS + CSS + local hls) |
                              |  - Native iOS/macOS Safari HLS + 60s DVR     |
                              |  - SSE telemetry proxy (/api/telemetry/*)    |
                              +----------------------------------------------+
```

---

## Technology Stack & Guardrails

- **Ingestion, API & Web UI:** Node.js 22 LTS, strict TypeScript, vanilla HTML/CSS/TypeScript SPA (locally bundled `hls.js` for non-Safari browsers, native `<video>` HLS on Safari — zero third-party CDNs).
- **Native Visualization & High-Performance Compute:** C++ (`acaudwell/Logstalgia` v1.1.5 + optional isolated C++ patches and N-API benchmark addon).
- **Video Encoding & Streaming:** FFmpeg (`libx264`, CMAF/fMP4 HLS in `/dev/shm`), Nginx, Certbot.
- **Scientific Analysis & Paper:** Python 3 (strictly post-hoc benchmark analysis, Matplotlib figures, LaTeX tables) and `pdflatex` (`report/`).
- **Minimal Stack:** No databases, Redis, Kafka, OpenSearch, Docker, Kubernetes, heavy frontend frameworks, or Rust.
- **Strict Isolation:** Deployed on its own EC2 instance, IAM role/instance profile, Security Group, and additive Route 53 `A` record (`logstalgia.adriandrummond.com`).

---

## Quickstart (Local End-to-End Pipeline)

### Prerequisites
- **Node.js 22 LTS** (`node -v` >= `22.0.0`) and **npm**
- **FFmpeg** (`ffmpeg -version`) and native Logstalgia build dependencies (see [docs/logstalgia-research.md](docs/logstalgia-research.md))

### Setup, Build & Run Locally

```bash
git clone https://github.com/drumadrian/logstalgia-server.git
cd logstalgia-server
cp .env.example .env
npm install
npm run check

# Build pinned upstream acaudwell/Logstalgia v1.1.5 into gitignored native/build/baseline/
./native/build-logstalgia.sh baseline

# Launch full local end-to-end pipeline (MockKinesis -> Window -> Logstalgia -> FFmpeg -> Web App)
# Open http://127.0.0.1:3080/ in your browser
./scripts/run-pipeline-local.sh
```

You can also run the standalone Phase 2 Experiment A capture benchmark:

```bash
./scripts/experiment-a-capture.sh --mode paced-re --active-sec 30 --idle-sec 30 --rate 100
```

`npm run check` runs ESLint (`npm run lint`), TypeScript strict typechecking for server + web (`npm run typecheck`), Node's native test runner (`npm test`), and the full production build (`npm run build`, including local `dist/web/vendor/hls.min.js`).

---

## Project Roadmap & Status

| Phase | Scope | Status |
| --- | --- | --- |
| **Phase 1** | Repository skeleton, upstream Logstalgia source research, architecture docs, typed config, canonical schema, pluggable parsers, sanitizer, unit tests | **Complete** |
| **Phase 2** | Native Logstalgia reproducible builder (`v1.1.5`), synthetic traffic generator, 60s active/idle Experiment A (`--output-ppm-stream` + `-re` pacing) & `ffprobe` CMAF/HLS verification | **Complete** (Linux `Xvfb` Exp. B deferred to Phase 5 EC2) |
| **Phase 3** | Kinesis shard manager, atomic checkpoint store, consumer + deterministic mock stream, 60s rolling-window algorithms (`TimeBucketRing`, `MinHeap`, `NaiveArray`), zero-masking classroom visibility default, and verified `logstalgia` stream ARN | **Complete** |
| **Phase 4** | Managed Logstalgia/FFmpeg CMAF-HLS bridge with bounded overload shedding, 4-probe `/healthz`, `/metrics`, SSE telemetry, responsive dark-theme SPA with local `hls.js` + 60s DVR replay, local end-to-end active+60s idle verification, and README media showcase | **Complete** |
| **Phase 5** | Approval-gated AWS EC2 deployment (`c7i.xlarge`), least-privilege IAM (IMDSv2), two-stage Nginx + Certbot HTTPS, hardened systemd units, Linux Experiment A vs. B (`xvfb-x11grab` selected), live Kinesis & reboot verification | **Complete** (Live at `https://logstalgia.adriandrummond.com`) |
| **Phase 6** | MA 553 HPC profiling & multi-trial benchmarks (10–10,000 req/s), compiler flags (`-O2`, `-O3 -march=native`, LTO, PGO), threading & Amdahl's Law analysis | Planned |
| **Phase 7** | 20-section MA 553 LaTeX research report (`report/main.tex`), figures, tables, and open-source reproducibility audit | Planned |

---

## Documentation

- [System Architecture](docs/architecture.md) — 4-layer design, dedicated Kinesis stream details, event ordering, late-arrival & backpressure policy, traffic visibility & security controls, and isolation contract.
- [Upstream Logstalgia Research](docs/logstalgia-research.md) — Source-verified analysis of `acaudwell/Logstalgia` v1.1.5 (`823a1a4`) and `acaudwell/Core` (`f7fa400`), license obligations, custom format regex, non-blocking `stdin`, and Phase 2 Experiment A empirical results.
- [EC2 Deployment Guide](docs/deployment-ec2.md) — Reproducible Ubuntu 24.04 LTS deployment walkthrough, quantitative EC2 sizing comparison (`c7i.large` through `c7g.xlarge`), two-stage Nginx/Certbot TLS setup, and Linux headless benchmarking.
- [Operations Runbook](docs/operations-runbook.md) — systemd lifecycle, `journalctl` diagnostics, `/etc/logstalgia-server/env` thread partitioning, updates/rollbacks, SSH `/32` CIDR updates, and troubleshooting.
- [Security & Cost Analysis](docs/security-and-cost.md) — Threat model, classroom zero-masking vs. opt-in strict redaction, IMDSv2 & loopback audit checks, and itemized AWS hourly/monthly cost table.

---

## Traffic Visibility, Security & Cost Notice

- **Classroom Visibility Default (`PRIVACY_MASKING=none`):** Designed for university teaching and live classroom demonstrations, the pipeline defaults to zero privacy masking: Logstalgia (`-x`) displays full unmasked client hostnames (falling back to full unmasked IPv4/IPv6), destination/virtual host (`httpHost` / `destinationHostname`), full URL paths and query strings, referrers, user agents, and HTTP metadata while strictly neutralizing wire delimiters (`|`, `\r`, `\n`). Optional privacy redaction (`PRIVACY_MASKING=strict`, `/24` & `/48` subnet masking or `hmac-pseudonym`, query/header stripping) remains available via explicit opt-in.
- **Zero Browser Credentials & Dedicated Kinesis Stream:** Browsers connect strictly to HTTPS on Nginx; AWS IAM credentials never leave EC2 IMDSv2. Dedicated stream ARN: `arn:aws:kinesis:us-east-1:101845606311:stream/logstalgia` (`PROVISIONED`, 1 shard, 24h retention, ~$0.36/day).
- **Cost Discipline:** High-rate load testing (10–10,000 req/s) and all automated CI/unit/integration tests run exclusively against `src/kinesis/mock-stream.ts`—never against live AWS Kinesis shards.

## License

`logstalgia-server` is licensed under the [MIT License](LICENSE). Upstream `acaudwell/Logstalgia` is licensed under **GPL-3.0-or-later** and is invoked as a separate process; see [LICENSE](LICENSE) for full third-party attribution and GPLv3 compliance notes.
