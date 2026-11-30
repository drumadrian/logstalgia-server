#!/usr/bin/env bash
# Local end-to-end launcher for logstalgia-server:
# MockKinesisStream (synthetic unmasked university traffic) -> KinesisConsumer
# -> 60s TimeBucketRingWindow -> Logstalgia (-x --no-vsync --sync) -> FFmpeg
# (720p30 CMAF/fMP4 HLS, 65s rolling DVR) -> HTTP/SSE + SPA (http://127.0.0.1:3080)
#
# Usage:
#   ./scripts/run-pipeline-local.sh
# Optional overrides:
#   MOCK_TRAFFIC_RATE=100 MOCK_ACTIVE_SEC=30 MOCK_IDLE_SEC=60 HTTP_PORT=3080 ./scripts/run-pipeline-local.sh

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

cd "${REPO_ROOT}"

if [[ ! -f "dist/server/index.js" || ! -f "dist/web/app.js" || ! -f "dist/web/vendor/hls.min.js" ]]; then
  echo "==> Building server and web SPA..."
  npm run build
fi

DEFAULT_BIN="${REPO_ROOT}/native/build/baseline/bin/logstalgia"
if [[ -z "${LOGSTALGIA_BIN:-}" && -x "${DEFAULT_BIN}" ]]; then
  export LOGSTALGIA_BIN="${DEFAULT_BIN}"
fi

export USE_MOCK_KINESIS="${USE_MOCK_KINESIS:-true}"
export PRIVACY_MASKING="${PRIVACY_MASKING:-none}"
export SANITIZE_STRIP_QUERY="${SANITIZE_STRIP_QUERY:-false}"
export IP_PRIVACY_MODE="${IP_PRIVACY_MODE:-full}"
export INITIAL_POSITION="${INITIAL_POSITION:-TRIM_HORIZON}"
export POLL_INTERVAL_MS="${POLL_INTERVAL_MS:-250}"
export REORDER_WATERMARK_MS="${REORDER_WATERMARK_MS:-500}"
export HTTP_HOST="${HTTP_HOST:-127.0.0.1}"
export HTTP_PORT="${HTTP_PORT:-3080}"
export HLS_OUTPUT_DIR="${HLS_OUTPUT_DIR:-${REPO_ROOT}/hls-local/live}"
export CHECKPOINT_PATH="${CHECKPOINT_PATH:-${REPO_ROOT}/state/local-checkpoints.json}"
export MOCK_TRAFFIC_RATE="${MOCK_TRAFFIC_RATE:-100}"
export MOCK_ACTIVE_SEC="${MOCK_ACTIVE_SEC:-30}"
export MOCK_IDLE_SEC="${MOCK_IDLE_SEC:-60}"
export MOCK_SEED="${MOCK_SEED:-553}"

mkdir -p "${HLS_OUTPUT_DIR}" "$(dirname "${CHECKPOINT_PATH}")"

echo "==> Launching logstalgia-server locally"
echo "    Web UI:      http://${HTTP_HOST}:${HTTP_PORT}/"
echo "    Health:      http://${HTTP_HOST}:${HTTP_PORT}/healthz"
echo "    Metrics:     http://${HTTP_HOST}:${HTTP_PORT}/metrics"
echo "    Telemetry:   http://${HTTP_HOST}:${HTTP_PORT}/api/telemetry/stream"
echo "    HLS stream:  http://${HTTP_HOST}:${HTTP_PORT}/hls/stream.m3u8"
echo "    Traffic:     ${MOCK_TRAFFIC_RATE} req/s (${MOCK_ACTIVE_SEC}s active / ${MOCK_IDLE_SEC}s idle, PRIVACY_MASKING=${PRIVACY_MASKING})"

exec node dist/server/index.js
