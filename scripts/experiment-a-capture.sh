#!/usr/bin/env bash
# Phase 2 — Experiment A: Headless/Direct PPM Pipe Capture Benchmark
# Runs a 60-second active (30s @ 100 req/s) + idle (30s @ 0 req/s) synthetic
# workload through pinned Logstalgia (-1280x720 -x --no-vsync --sync
# --output-ppm-stream - --output-framerate 30 -) into FFmpeg CMAF/fMP4 HLS,
# sampling 1 Hz CPU/RSS/HLS metrics and verifying segments with ffprobe.
#
# Usage:
#   ./scripts/experiment-a-capture.sh --mode paced-re [--active-sec 30] [--idle-sec 30] [--rate 100]
#   ./scripts/experiment-a-capture.sh --mode unpaced  [--active-sec 30] [--idle-sec 30] [--rate 100]

set -euo pipefail

MODE="paced-re"
ACTIVE_SEC=30
IDLE_SEC=30
RATE=100
FPS=30
WIDTH=1280
HEIGHT=720
SEED=553
EXTRA_LS_FLAGS="--no-vsync"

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
    --bin)
      LOGSTALGIA_BIN="$2"
      shift 2
      ;;
    --with-vsync)
      EXTRA_LS_FLAGS=""
      shift 1
      ;;
    --seed)
      SEED="$2"
      shift 2
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

if [[ "${MODE}" != "paced-re" && "${MODE}" != "unpaced" ]]; then
  echo "ERROR: --mode must be 'paced-re' or 'unpaced' (got '${MODE}')" >&2
  exit 1
fi

if [[ ! -x "${LOGSTALGIA_BIN}" ]]; then
  echo "ERROR: Logstalgia binary not found or not executable at ${LOGSTALGIA_BIN}" >&2
  echo "Run ./native/build-logstalgia.sh baseline first." >&2
  exit 1
fi

if [[ ! -f "${REPO_ROOT}/dist-test/scripts/synthetic-generator.js" ]]; then
  (cd "${REPO_ROOT}" && npm run build:tests >/dev/null)
fi

RUN_LABEL="exp-a-${MODE}"
if [[ -z "${EXTRA_LS_FLAGS}" ]]; then
  RUN_LABEL="${RUN_LABEL}-vsync"
fi

OUT_DIR="${REPO_ROOT}/hls-local/${RUN_LABEL}"
RAW_DIR="${REPO_ROOT}/benchmarks/raw"
rm -rf "${OUT_DIR}"
mkdir -p "${OUT_DIR}" "${RAW_DIR}"

GEN_FIFO="${OUT_DIR}/gen_to_ls.fifo"
PPM_FIFO="${OUT_DIR}/ls_to_ff.fifo"
mkfifo "${GEN_FIFO}" "${PPM_FIFO}"

FF_INPUT_FLAGS=()
if [[ "${MODE}" == "paced-re" ]]; then
  FF_INPUT_FLAGS+=("-re")
fi

TOTAL_SEC=$((ACTIVE_SEC + IDLE_SEC))
echo "==> Starting ${RUN_LABEL}: ${ACTIVE_SEC}s active @ ${RATE} req/s + ${IDLE_SEC}s idle @ 0 req/s (total ${TOTAL_SEC}s)"
echo "    Logstalgia: ${LOGSTALGIA_BIN} -${WIDTH}x${HEIGHT} -x ${EXTRA_LS_FLAGS} --sync --disable-progress --output-ppm-stream - --output-framerate ${FPS} -"
echo "    FFmpeg input flags: ${FF_INPUT_FLAGS[*]:-(none — unpaced)}"
echo "    Output dir: ${OUT_DIR}"

GEN_PID=""
LS_PID=""
FF_PID=""

cleanup() {
  set +e
  [[ -n "${GEN_PID}" ]] && kill -TERM "${GEN_PID}" 2>/dev/null
  [[ -n "${LS_PID}" ]] && kill -TERM "${LS_PID}" 2>/dev/null
  sleep 0.5
  [[ -n "${FF_PID}" ]] && kill -TERM "${FF_PID}" 2>/dev/null
  rm -f "${GEN_FIFO}" "${PPM_FIFO}"
}
trap cleanup EXIT

