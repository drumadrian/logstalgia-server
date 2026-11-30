# Security Architecture, Threat Model & AWS Cost Analysis

---

## 1. Threat Model & Mitigations

| Asset / Surface | Threat | Mitigation Implemented |
| --- | --- | --- |
| **AWS IAM Credentials** | Static key leakage from disk/git or SSRF credential theft via IMDSv1 | Zero static AWS keys on EC2 or in git; EC2 **IAM Instance Profile** with **IMDSv2 strictly required** (`HttpTokens=required`, `HttpPutResponseHopLimit=1`). Policy scoped strictly to `arn:aws:kinesis:us-east-1:101845606311:stream/logstalgia` read-only actions (`DescribeStream`, `DescribeStreamSummary`, `ListShards`, `GetShardIterator`, `GetRecords`). Zero permissions on `afterburner-cloudfront-rt-logs` or any other AWS service. |
| **Browser / XSS Surface** | Malicious HTTP paths, hostnames, query strings, or user agents in live logs executing JS in viewer browsers | Zero `innerHTML` sinks in `src/web/app.ts` (strictly `document.createElement` + `textContent`). Enforced `Content-Security-Policy` (`default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, and zero third-party CDNs (`hls.min.js` served locally). |
| **Logstalgia Wire Parser** | Delimiter injection (`|`), newline injection (`\r`/`\n`), or non-ASCII bytes corrupting Logstalgia `CustomAccessLog` | Always-on wire sanitization in `src/schema/sanitizer.ts` neutralizes `|`, control chars (`0x00–0x1F`, `0x7F`), and high-bit bytes regardless of `PRIVACY_MASKING`. |
| **Administrative SSH** | Brute-force SSH scanning from the public internet | TCP `22` in `logstalgia-server-sg` is restricted strictly to a single `/32` admin CIDR; `provision-ec2-template.sh` refuses `0.0.0.0/0` or `::/0`. |
| **Internal APIs & X11** | Unauthorized remote access to `/metrics` or virtual display `:99` | Node.js binds strictly to `127.0.0.1:3080` (never opened in SG), Nginx returns `403` on `/metrics` externally, and `Xvfb :99` runs with `-nolisten tcp` inside a private systemd `/tmp` namespace shared only via `JoinsNamespaceOf=`. |
| **Host Privilege Escalation** | Compromise of Node.js, Logstalgia, or FFmpeg modifying OS files | Dedicated unprivileged system account `logstalgia` (`/usr/sbin/nologin`, zero `sudo`), `NoNewPrivileges=true`, `PrivateTmp=true`, `ProtectSystem=strict`, `ProtectHome=true`, `MemoryMax=4G`, and explicit `ReadWritePaths`. |
| **DoS / Traffic Floods** | High-rate HTTP bursts exhausting Node.js RAM or stalling Kinesis | Bounded $O(1)$ circular `stdin` queue (`maxQueueSize = 4096`) sheds excess visual lines without blocking Kinesis checkpoints or blowing heap; `TimeBucketRingWindow` expires buckets in $O(1)$; Nginx serves static HLS from RAM (`/dev/shm`, ~20 MB) to decouple viewer count from encoding CPU. |

---

## 2. Classroom Visibility Default vs. Opt-In Privacy Redaction

| Mode | Configuration | Behavior | Recommended Use Case |
| --- | --- | --- | --- |
| **Classroom Visibility (Default)** | `PRIVACY_MASKING=none`, `IP_PRIVACY_MODE=full`, `SANITIZE_STRIP_QUERY=false` | Displays full unmasked `clientHostname` (falling back to full unmasked IPv4/IPv6), destination/virtual host (`httpHost`), full URL paths + query strings, referrers, user agents, and HTTP metadata (Logstalgia `-x` prevents upstream masking). Wire-format safety (`|`, `\r`, `\n`) remains strictly enforced. | University teaching demos, MA 553 classroom presentations, synthetic/lab traffic streams. |
| **Strict Privacy Redaction (Opt-In)** | `PRIVACY_MASKING=strict` (defaults to `IP_PRIVACY_MODE=subnet`, `SANITIZE_STRIP_QUERY=true`; or `IP_PRIVACY_MODE=hmac-pseudonym` + `IP_HMAC_SECRET`) | Masks IPv4 to `/24` and IPv6 to `/48` (or keyed HMAC-SHA256 `anon-<12hex>`), strips query strings/values, strips referrer queries/credentials, and drops `Authorization`, `Cookie`, token, secret, and JWT metadata keys. | Public deployment ingesting real third-party end-user traffic containing sensitive tokens or PII. |

To switch on EC2, set `PRIVACY_MASKING=strict` in `/etc/logstalgia-server/env` and run `sudo systemctl restart logstalgia-ingest.service`.

---

## 3. Infrastructure Audit Commands (On EC2)

```bash
# 1. Confirm IMDSv1 is blocked (MUST print 401)
curl -s -o /dev/null -w "IMDSv1 HTTP status: %{http_code}\n" http://169.254.169.254/latest/meta-data/

# 2. Confirm only Nginx (80/443), SSH (22), and loopback Node (127.0.0.1:3080) listen
sudo ss -tulpn

# 3. Confirm zero static AWS credential files exist on disk
ls -la /home/ubuntu/.aws /var/lib/logstalgia-server/.aws /opt/logstalgia-server/.env 2>&1 || true

# 4. Confirm /metrics is blocked externally (403) and accessible on loopback (200)
curl -s -o /dev/null -w "External /metrics: %{http_code}\n" https://logstalgia.adriandrummond.com/metrics
curl -s -o /dev/null -w "Loopback /metrics: %{http_code}\n" http://127.0.0.1:3080/metrics
```

---

## 4. Estimated AWS Cost Breakdown (`us-east-1`, On-Demand)

All costs below are for the isolated `logstalgia-server` footprint only. High-rate synthetic benchmarks (10–10,000 req/s) run locally against `MockKinesisStream` (`$0.00` Kinesis write/read cost).

| AWS Resource | Specification | Hourly Rate (USD) | Daily (24h) | 30-Day (730h) |
| --- | --- | :---: | :---: | :---: |
| **EC2 Compute** | `c7i.xlarge` (4 vCPU AVX-512, 8 GiB RAM, Ubuntu 24.04) | `$0.1785` | `$4.28` | `$130.31` |
| **EBS Root Volume** | `30 GiB gp3` encrypted (`$0.08/GB-mo`) | `$0.0033` | `$0.08` | `$2.40` |
| **Elastic IP (Public IPv4)** | 1 allocated IPv4 (`$0.005/hr`) | `$0.0050` | `$0.12` | `$3.65` |
| **Kinesis Data Stream** | `logstalgia` (`PROVISIONED`, 1 shard, 24h retention, `$0.015/shard-hr`) | `$0.0150` | `$0.36` | `$10.95` |
| **Route 53 Record** | 1 additive `A` record inside existing `adriandrummond.com` zone | `$0.0000` | `$0.00` | `$0.00` |
| **Let's Encrypt TLS** | Certbot ACME certificate | `$0.0000` | `$0.00` | `$0.00` |
| **Total (24/7 Running)** | **All active components (excluding minor egress data transfer)** | **`$0.2018`** | **`$4.84`** | **`$147.31`** |

### Cost Control Tip (Stopping EC2 Outside Demos & Benchmarks)
- Because `c7i.xlarge` compute accounts for **88.5%** of total cost (`$0.1785/hr`), stopping the EC2 instance when not actively presenting or running Phase 6 benchmarks reduces ongoing standing cost to **`~$0.56/day` (`~$17.00/month`)** (30 GB EBS `$2.40/mo` + retained EIP `$3.65/mo` + 1-shard Kinesis `$10.95/mo`).
- When restarted, the Elastic IP remains attached (`logstalgia.adriandrummond.com` stays valid without DNS updates), `/etc/tmpfiles.d/logstalgia-hls.conf` recreates `/dev/shm/logstalgia-hls`, and `systemd` resumes `logstalgia-xvfb`, `logstalgia-ingest`, and `nginx` automatically.
- Outbound Internet data transfer from EC2 is billed at `$0.09/GB` after the monthly AWS free tier (`100 GB/month` free aggregated across regions); a single 2.5 Mbps viewer consumes ~`1.125 GB/hour`, so typical classroom demos remain well within the `100 GB/month` free transfer allowance.
