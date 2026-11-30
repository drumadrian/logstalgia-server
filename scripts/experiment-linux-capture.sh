#!/usr/bin/env bash
# Phase 5 / Phase 6 — Linux Headless Capture Comparison Benchmark (Ubuntu 24.04 EC2)
# Compares Experiment A (Direct PPM Pipe + FFmpeg -re) vs. Experiment B
# (Persistent Xvfb :99 + Mesa llvmpipe + FFmpeg x11grab) across an identical
# 60-second active (30s @ 100 req/s) + idle (30s @ 0 req/s) workload.
#
# Usage (on Ubuntu 24.04 EC2):
#   ./scripts/experiment-linux-capture.sh --mode ppm-re   [--lp-threads 2] [--ff-threads 2]
#   ./scripts/experiment-linux-capture.sh --mode x11grab  [--lp-threads 2] [--ff-threads 2]

set -euo pipefail

MODE="ppm-re"
ACTIVE_SEC=30
IDLE_SEC=30
RATE=100
FPS=30
WIDTH=1280
HEIGHT=720
SEED=553
DISPLAY_NUM=":98"
LP_THREADS="${LP_NUM_THREADS:-2}"
FF_THREADS="${FFMPEG_THREADS:-2}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
LOGSTALGIA_BIN="${REPO_ROOT}/native/build/baseline/bin/logstalgia"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --mode)
      MODE="$2"
      shift 2
      ;;
    --active-sec)
      ACTIVE_SEC="$2"
      shift 2
      ;;
    --idle-sec)
      IDLE_SEC="$2"
      shift 2
      ;;
    --rate)
      RATE="$2"
      shift 2
      ;;
    --lp-threads)
      LP_THREADS="$2"
      shift 2
      ;;
    --ff-threads)
      FF_THREADS="$2"
      shift 2
      ;;
    --display)
      DISPLAY_NUM="$2"
      shift 2
      ;;
    --bin)
      LOGSTALGIA_BIN="$2"
      shift 2
      ;;
    --seed)
      SEED="$2"
      shift 2
      ;;
    *)
      echo "ERROR: Unknown argument '$1'" >&2
      exit 1
      ;;
  esac
done

if [[ "${MODE}" != "ppm-re" && "${MODE}" != "x11grab" ]]; then
  echo "ERROR: --mode must be 'ppm-re' or 'x11grab' (got '${MODE}')" >&2
  exit 1
fi

if [[ "$(uname -s)" != "Linux" ]]; then
  echo "ERROR: experiment-linux-capture.sh requires Linux with Xvfb and Mesa llvmpipe." >&2
  exit 1
fi

if [[ ! -x "${LOGSTALGIA_BIN}" ]]; then
  echo "ERROR: Logstalgia binary not found at ${LOGSTALGIA_BIN}" >&2
  exit 1
fi

if [[ ! -f "${REPO_ROOT}/dist-test/scripts/synthetic-generator.js" ]]; then
  (cd "${REPO_ROOT}" && npm run build:tests >/dev/null)
fi

RUN_LABEL="linux-${MODE}-lp${LP_THREADS}-ff${FF_THREADS}"
OUT_DIR="${REPO_ROOT}/hls-local/${RUN_LABEL}"
RAW_DIR="${REPO_ROOT}/benchmarks/raw"
rm -rf "${OUT_DIR}"
mkdir -p "${OUT_DIR}" "${RAW_DIR}"

GEN_FIFO="${OUT_DIR}/gen_to_ls.fifo"
PPM_FIFO="${OUT_DIR}/ls_to_ff.fifo"
mkfifo "${GEN_FIFO}"
if [[ "${MODE}" == "ppm-re" ]]; then
  mkfifo "${PPM_FIFO}"
fi

XVFB_PID=""
GEN_PID=""
LS_PID=""
FF_PID=""

cleanup() {
  set +e
  [[ -n "${GEN_PID}" ]] && kill -TERM "${GEN_PID}" 2>/dev/null
  [[ -n "${LS_PID}" ]] && kill -TERM "${LS_PID}" 2>/dev/null
  sleep 0.5
  [[ -n "${FF_PID}" ]] && kill -TERM "${FF_PID}" 2>/dev/null
  [[ -n "${XVFB_PID}" ]] && kill -TERM "${XVFB_PID}" 2>/dev/null
  rm -f "${GEN_FIFO}" "${PPM_FIFO}"
}
trap cleanup EXIT

