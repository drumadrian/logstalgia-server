# AWS EC2 Deployment Guide — `logstalgia-server`

This guide provides a reproducible, isolated deployment procedure for running `logstalgia-server` on **Ubuntu Server 24.04 LTS** in **`us-east-1`** with least-privilege IAM (IMDSv2), hardened systemd units, RAM-backed CMAF/fMP4 HLS (`/dev/shm/logstalgia-hls`), and Let's Encrypt HTTPS via Nginx.

---

## 1. EC2 Instance Sizing & Quantitative Comparison (`us-east-1`)

Real-time headless Logstalgia rendering (Mesa `llvmpipe` LLVM software rasterizer) plus continuous `libx264` 720p30 video encoding requires **sustained, non-burstable CPU throughput** and wide SIMD vector lanes (AVX-512 or NEON). Burstable `t3`/`t4g` instances exhaust CPU credits during continuous video encoding and are therefore excluded.

### Compute-Optimized Instance Matrix (`us-east-1`, On-Demand Linux)

| Instance Type | vCPUs | RAM (GiB) | Processor & SIMD ISA | Sustained CPU | Hourly (USD) | Daily (24h) | 30-Day (730h) | Evaluation Notes |
| --- | :---: | :---: | --- | :---: | :---: | :---: | :---: | --- |
| `c7i.large` | 2 | 4 | 4th Gen Intel Xeon (Sapphire Rapids, **AVX-512**) | Non-burstable | `$0.0893` | `$2.14` | `$65.19` | Tight CPU headroom when `llvmpipe` + `libx264` + Node.js compete on 2 vCPUs during bursts; no room for 4-thread Amdahl scaling (`p=1,2,4`). |
| **`c7i.xlarge` (Selected)** | **4** | **8** | **4th Gen Intel Xeon (Sapphire Rapids, AVX-512)** | **Non-burstable** | **`$0.1785`** | **`$4.28`** | **`$130.31`** | **Recommended balance:** clean 2-thread `LP_NUM_THREADS` + 2-thread `FFMPEG_THREADS` CPU partitioning, AVX-512 accelerates both `llvmpipe` and `libx264`, and supports $p \in \{1,2,4\}$ scaling benchmarks for MA 553. |
| `c7i.2xlarge` | 8 | 16 | 4th Gen Intel Xeon (Sapphire Rapids, **AVX-512**) | Non-burstable | `$0.3570` | `$8.57` | `$260.61` | Optional temporary upgrade for Phase 6 $p=8$ scaling or 1080p30 evaluation; 2x baseline cost. |
| `c7a.xlarge` | 4 | 8 | 4th Gen AMD EPYC (Genoa, **AVX-512**) | Non-burstable | `$0.2053` | `$4.93` | `$149.87` | Comparable x86_64 AVX-512 performance, ~15% higher hourly rate than `c7i.xlarge`. |
| `c7g.xlarge` | 4 | 8 | AWS Graviton3 (**ARM64 NEON / 256-bit SVE**) | Non-burstable | `$0.1450` | `$3.48` | `$105.85` | Lowest 4-vCPU cost; requires ARM64 Ubuntu AMI and benchmarking LLVM `llvmpipe` NEON vs. Intel AVX-512 codegen. |

### Storage, Network & GPU Policy
- **Root Disk:** `30 GiB` encrypted `gp3` EBS (`3,000 IOPS`, `125 MB/s` baseline, `DeleteOnTermination=true`) $\approx$ **`$2.40/month`** (`$0.08/GB-mo`). Sufficient for Ubuntu 24.04, build toolchains (`g++`, Boost, SDL2, Mesa), compiled Logstalgia variants (`baseline`, `native`, `lto`, `pgo`), Node.js, and benchmark logs.
- **Video Segment Buffer:** `/dev/shm/logstalgia-hls` (RAM `tmpfs`, ~20 MB for 65 × 1s CMAF/fMP4 segments) — **zero EBS write wear**.
- **Elastic IP:** 1 dedicated public IPv4 (`$0.005/hr` $\approx$ `$3.65/month`).
- **CPU-First Policy:** GPU instances (e.g., `g4dn.xlarge`, ~$0.526/hr) are **not** provisioned unless Phase 5 Step 2 Linux benchmarks prove CPU Mesa `llvmpipe` on `c7i.xlarge` cannot sustain 720p30.

---

## 2. Service Unit Architecture Justification

Under `deploy/systemd/`, the service is split cleanly into two cooperating units:

1. **`logstalgia-xvfb.service`:** Manages the persistent virtual framebuffer (`Xvfb :99 -screen 0 1280x720x24 -ac -nolisten tcp -noreset`) under unprivileged user `logstalgia` with `PrivateTmp=true`.
2. **`logstalgia-ingest.service`:** Depends on `logstalgia-xvfb.service` (`Requires=` + `After=`) and shares its private `/tmp/.X11-unix/X99` socket safely via **`JoinsNamespaceOf=logstalgia-xvfb.service`**. It runs Node.js (`dist/server/index.js`), which supervises the Kinesis consumer, 60s rolling window, local HTTP/SSE server (`127.0.0.1:3080`), and child Logstalgia/FFmpeg processes.

