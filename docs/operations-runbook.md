# Operations Runbook — `logstalgia-server`

Day-2 operational procedures for managing `logstalgia.adriandrummond.com` on Ubuntu 24.04 LTS EC2.

---

## 1. Service Lifecycle (`systemd`)

```bash
# Check status of Xvfb, ingestion/renderer service, and Nginx
sudo systemctl status logstalgia-xvfb.service logstalgia-ingest.service nginx

# Restart ingestion + renderer pipeline cleanly (flushes Kinesis checkpoints within 15s)
sudo systemctl restart logstalgia-ingest.service

# Full pipeline restart (including virtual framebuffer)
sudo systemctl restart logstalgia-xvfb.service logstalgia-ingest.service

# Stop cleanly before running exclusive Phase 6 benchmarks
sudo systemctl stop logstalgia-ingest.service
```

---

## 2. Log Inspection & Live Health Probes

```bash
# Follow live ingestion, Kinesis consumer, Logstalgia, and FFmpeg logs
sudo journalctl -u logstalgia-ingest.service -f -n 100

# Inspect Xvfb logs
sudo journalctl -u logstalgia-xvfb.service -n 50 --no-pager

# Inspect Nginx access & error logs
sudo tail -n 50 /var/log/nginx/access.log /var/log/nginx/error.log

# Check 4-probe /healthz (Kinesis heartbeat, Logstalgia PID, FFmpeg PID, HLS age < 5s)
curl -fsS http://127.0.0.1:3080/healthz | python3 -m json.tool

# Check loopback-only detailed JSON or Prometheus metrics
curl -fsS http://127.0.0.1:3080/metrics | python3 -m json.tool
curl -fsS "http://127.0.0.1:3080/metrics?format=prometheus"

# Verify live HLS RAM buffer depth & segment freshness
ls -lh /dev/shm/logstalgia-hls/ | tail -n 10
grep -c '^#EXTINF:' /dev/shm/logstalgia-hls/stream.m3u8
```

---

## 3. Configuration Overrides & Thread Partitioning (`/etc/logstalgia-server/env`)

Edit `/etc/logstalgia-server/env` to adjust capture mode, thread partitioning, or masking without modifying tracked systemd unit files:

```ini
CAPTURE_MODE=ppm-direct      # Switch to xvfb-x11grab if Experiment B wins on EC2
LP_NUM_THREADS=2             # Mesa llvmpipe worker threads
FFMPEG_THREADS=2             # FFmpeg libx264 encoder threads
POLL_INTERVAL_MS=500         # Kinesis per-shard poll cadence (>= 200 ms)
PRIVACY_MASKING=none         # Classroom default; set `strict` to enable redaction
```

Apply changes cleanly:
```bash
sudo systemctl restart logstalgia-ingest.service
```

---

## 4. Application Updates & Rollback

### Standard Update (Zero Manual Edits)
```bash
cd /opt/logstalgia-server
sudo -u logstalgia git fetch origin
sudo -u logstalgia git checkout main
sudo -u logstalgia git pull --ff-only origin main
sudo -u logstalgia npm ci
sudo -u logstalgia npm run build
sudo systemctl restart logstalgia-ingest.service
curl -fsS http://127.0.0.1:3080/healthz
```

### Rollback to a Previous Verified Commit
```bash
cd /opt/logstalgia-server
sudo -u logstalgia git log -n 5 --oneline
sudo -u logstalgia git checkout <PREVIOUS_GOOD_SHA>
sudo -u logstalgia npm ci
sudo -u logstalgia npm run build
sudo systemctl restart logstalgia-ingest.service
```

---

## 5. Updating Admin SSH `/32` CIDR (When Campus/Home IP Changes)

Never open TCP `22` to `0.0.0.0/0`. When your workstation IP changes, replace the single `/32` rule in `logstalgia-server-sg` from your local AWS CLI:

```bash
SG_ID="$(aws ec2 describe-security-groups --region us-east-1 \
  --filters Name=group-name,Values=logstalgia-server-sg \
  --query 'SecurityGroups[0].GroupId' --output text)"
NEW_CIDR="$(curl -fsS https://checkip.amazonaws.com)/32"

# Revoke old SSH /32 CIDR(s)
OLD_CIDRS="$(aws ec2 describe-security-groups --region us-east-1 --group-ids "${SG_ID}" \
  --query 'SecurityGroups[0].IpPermissions[?FromPort==`22`].IpRanges[].CidrIp' --output text)"
for old in ${OLD_CIDRS}; do
  aws ec2 revoke-security-group-ingress --region us-east-1 --group-id "${SG_ID}" \
    --protocol tcp --port 22 --cidr "${old}"
done

# Authorize new /32 CIDR
aws ec2 authorize-security-group-ingress --region us-east-1 --group-id "${SG_ID}" \
  --protocol tcp --port 22 --cidr "${NEW_CIDR}"
```