echo "==> Starting ${RUN_LABEL} (display=${DISPLAY_NUM}, LP_NUM_THREADS=${LP_THREADS}, FFMPEG_THREADS=${FF_THREADS})"
Xvfb "${DISPLAY_NUM}" -screen 0 "${WIDTH}x${HEIGHT}x24" -ac -nolisten tcp -noreset 2>"${OUT_DIR}/xvfb.err" &
XVFB_PID=$!
sleep 1

export DISPLAY="${DISPLAY_NUM}"
export LIBGL_ALWAYS_SOFTWARE=1
export LP_NUM_THREADS="${LP_THREADS}"

if [[ "${MODE}" == "ppm-re" ]]; then
  ffmpeg -y -hide_banner -loglevel warning \
    -re -f image2pipe -framerate "${FPS}" -vcodec ppm -i "${PPM_FIFO}" \
    -c:v libx264 -threads "${FF_THREADS}" -pix_fmt yuv420p -profile:v main -level 3.1 \
    -preset veryfast -tune zerolatency \
    -b:v 2500k -maxrate 3000k -bufsize 5000k \
    -r "${FPS}" -g "${FPS}" -keyint_min "${FPS}" -sc_threshold 0 \
    -f hls -hls_time 1 -hls_list_size 65 \
    -hls_flags independent_segments+delete_segments+program_date_time+temp_file \
    -hls_segment_type fmp4 -hls_fmp4_init_filename init.mp4 \
    -hls_segment_filename "${OUT_DIR}/seg_%05d.m4s" \
    "${OUT_DIR}/stream.m3u8" 2>"${OUT_DIR}/ffmpeg.err" &
  FF_PID=$!

  "${LOGSTALGIA_BIN}" \
    "-${WIDTH}x${HEIGHT}" -x --no-vsync --sync --disable-progress \
    --output-ppm-stream - --output-framerate "${FPS}" - \
    <"${GEN_FIFO}" >"${PPM_FIFO}" 2>"${OUT_DIR}/logstalgia.err" &
  LS_PID=$!
else
  "${LOGSTALGIA_BIN}" \
    "-${WIDTH}x${HEIGHT}" -x --no-vsync --sync --disable-progress - \
    <"${GEN_FIFO}" >/dev/null 2>"${OUT_DIR}/logstalgia.err" &
  LS_PID=$!
  sleep 1

  ffmpeg -y -hide_banner -loglevel warning \
    -f x11grab -framerate "${FPS}" -video_size "${WIDTH}x${HEIGHT}" -i "${DISPLAY_NUM}.0" \
    -c:v libx264 -threads "${FF_THREADS}" -pix_fmt yuv420p -profile:v main -level 3.1 \
    -preset veryfast -tune zerolatency \
    -b:v 2500k -maxrate 3000k -bufsize 5000k \
    -r "${FPS}" -g "${FPS}" -keyint_min "${FPS}" -sc_threshold 0 \
    -f hls -hls_time 1 -hls_list_size 65 \
    -hls_flags independent_segments+delete_segments+program_date_time+temp_file \
    -hls_segment_type fmp4 -hls_fmp4_init_filename init.mp4 \
    -hls_segment_filename "${OUT_DIR}/seg_%05d.m4s" \
    "${OUT_DIR}/stream.m3u8" 2>"${OUT_DIR}/ffmpeg.err" &
  FF_PID=$!
fi

node "${REPO_ROOT}/dist-test/scripts/synthetic-generator.js" \
  --rate "${RATE}" --active-sec "${ACTIVE_SEC}" --idle-sec "${IDLE_SEC}" \
  --format logstalgia --privacy-masking none --ip-privacy full --seed "${SEED}" \
  >"${GEN_FIFO}" 2>"${OUT_DIR}/generator.json" &
GEN_PID=$!

CSV_PATH="${RAW_DIR}/${RUN_LABEL}.csv"
JSON_PATH="${RAW_DIR}/${RUN_LABEL}.json"