**Why this split?**
- Keeping `Xvfb :99` independent lets `logstalgia-ingest.service` restart rapidly on code deployments or config tweaks without tearing down the virtual X11 display.
- Both Linux capture modes — **Experiment A (`CAPTURE_MODE=ppm-direct` on `DISPLAY=:99`)** and **Experiment B (`CAPTURE_MODE=xvfb-x11grab` on `:99.0`)** — work out of the box via a one-line change in `/etc/logstalgia-server/env`, alongside `LP_NUM_THREADS` and `FFMPEG_THREADS` for Phase 6 CPU partitioning.

---

## 3. Step-by-Step Reproducible Deployment

### Prerequisites
- AWS CLI v2 authenticated to the target AWS account (`us-east-1`).
- Dedicated Amazon Kinesis Data Stream `logstalgia` (`PROVISIONED`, 1 shard, 24h retention) already active.
- Route 53 Hosted Zone ID for your domain (e.g., `adriandrummond.com`).
- Your current single-host administrative IPv4 CIDR (`<ADMIN_SSH_CIDR>`, e.g., `curl -fsS https://checkip.amazonaws.com` + `/32`).

### Step 1 — Dry-Run Preview of AWS Provisioning (Zero Changes)
```bash
./deploy/aws/provision-ec2-template.sh \
  --instance-type c7i.xlarge \
  --admin-ssh-cidr <ADMIN_SSH_CIDR> \
  --hosted-zone-id <ROUTE53_HOSTED_ZONE_ID> \
  --key-name <EC2_KEY_NAME> \
  --certbot-email <CERTBOT_EMAIL>
```

Inspect every printed command carefully. Confirm:
- Standalone IAM Role (`logstalgia-server-ec2-role`) is scoped exclusively to your `logstalgia` stream ARN.
- Security Group (`logstalgia-server-sg`) restricts TCP `22` strictly to `<ADMIN_SSH_CIDR>` (`/32`).
- IMDSv2 is strictly required (`HttpTokens=required,HttpPutResponseHopLimit=1`).
- Route 53 only performs an additive `UPSERT` `A` record for `logstalgia.adriandrummond.com`.

### Step 2 — Apply Provisioning (Approval-Gated)
Add `--apply` (and optionally `--create-key-pair` to generate a dedicated ed25519 key in `~/.ssh/<EC2_KEY_NAME>.pem`):
```bash
./deploy/aws/provision-ec2-template.sh --apply \
  --instance-type c7i.xlarge \
  --admin-ssh-cidr <ADMIN_SSH_CIDR> \
  --hosted-zone-id <ROUTE53_HOSTED_ZONE_ID> \
  --key-name <EC2_KEY_NAME> \
  --certbot-email <CERTBOT_EMAIL>
```

### Step 3 — Verify DNS Propagation Before TLS Issuance
Wait until DNS resolves to your newly allocated Elastic IP:
```bash
dig +short logstalgia.adriandrummond.com
```

### Step 4 — Install Stack on EC2 (Idempotent Ubuntu 24.04 Installer)
SSH into the new instance as `ubuntu`:
```bash
ssh -i ~/.ssh/<EC2_KEY_NAME>.pem ubuntu@<ELASTIC_IP>

git clone https://github.com/drumadrian/logstalgia-server.git /tmp/logstalgia-src
sudo /tmp/logstalgia-src/deploy/systemd/logstalgia-install.sh
```

The installer:
1. Installs OpenGL/Mesa, SDL2, PCRE2, FreeType2, GLEW, GLM, Boost, Xvfb, FFmpeg, Nginx, Certbot, and Node.js 22 LTS.
2. Creates unprivileged system user `logstalgia` and `/etc/tmpfiles.d/logstalgia-hls.conf`.
3. Builds `dist/` (server + web SPA + local `hls.js`) and pinned `acaudwell/Logstalgia v1.1.5` under `/opt/logstalgia-server`.
4. Installs and runs `systemd-analyze verify` on `logstalgia-xvfb.service` and `logstalgia-ingest.service`.
5. Installs Stage 1 HTTP-only Nginx bootstrap (`deploy/nginx/logstalgia.adriandrummond.com.bootstrap.conf`) for ACME HTTP-01.

### Step 5 — Run Linux Experiment A vs. Experiment B Headless Capture Benchmark
Before locking production `CAPTURE_MODE`, benchmark both capture paths directly on the `c7i.xlarge` CPU:
```bash
sudo systemctl stop logstalgia-ingest.service
cd /opt/logstalgia-server
sudo -u logstalgia ./scripts/experiment-linux-capture.sh --mode ppm-re  --lp-threads 2 --ff-threads 2
sudo -u logstalgia ./scripts/experiment-linux-capture.sh --mode x11grab --lp-threads 2 --ff-threads 2
```