---

## 6. Reboot Survival & TLS Auto-Renewal Checks

### Reboot Survival Test
```bash
sudo reboot
# Wait ~60 seconds, reconnect over SSH, then verify:
systemctl is-active logstalgia-xvfb.service logstalgia-ingest.service nginx
ls -ld /dev/shm/logstalgia-hls
curl -fsS https://logstalgia.adriandrummond.com/healthz
```

### Let's Encrypt Auto-Renewal Verification
```bash
sudo systemctl status certbot.timer
sudo certbot renew --dry-run
```
Ensure `/etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh` (or `--deploy-hook "systemctl reload nginx"`) reloads Nginx automatically whenever Certbot renews certificates.

---

## 7. Troubleshooting Matrix

| Symptom | Diagnostic Command | Root Cause & Fix |
| --- | --- | --- |
| `/healthz` returns `503` with `hls: stream.m3u8 not yet created` or stale `> 5000 ms` | `sudo journalctl -u logstalgia-ingest -n 50` | Check if `Xvfb :99` is active (`systemctl status logstalgia-xvfb`), verify `/dev/shm/logstalgia-hls` ownership (`logstalgia:logstalgia`), or confirm `LIBGL_ALWAYS_SOFTWARE=1` is set. |
| Browser shows `DEGRADED` or `RECONNECTING` while video plays | `curl -fsSN http://127.0.0.1:3080/api/telemetry/stream \| head -n 5` | Verify Nginx `/api/telemetry/stream` has `proxy_buffering off` and `proxy_http_version 1.1`. |
| Kinesis `AccessDeniedException` in logs | `curl -s -X PUT "http://169.254.169.254/latest/api/token" -H "X-aws-ec2-metadata-token-ttl-seconds: 60"` then check `/latest/meta-data/iam/security-credentials/` | Confirm `logstalgia-server-ec2-profile` is attached to the instance and IAM policy `Resource` matches `arn:aws:kinesis:us-east-1:<ACCOUNT_ID>:stream/logstalgia`. |
| Video FPS drops below 30 fps under high traffic bursts | `top -b -n 1 \| head -n 20` and `curl -s http://127.0.0.1:3080/metrics` | Switch `CAPTURE_MODE=xvfb-x11grab` in `/etc/logstalgia-server/env` or rebalance `LP_NUM_THREADS` vs. `FFMPEG_THREADS` (e.g., `2` + `2` on 4 vCPU `c7i.xlarge`). |
| Checkpoints lock error (`CheckpointLockError`) after hard power-off | `ls -la /var/lib/logstalgia-server/` | `FileCheckpointStore` automatically clears dead-PID lockfiles; confirm no duplicate `node` process holds the lock (`pgrep -af dist/server/index.js`). |
| Certbot HTTP-01 challenge fails | `dig +short logstalgia.adriandrummond.com` & `sudo nginx -t` | Verify DNS `A` record points to the EC2 Elastic IP, Security Group allows TCP `80`, and `/var/www/certbot` is served by Stage 1 Nginx bootstrap config. |

---

## 8. CloudFront Real-Time Log Mirror Lambda (`logstalgia-cloudfront-forwarder`)

Live traffic to `https://afterburner.adriandrummond.com` is mirrored read-only from `afterburner-cloudfront-rt-logs` into `logstalgia` via the standalone Lambda forwarder (`deploy/aws/lambda-forwarder/`, Event Source Mapping `StartingPosition=LATEST`). Pausing or deleting the forwarder never affects CloudFront distribution `EO98WBGQD5LJ8`, `afterburner-cloudfront-rt-logs`, or `logstalgia`.

```bash
# Inspect current Event Source Mapping state (Enabled / Disabled) & LastProcessingResult
./deploy/aws/lambda-forwarder/pause-forwarder.sh --status

# Pause mirroring cleanly in one reversible command (--no-enabled on ESM)
./deploy/aws/lambda-forwarder/pause-forwarder.sh

# Resume mirroring (--enabled on ESM)
./deploy/aws/lambda-forwarder/pause-forwarder.sh --resume

# Tail recent Lambda forwarder logs (7-day CloudWatch retention)
aws logs tail /aws/lambda/logstalgia-cloudfront-forwarder --region us-east-1 --since 15m

# Full teardown of ESM, Lambda function, LogstalgiaKinesisForwarderRole, and log group
./deploy/aws/lambda-forwarder/pause-forwarder.sh --delete
```