# 1) Start FFmpeg reading raw PPM frames from PPM_FIFO and writing CMAF/fMP4 HLS
ffmpeg -y -hide_banner -loglevel warning \
  ${FF_INPUT_FLAGS[@]+"${FF_INPUT_FLAGS[@]}"} \
  -f image2pipe -framerate "${FPS}" -vcodec ppm -i "${PPM_FIFO}" \
  -c:v libx264 -pix_fmt yuv420p -profile:v main -level 3.1 \
  -preset veryfast -tune zerolatency \
  -b:v 2500k -maxrate 3000k -bufsize 5000k \
  -r "${FPS}" -g "${FPS}" -keyint_min "${FPS}" -sc_threshold 0 \
  -f hls -hls_time 1 -hls_list_size 65 \
  -hls_flags delete_segments+independent_segments+temp_file \
  -hls_segment_type fmp4 \
  -hls_fmp4_init_filename init.mp4 \
  -hls_segment_filename "${OUT_DIR}/seg_%05d.m4s" \
  "${OUT_DIR}/stream.m3u8" \
  2>"${OUT_DIR}/ffmpeg.err" &
FF_PID=$!

# 2) Start Logstalgia reading pipe-delimited events from GEN_FIFO and writing PPM to PPM_FIFO
# shellcheck disable=SC2086
"${LOGSTALGIA_BIN}" \
  "-${WIDTH}x${HEIGHT}" -x ${EXTRA_LS_FLAGS} --sync --disable-progress \
  --output-ppm-stream - --output-framerate "${FPS}" - \
  <"${GEN_FIFO}" >"${PPM_FIFO}" 2>"${OUT_DIR}/logstalgia.err" &
LS_PID=$!

# 3) Start synthetic traffic generator feeding GEN_FIFO (keeps pipe open during idle)
node "${REPO_ROOT}/dist-test/scripts/synthetic-generator.js" \
  --rate "${RATE}" --active-sec "${ACTIVE_SEC}" --idle-sec "${IDLE_SEC}" \
  --format logstalgia --privacy-masking none --ip-privacy full --seed "${SEED}" \
  >"${GEN_FIFO}" 2>"${OUT_DIR}/generator.json" &
GEN_PID=$!

# 4) Sample 1 Hz telemetry in Python using monotonic clock
CSV_PATH="${RAW_DIR}/${RUN_LABEL}.csv"
JSON_PATH="${RAW_DIR}/${RUN_LABEL}.json"

python3 - "${LS_PID}" "${FF_PID}" "${GEN_PID}" "${OUT_DIR}" "${ACTIVE_SEC}" "${IDLE_SEC}" "${CSV_PATH}" "${JSON_PATH}" "${RUN_LABEL}" "${MODE}" "${RATE}" "${FPS}" <<'PYEOF'
import csv
import glob
import json
import math
import os
import re
import signal
import statistics
import subprocess
import sys
import time

ls_pid = int(sys.argv[1])
ff_pid = int(sys.argv[2])
gen_pid = int(sys.argv[3])
out_dir = sys.argv[4]
active_sec = float(sys.argv[5])
idle_sec = float(sys.argv[6])
csv_path = sys.argv[7]
json_path = sys.argv[8]
run_label = sys.argv[9]
mode = sys.argv[10]
target_rate = float(sys.argv[11])
target_fps = float(sys.argv[12])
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
        cpu = float(parts[0])
        rss_mb = float(parts[1]) / 1024.0
        return cpu, rss_mb
    except Exception:
        return None, None

def parse_m3u8(path: str):
    if not os.path.exists(path):
        return []
    try:
        with open(path, "r", encoding="utf-8") as fh:
            lines = [ln.strip() for ln in fh.readlines()]
    except OSError:
        return []
    segs = []
    pending_dur = None
    for ln in lines:
        if ln.startswith("#EXTINF:"):
            val = ln.split(":", 1)[1].split(",", 1)[0]
            try:
                pending_dur = float(val)
            except ValueError:
                pending_dur = None
        elif ln and not ln.startswith("#"):
            if pending_dur is not None:
                segs.append((ln, pending_dur))
                pending_dur = None
    return segs