#### Empirical `c7i.xlarge` Results (`Intel Xeon Platinum 8488C`, AVX-512, Ubuntu 24.04 LTS, 30s active @ 100 req/s + 30s idle)

| Metric | Experiment A (`ppm-re`, `--output-ppm-stream -`) | Experiment B (`xvfb-x11grab`, `Xvfb :98`) |
| --- | :---: | :---: |
| **Active Pacing Ratio (30s @ 100 req/s)** | `0.5333×` (`16.0 s` encoded / `30.0 s` wall) | **`0.9667×`** (`29.0 s` / `30.0 s`) |
| **Idle Pacing Ratio (30s @ 0 req/s)** | `0.7996×` (`24.0 s` / `30.016 s`) | **`0.9995×`** (`30.0 s` / `30.016 s`) |
| **Max Idle Inter-Segment Gap** | `5.0 s` (violates `< 5s` HLS SLA) | **`1.0 s`** (exact 1s closed GOPs) |
| **Logstalgia Mean CPU (Active / Idle)** | `129.3%` / `172.7%` | **`115.8%` / `143.9%`** |
| **FFmpeg Mean CPU (Active / Idle)** | `34.7%` / `28.7%` | `41.1%` / `43.3%` |
| **Xvfb Mean CPU (Active / Idle)** | `1.9%` / `1.5%` | `3.3%` / `3.3%` |
| **Logstalgia Mean RSS (Active)** | `198.2 MB` | **`186.3 MB`** |

**Conclusion:** Unlike macOS Apple Silicon (where Metal hardware OpenGL allowed `ppm-re` to hold `0.9998×`), headless Linux Mesa `llvmpipe` software rendering is bottlenecked by `glReadPixels()` + `src/core/ppm.cpp:134–138` byte-by-byte vertical flipping and `82.9 MB/s` pipe IPC. Decoupling capture via **`CAPTURE_MODE=xvfb-x11grab`** eliminates that stall and holds exact real-time 30 fps (`0.9995×` idle, `1.0 s` max gap) at lower total CPU and RAM; `deploy/systemd/logstalgia-ingest.service` therefore defaults to `CAPTURE_MODE=xvfb-x11grab`.

> **Upstream Cold-Start Note (`src/settings.cpp:699`):** Upstream Logstalgia v1.1.5 calls blocking `std::cin.peek()` before `display.init()` and `StreamLog`'s `O_NONBLOCK` setup. `LogstalgiaBridge` writes a single blank newline (`"\n"`) on spawn so cold boots against an idle AWS Kinesis stream begin emitting live HLS segments within ~2 seconds without injecting synthetic requests.

### Step 6 — Issue Let's Encrypt Certificate & Activate Stage 2 HTTPS Nginx
Only AFTER `dig +short logstalgia.adriandrummond.com` matches the EC2 Elastic IP:
```bash
sudo certbot certonly --webroot \
  -w /var/www/certbot \
  -d logstalgia.adriandrummond.com \
  --email <CERTBOT_EMAIL> \
  --agree-tos --non-interactive

sudo cp /opt/logstalgia-server/deploy/nginx/logstalgia.adriandrummond.com.conf \
  /etc/nginx/sites-available/logstalgia.adriandrummond.com
sudo nginx -t && sudo systemctl reload nginx
sudo systemctl status certbot.timer
```

### Step 7 — Post-Deploy Verification Checklist
1. **IMDSv2 Enforcement Check:** Confirm IMDSv1 fails with `401`:
   `curl -s -o /dev/null -w "%{http_code}\n" http://169.254.169.254/latest/meta-data/` -> `401`.
2. **HTTPS, Security Headers & Health Probe:**
   `curl -fsSI https://logstalgia.adriandrummond.com/` and `curl -fsS https://logstalgia.adriandrummond.com/healthz`.
3. **Metrics Loopback Isolation:**
   `curl -s -o /dev/null -w "%{http_code}\n" https://logstalgia.adriandrummond.com/metrics` -> `403`, while `curl -fsS http://127.0.0.1:3080/metrics` -> `200`.
4. **Reboot Survival:** `sudo reboot`, wait 60s, reconnect, and verify `systemctl is-active logstalgia-xvfb logstalgia-ingest nginx` and `https://logstalgia.adriandrummond.com/healthz` return `healthy`.
5. **Client Playback:** Open `https://logstalgia.adriandrummond.com` in desktop Chrome/Safari and mobile iOS Safari / Android Chrome; confirm live playback, SSE telemetry updates, **Replay 60s**, **Return to Live**, and full-screen mode.