python3 - "${LS_PID}" "${FF_PID}" "${XVFB_PID}" "${GEN_PID}" "${OUT_DIR}" "${ACTIVE_SEC}" "${IDLE_SEC}" "${CSV_PATH}" "${JSON_PATH}" "${RUN_LABEL}" "${MODE}" "${RATE}" "${FPS}" "${LP_THREADS}" "${FF_THREADS}" <<'PYEOF'
import csv
import glob
import json
import os
import signal
import statistics
import subprocess
import sys
import time

ls_pid = int(sys.argv[1])
ff_pid = int(sys.argv[2])
xvfb_pid = int(sys.argv[3])
gen_pid = int(sys.argv[4])
out_dir = sys.argv[5]
active_sec = float(sys.argv[6])
idle_sec = float(sys.argv[7])
csv_path = sys.argv[8]
json_path = sys.argv[9]
run_label = sys.argv[10]
mode = sys.argv[11]
target_rate = float(sys.argv[12])
target_fps = float(sys.argv[13])
lp_threads = int(sys.argv[14])
ff_threads = int(sys.argv[15])
total_sec = active_sec + idle_sec

m3u8_path = os.path.join(out_dir, "stream.m3u8")

def sample_proc(pid: int):
    try:
        out = subprocess.check_output(
            ["ps", "-o", "%cpu=,rss=", "-p", str(pid)],
            stderr=subprocess.DEVNULL,
            text=True,
        ).strip()
        if not out:
            return None, None
        parts = out.split()
        return float(parts[0]), float(parts[1]) / 1024.0
    except Exception:
        return None, None

def parse_m3u8(path: str):
    if not os.path.exists(path):
        return []
    try:
        lines = [ln.strip() for ln in open(path, "r", encoding="utf-8")]
    except OSError:
        return []
    segs = []
    pending_dur = None
    for ln in lines:
        if ln.startswith("#EXTINF:"):
            try:
                pending_dur = float(ln.split(":", 1)[1].split(",", 1)[0])
            except ValueError:
                pending_dur = None
        elif ln and not ln.startswith("#") and pending_dur is not None:
            segs.append((ln, pending_dur))
            pending_dur = None
    return segs

def newest_segment_age(directory: str, now_wall: float):
    files = glob.glob(os.path.join(directory, "seg_*.m4s"))
    if not files:
        return None
    return max(0.0, now_wall - max(os.path.getmtime(f) for f in files))

seen_segments = {}
rows = []
t0 = time.monotonic()
boundary_recorded = False
boundary_wall_sec = active_sec
boundary_encoded_sec = 0.0
boundary_seg_count = 0
last_idle_seg_time = None
max_idle_seg_gap_sec = 0.0
prev_seg_count_in_idle = None

next_tick = t0 + 1.0
while True:
    now_mono = time.monotonic()
    elapsed = now_mono - t0
    if elapsed < (next_tick - t0):
        time.sleep(min(0.1, max(0.005, next_tick - now_mono)))
        continue

    now_wall = time.time()
    for seg_name, seg_dur in parse_m3u8(m3u8_path):
        seen_segments[seg_name] = seg_dur

    cum_encoded_sec = sum(seen_segments.values())
    cum_seg_count = len(seen_segments)
    phase = "active" if elapsed <= active_sec + 0.05 else "idle"

    if not boundary_recorded and elapsed >= active_sec - 0.05:
        boundary_recorded = True
        boundary_wall_sec = elapsed
        boundary_encoded_sec = cum_encoded_sec
        boundary_seg_count = cum_seg_count
        last_idle_seg_time = elapsed
        prev_seg_count_in_idle = cum_seg_count

    if boundary_recorded and elapsed > boundary_wall_sec:
        gap = elapsed - (last_idle_seg_time or boundary_wall_sec)
        if gap > max_idle_seg_gap_sec:
            max_idle_seg_gap_sec = gap
        if cum_seg_count > (prev_seg_count_in_idle or 0):
            last_idle_seg_time = elapsed
            prev_seg_count_in_idle = cum_seg_count

    ls_cpu, ls_rss = sample_proc(ls_pid)
    ff_cpu, ff_rss = sample_proc(ff_pid)
    xv_cpu, xv_rss = sample_proc(xvfb_pid)
    seg_age = newest_segment_age(out_dir, now_wall)

    rows.append({
        "wall_elapsed_sec": round(elapsed, 3),
        "phase": phase,
        "logstalgia_cpu_pct": round(ls_cpu, 2) if ls_cpu is not None else "",
        "logstalgia_rss_mb": round(ls_rss, 2) if ls_rss is not None else "",
        "ffmpeg_cpu_pct": round(ff_cpu, 2) if ff_cpu is not None else "",
        "ffmpeg_rss_mb": round(ff_rss, 2) if ff_rss is not None else "",
        "xvfb_cpu_pct": round(xv_cpu, 2) if xv_cpu is not None else "",
        "xvfb_rss_mb": round(xv_rss, 2) if xv_rss is not None else "",
        "cumulative_segments": cum_seg_count,
        "cumulative_encoded_sec": round(cum_encoded_sec, 4),
        "newest_segment_age_sec": round(seg_age, 3) if seg_age is not None else "",
    })

    if elapsed >= total_sec:
        break
    next_tick += 1.0