def newest_segment_age(directory: str, now_wall: float):
    files = glob.glob(os.path.join(directory, "seg_*.m4s"))
    if not files:
        return None
    newest_mtime = max(os.path.getmtime(f) for f in files)
    return max(0.0, now_wall - newest_mtime)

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
        sleep_s = min(0.1, next_tick - now_mono)
        if sleep_s > 0:
            time.sleep(sleep_s)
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
        if cum_seg_count > (prev_seg_count_in_idle or 0):
            gap = elapsed - (last_idle_seg_time or boundary_wall_sec)
            if gap > max_idle_seg_gap_sec:
                max_idle_seg_gap_sec = gap
            last_idle_seg_time = elapsed
            prev_seg_count_in_idle = cum_seg_count
        else:
            gap = elapsed - (last_idle_seg_time or boundary_wall_sec)
            if gap > max_idle_seg_gap_sec:
                max_idle_seg_gap_sec = gap

    ls_cpu, ls_rss = sample_proc(ls_pid)
    ff_cpu, ff_rss = sample_proc(ff_pid)
    seg_age = newest_segment_age(out_dir, now_wall)

    rows.append({
        "wall_elapsed_sec": round(elapsed, 3),
        "phase": phase,
        "logstalgia_cpu_pct": round(ls_cpu, 2) if ls_cpu is not None else "",
        "logstalgia_rss_mb": round(ls_rss, 2) if ls_rss is not None else "",
        "ffmpeg_cpu_pct": round(ff_cpu, 2) if ff_cpu is not None else "",
        "ffmpeg_rss_mb": round(ff_rss, 2) if ff_rss is not None else "",
        "cumulative_segments": cum_seg_count,
        "cumulative_encoded_sec": round(cum_encoded_sec, 4),
        "newest_segment_age_sec": round(seg_age, 3) if seg_age is not None else "",
    })

    if elapsed >= total_sec:
        break
    next_tick += 1.0

end_wall_sec = time.monotonic() - t0

# Cleanly terminate generator + logstalgia so ffmpeg flushes final segment
for pid in (gen_pid, ls_pid):
    try:
        os.kill(pid, signal.SIGTERM)
    except ProcessLookupError:
        pass

# Wait briefly for ffmpeg to close cleanly after EOF on PPM_FIFO
for _ in range(40):
    try:
        os.kill(ff_pid, 0)
        time.sleep(0.1)
    except ProcessLookupError:
        break

# Final capture of any segments written right up to end_wall_sec (before flushing extra)
end_encoded_sec = rows[-1]["cumulative_encoded_sec"] if rows else 0.0
end_seg_count = rows[-1]["cumulative_segments"] if rows else 0

active_encoded_sec = boundary_encoded_sec
active_wall_actual = boundary_wall_sec
idle_encoded_sec = max(0.0, end_encoded_sec - boundary_encoded_sec)
idle_wall_actual = max(0.001, end_wall_sec - boundary_wall_sec)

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

with open(csv_path, "w", newline="", encoding="utf-8") as fh:
    writer = csv.DictWriter(fh, fieldnames=list(rows[0].keys()))
    writer.writeheader()
    writer.writerows(rows)

# Read generator summary and stderr logs
gen_summary = {}
gen_path = os.path.join(out_dir, "generator.json")
if os.path.exists(gen_path):
    try:
        with open(gen_path, "r", encoding="utf-8") as fh:
            gen_summary = json.load(fh)
    except Exception:
        gen_summary = {"raw": open(gen_path, "r", encoding="utf-8").read().strip()}

ff_err_lines = []
ff_err_path = os.path.join(out_dir, "ffmpeg.err")
if os.path.exists(ff_err_path):
    ff_err_lines = [ln.strip() for ln in open(ff_err_path, "r", encoding="utf-8") if ln.strip()]

ls_err_lines = []
ls_err_path = os.path.join(out_dir, "logstalgia.err")
if os.path.exists(ls_err_path):
    ls_err_lines = [ln.strip() for ln in open(ls_err_path, "r", encoding="utf-8") if ln.strip()]

# ffprobe verification on init.mp4 + active segment + idle segment
def probe_fmp4_segment(seg_filename: str):
    init_path = os.path.join(out_dir, "init.mp4")
    seg_path = os.path.join(out_dir, seg_filename)
    if not (os.path.exists(init_path) and os.path.exists(seg_path)):
        return None
    tmp_mp4 = os.path.join(out_dir, f"probe_{seg_filename}.mp4")
    with open(tmp_mp4, "wb") as out_fh:
        out_fh.write(open(init_path, "rb").read())
        out_fh.write(open(seg_path, "rb").read())
    try:
        stream_json = json.loads(subprocess.check_output(
            ["ffprobe", "-v", "error", "-select_streams", "v:0",
             "-show_entries", "stream=codec_name,profile,level,pix_fmt,width,height,avg_frame_rate,r_frame_rate",
             "-show_entries", "format=duration,bit_rate,size",
             "-of", "json", tmp_mp4],
            text=True,
        ))
        frames_json = json.loads(subprocess.check_output(
            ["ffprobe", "-v", "error", "-select_streams", "v:0",
             "-show_entries", "frame=key_frame,pict_type,duration_time",
             "-of", "json", tmp_mp4],
            text=True,
        ))
        frames = frames_json.get("frames", [])
        key_indices = [idx for idx, fr in enumerate(frames) if fr.get("key_frame") == 1]
        pict_types = {}
        seg_dur = 0.0
        for fr in frames:
            pt = fr.get("pict_type", "?")
            pict_types[pt] = pict_types.get(pt, 0) + 1
            dt = fr.get("duration_time")
            if dt is not None:
                try:
                    seg_dur += float(dt)
                except ValueError:
                    pass
        seg_bytes = os.path.getsize(seg_path)
        if seg_dur <= 0.0 and frames:
            seg_dur = len(frames) / target_fps
        return {
            "segment": seg_filename,
            "segment_bytes": seg_bytes,
            "segment_bitrate_kbps": round((seg_bytes * 8.0) / (seg_dur * 1000.0), 2) if seg_dur > 0 else None,
            "duration_sec": round(seg_dur, 6),
            "stream": (stream_json.get("streams") or [{}])[0],
            "frame_count": len(frames),
            "key_frame_indices": key_indices,
            "closed_1s_gop_ok": (len(frames) == int(target_fps) and key_indices == [0] and abs(seg_dur - 1.0) <= 0.05),
            "pict_types": pict_types,
        }
    finally:
        if os.path.exists(tmp_mp4):
            os.remove(tmp_mp4)