end_wall_sec = time.monotonic() - t0
for pid in (gen_pid, ls_pid):
    try:
        os.kill(pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
if mode == "x11grab":
    try:
        os.kill(ff_pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
time.sleep(1.0)

def stats_of(values):
    nums = [float(v) for v in values if v != "" and v is not None]
    if not nums:
        return {"n": 0, "mean": None, "stdev": None, "min": None, "max": None}
    return {
        "n": len(nums),
        "mean": round(statistics.mean(nums), 3),
        "stdev": round(statistics.stdev(nums), 3) if len(nums) > 1 else 0.0,
        "min": round(min(nums), 3),
        "max": round(max(nums), 3),
    }

active_rows = [r for r in rows if r["phase"] == "active"]
idle_rows = [r for r in rows if r["phase"] == "idle"]
end_encoded_sec = rows[-1]["cumulative_encoded_sec"] if rows else 0.0
end_seg_count = rows[-1]["cumulative_segments"] if rows else 0
idle_encoded_sec = max(0.0, end_encoded_sec - boundary_encoded_sec)
idle_wall_actual = max(0.001, end_wall_sec - boundary_wall_sec)

with open(csv_path, "w", newline="", encoding="utf-8") as fh:
    writer = csv.DictWriter(fh, fieldnames=list(rows[0].keys()))
    writer.writeheader()
    writer.writerows(rows)

summary = {
    "run_label": run_label,
    "mode": mode,
    "threads": {"lp_num_threads": lp_threads, "ffmpeg_threads": ff_threads},
    "pacing": {
        "active_wall_sec": round(boundary_wall_sec, 3),
        "active_encoded_sec": round(boundary_encoded_sec, 4),
        "active_pacing_ratio": round(boundary_encoded_sec / boundary_wall_sec, 4),
        "idle_wall_sec": round(idle_wall_actual, 3),
        "idle_encoded_sec": round(idle_encoded_sec, 4),
        "idle_pacing_ratio": round(idle_encoded_sec / idle_wall_actual, 4),
        "total_wall_sec": round(end_wall_sec, 3),
        "total_encoded_sec": round(end_encoded_sec, 4),
        "total_pacing_ratio": round(end_encoded_sec / end_wall_sec, 4),
        "max_idle_segment_gap_sec": round(max_idle_seg_gap_sec, 3),
    },
    "resources": {
        "active": {
            "logstalgia_cpu_pct": stats_of([r["logstalgia_cpu_pct"] for r in active_rows]),
            "logstalgia_rss_mb": stats_of([r["logstalgia_rss_mb"] for r in active_rows]),
            "ffmpeg_cpu_pct": stats_of([r["ffmpeg_cpu_pct"] for r in active_rows]),
            "ffmpeg_rss_mb": stats_of([r["ffmpeg_rss_mb"] for r in active_rows]),
            "xvfb_cpu_pct": stats_of([r["xvfb_cpu_pct"] for r in active_rows]),
        },
        "idle": {
            "logstalgia_cpu_pct": stats_of([r["logstalgia_cpu_pct"] for r in idle_rows]),
            "ffmpeg_cpu_pct": stats_of([r["ffmpeg_cpu_pct"] for r in idle_rows]),
            "xvfb_cpu_pct": stats_of([r["xvfb_cpu_pct"] for r in idle_rows]),
        },
    },
}

with open(json_path, "w", encoding="utf-8") as fh:
    json.dump(summary, fh, indent=2)
print(json.dumps(summary, indent=2))
PYEOF