available_segs = sorted(os.path.basename(p) for p in glob.glob(os.path.join(out_dir, "seg_*.m4s")))
probe_samples = {}
if available_segs:
    # Pick an active segment (~15th) and an idle segment (~45th or near end)
    first_idx = min(15, len(available_segs) - 1)
    late_idx = max(0, len(available_segs) - 5)
    probe_samples["sample_active"] = probe_fmp4_segment(available_segs[first_idx])
    if late_idx != first_idx:
        probe_samples["sample_idle"] = probe_fmp4_segment(available_segs[late_idx])

summary = {
    "run_label": run_label,
    "mode": mode,
    "config": {
        "target_rate_req_per_sec": target_rate,
        "active_sec_configured": active_sec,
        "idle_sec_configured": idle_sec,
        "target_fps": target_fps,
    },
    "generator": gen_summary,
    "pacing": {
        "active_wall_sec": round(active_wall_actual, 3),
        "active_encoded_sec": round(active_encoded_sec, 4),
        "active_segments": boundary_seg_count,
        "active_pacing_ratio": round(active_encoded_sec / active_wall_actual, 4),
        "active_effective_fps": round((active_encoded_sec * target_fps) / active_wall_actual, 2),
        "idle_wall_sec": round(idle_wall_actual, 3),
        "idle_encoded_sec": round(idle_encoded_sec, 4),
        "idle_segments": max(0, end_seg_count - boundary_seg_count),
        "idle_pacing_ratio": round(idle_encoded_sec / idle_wall_actual, 4),
        "idle_effective_fps": round((idle_encoded_sec * target_fps) / idle_wall_actual, 2),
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
            "newest_segment_age_sec": stats_of([r["newest_segment_age_sec"] for r in active_rows]),
        },
        "idle": {
            "logstalgia_cpu_pct": stats_of([r["logstalgia_cpu_pct"] for r in idle_rows]),
            "logstalgia_rss_mb": stats_of([r["logstalgia_rss_mb"] for r in idle_rows]),
            "ffmpeg_cpu_pct": stats_of([r["ffmpeg_cpu_pct"] for r in idle_rows]),
            "ffmpeg_rss_mb": stats_of([r["ffmpeg_rss_mb"] for r in idle_rows]),
            "newest_segment_age_sec": stats_of([r["newest_segment_age_sec"] for r in idle_rows]),
        },
        "overall": {
            "logstalgia_cpu_pct": stats_of([r["logstalgia_cpu_pct"] for r in rows]),
            "logstalgia_rss_mb": stats_of([r["logstalgia_rss_mb"] for r in rows]),
            "ffmpeg_cpu_pct": stats_of([r["ffmpeg_cpu_pct"] for r in rows]),
            "ffmpeg_rss_mb": stats_of([r["ffmpeg_rss_mb"] for r in rows]),
        },
    },
    "ffprobe": probe_samples,
    "diagnostics": {
        "ffmpeg_stderr_line_count": len(ff_err_lines),
        "ffmpeg_stderr_preview": ff_err_lines[:10],
        "logstalgia_stderr_line_count": len(ls_err_lines),
        "logstalgia_stderr_preview": ls_err_lines[:10],
    },
}

with open(json_path, "w", encoding="utf-8") as fh:
    json.dump(summary, fh, indent=2)

print(json.dumps(summary, indent=2))
PYEOF

echo "==> Saved telemetry CSV to ${CSV_PATH}"
echo "==> Saved benchmark JSON to ${JSON_PATH}"
