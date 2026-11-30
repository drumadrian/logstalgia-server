# Upstream Logstalgia Technical Research

> **Pinned Upstream Reference Inspected (Phase 1):**
> - Repository: `https://github.com/acaudwell/Logstalgia`
> - Release Tag / Branch HEAD: `logstalgia-1.1.5` (`823a1a4dbdba8f682e2d31851c11e369e50aa0f7`)
> - Submodule `src/core`: `https://github.com/acaudwell/Core` (`f7fa400ec164f6fb36bcca5b85d2d2685cd3c7e8`)
> - Source files directly verified: `COPYING`, `configure.ac`, `INSTALL`, `.gitmodules`, `data/logstalgia.1`, `src/custom.h`, `src/custom.cpp`, `src/logentry.h`, `src/logentry.cpp`, `src/logstalgia.cpp`, `src/main.cpp`, `src/settings.cpp`, `src/core/seeklog.cpp`, `src/core/ppm.cpp`, `src/core/sdlapp.cpp`.

---

## 1. License & GPLv3 Compliance Strategy

- **Logstalgia (`src/*.cpp`, `src/*.h`, `COPYING`):** Licensed under **GNU General Public License v3.0 or later (`GPL-3.0-or-later`)**, Copyright (C) 2008–2023 Andrew Caudwell (`acaudwell@gmail.com`).
- **`src/core` (`acaudwell/Core`):** Mixed licensing—`ppm.cpp` is `GPL-3.0-or-later` (Copyright (C) 2009 Johannes Schindelin), while core utilities such as `seeklog.cpp` are 3-clause BSD.
- **Compliance Architecture:**
  - `logstalgia-server` (MIT License) invokes the compiled `logstalgia` binary strictly as a **separate OS child process** communicating over standard IPC (`stdin` / video capture pipe).
  - Upstream source checkouts are never vendored into git (`native/upstream/` is gitignored). Instead, `native/build-logstalgia.sh` clones the pinned commit/tag reproducibly.
  - Any Phase 6 C++ performance modifications will live strictly as minimal, isolated unified diff patches under `native/patches/` with all upstream copyright and GPLv3 headers preserved verbatim.

---

## 2. Build System & Dependencies (Verified Against `configure.ac`)

Logstalgia v1.1.5 uses GNU Autotools (`./autogen.sh && ./configure && make`) and requires initializing the `src/core` git submodule (`git submodule update --init --recursive` or `./autogen.sh`).

### Exact Library Checks in `configure.ac` (v1.1.5)
- C++ compiler supporting C++11 (`AC_PROG_CXX`, GCC or Clang)
- OpenGL & GLU (`AX_CHECK_GL`, `AX_CHECK_GLU`)
- FreeType 2 (`freetype2 >= 9.0.3`)
- PCRE2 8-bit (`libpcre2-8`)
- GLEW (`glew`)
- SDL2 & SDL2_image (`sdl2`, `SDL2_image` with both `IMG_LoadPNG_RW` and `IMG_LoadJPG_RW`)
- libpng (`libpng >= 1.2`)
- Boost Filesystem (`>= 1.69`, linking `boost_system` + `boost_filesystem`)
- GLM headers (`glm/glm.hpp`, `>= 0.9.3`)

> **Important Source-Verified Note:** Unlike older Logstalgia 1.0.x builds, v1.1.5 renders fonts directly via FreeType2 in `src/core` and does **not** check for `libftgl-dev` in `configure.ac`.

### Ubuntu 24.04 LTS Target Packages
```bash
sudo apt-get install -y \
  build-essential autoconf automake pkg-config git \
  libgl1-mesa-dev libglu1-mesa-dev \
  libsdl2-dev libsdl2-image-dev \
  libpcre2-dev libfreetype6-dev libglew-dev libglm-dev \
  libboost-filesystem-dev libboost-system-dev \
  libpng-dev libjpeg-dev \
  mesa-utils xvfb ffmpeg
```

### Local macOS Development Packages (Apple Silicon, Phase 2)
`configure.ac` explicitly disables X11 on `darwin*` (`with_x="no"`) and uses native Cocoa/OpenGL via SDL2. Homebrew provides `autoconf`, `automake`, `pkg-config`, `sdl2`, `sdl2_image`, `pcre2`, `freetype`, `glew`, `glm`, `boost`, `libpng`, `jpeg-turbo`. Note that Phase 2's headless Linux `Xvfb` + Mesa `llvmpipe` benchmark applies specifically to Linux/X11; on macOS we will verify local Logstalgia compilation and `--output-ppm-stream` behavior directly and note the macOS vs. Ubuntu/Xvfb distinction transparently.

---

## 3. Custom Log Format Specification (Verified Against `src/custom.cpp` & `src/logentry.cpp`)

`CustomAccessLog` matches each line against the following exact PCRE2 regular expression (`src/custom.cpp:17`):

```cpp
Regex custom_entry(
  "^([^|]*)\\|([^|]*)\\|([^|]*)\\|([^|]*)\\|([^|]*)"
  "(?:\\|([^|]*))?(?:\\|#?([^|]*))?(?:\\|([^|]*))?"
  "(?:\\|([^|]*))?(?:\\|([^|]*))?(?:\\|([^|]*))?$"
);
```

### Column Specification (11 Pipe-Delimited Fields)

| Index | Column | Required | Upstream Parsing & Behavior (`src/custom.cpp`, `src/logentry.cpp`) |
| --- | --- | --- | --- |
| 1 | `timestamp` | **Yes** | `atol(matches[0].c_str())` — **integer Unix epoch seconds** (NOT milliseconds). Rejected by `LogEntry::validate()` if `0`. |
| 2 | `hostname` | **Yes** | Client IP or hostname. Rejected by `LogEntry::validate()` if empty. Masked by `LogEntry::maskHostname()` unless `-x` / `--full-hostnames` is passed. |
| 3 | `path` | **Yes** | Requested URI path. Rejected by `LogEntry::validate()` if empty. |
| 4 | `response_code` | **Yes** | HTTP status string (e.g., `200`, `404`). |
| 5 | `response_size` | **Yes** | `atol(matches[4].c_str())` — response size in bytes. |
| 6 | `success` | Optional | `1` (hit/bounce) or `0` (miss/fail). If empty or single space, derived from `atoi(response_code) < 400`. |
| 7 | `response_colour` | Optional | 6-digit hex RGB (`RRGGBB` or `#RRGGBB`; regex `#?` strips optional `#`). Parsed with `sscanf("%02x%02x%02x")`. If omitted, defaults by HTTP status class (`<200` cyan-green, `2xx` yellow, `3xx` orange, `>=400` red). |
| 8 | `referrer` | Optional | Referrer URL (`-` normalized to empty string in `validate()`). |
| 9 | `user_agent` | Optional | User-Agent string. |
| 10 | `virtual_host` | Optional | Virtual host (`--paddle-mode vhost`). |
| 11 | `pid` | Optional | Process ID or custom grouping identifier (`--paddle-mode pid`). |

### Critical Sanitizer Requirements Derived from Source
1. **Pipe Delimiter Safety:** Because every capture group is `([^|]*)`, any literal `|` in any field causes field shifting or regex rejection. Our sanitizer MUST replace `|` before emitting a line.
2. **Newline & ASCII Filtering:** `Logstalgia::filterLogLine()` (`src/logstalgia.cpp:935`) overwrites every byte with `(c & 0x80)` to `'?'`, and `readLog()` reads line-by-line. Our sanitizer strips `\r`, `\n`, control characters, and normalizes non-ASCII bytes cleanly.
3. **`LogEntry::validate()` Guarantees:** `validate()` returns `false` (silently dropping the event!) if `hostname.empty()`, `path.empty()`, or `timestamp == 0`. Our formatter enforces non-empty fallbacks (`unknown`, `/`, `timestamp >= 1`).
4. **Coordinating `-x` (`--full-hostnames`) with `IP_PRIVACY_MODE`:** Because Logstalgia's default `maskHostname()` rewrites `192.168.0.1` to `192.168.0-` and strips the leftmost subdomain label, we should pass `-x` (`--full-hostnames`) when running Logstalgia so our Node.js sanitizer is the single authoritative privacy controller (`subnet` `/24` or `hmac-pseudonym` `anon-xxxxxxxxxxxx` is displayed cleanly without double-mangling).
5. **Format Auto-Detection Caveat:** On the very first line read (`src/logstalgia.cpp:973`), Logstalgia tests `NCSALog` first and falls back to `CustomAccessLog`. Once `accesslog` is locked in, it never re-detects format. Therefore, the very first line written to `stdin` MUST be a valid custom pipe-delimited line.

---

## 4. Live `stdin`, `--sync`, and Idle-Stream Behavior

Verified directly in `src/core/seeklog.cpp`, `src/logstalgia.cpp`, and `src/core/sdlapp.cpp`:

1. **Non-Blocking `stdin` (`StreamLog`):**
   - When invoked with `-` as the log path, `Logstalgia` constructs a `StreamLog` wrapping `std::cin` and immediately sets `O_NONBLOCK` on `STDIN_FILENO` (`fcntl(STDIN_FILENO, F_SETFL, ret | O_NONBLOCK)`).
   - When `stdin` has no unread bytes (including 60+ second idle windows), `StreamLog::getNextLine()` fails immediately and returns `false` without blocking the OpenGL render loop.
   - `end_reached` is **only** set when `seeklog != 0` (static file playback), never for `streamlog`. Consequently, Logstalgia remains alive indefinitely during silent periods.
2. **`--sync` Semantics:**
   - `mintime = settings.sync ? time(0) : settings.start_time;` (`src/logstalgia.cpp:77`).
   - Any parsed entry with `le.timestamp < mintime` is dropped during `readLog()`.
   - When the first entry arrives with `le.timestamp >= mintime`, `starttime` is anchored to `queued_entries.front()->timestamp` and `currtime` advances by `elapsed_time` each tick.
3. **Auto-Skip Behavior:**
   - By default (`!settings.disable_auto_skip`), if `balls.empty()` and `queued_entries.front()->timestamp > currtime`, `logic()` jumps `elapsed_time` forward to `entrytime - starttime` (`src/logstalgia.cpp:1374`).
   - Passing `--disable-auto-skip` prevents sudden clock jumps if slightly future-skewed timestamps arrive, though during idle-to-burst recovery auto-skip is helpful if `currtime` lagged behind wall clock. We will test both behaviors empirically in Phase 2.

---

## 5. OpenGL Rendering Pipeline & Headless Capture Analysis (PPM vs. Xvfb + x11grab)

### OpenGL & Mesa `llvmpipe` Mechanics
- Logstalgia uses SDL2 + OpenGL (GLEW; falls back to Fixed Function Pipeline via `--ffp` if `!GLEW_VERSION_2_0`).
- On CPU-only AWS EC2 instances (no GPU), OpenGL executes via Mesa's software rasterizer **`llvmpipe`** (`LIBGL_ALWAYS_SOFTWARE=1`), which uses LLVM JIT compilation with host SIMD extensions (AVX2/AVX-512 on `c7i`/`c7a`, NEON on `c7g`) and multithreaded tile rasterization controlled by `LP_NUM_THREADS`.
- `SDLApp::run()` (`src/core/sdlapp.cpp:422`) enforces a minimum tick floor of `min_delta_msec = 8` ms (~125 Hz ceiling) and calls `update(t, dt)` followed by `display.update()` (`SDL_GL_SwapWindow`).

### Critical Source-Verified Findings on Experiment A (`--output-ppm-stream`) vs. Experiment B (`Xvfb` + `x11grab`)

#### Experiment A — Direct PPM Pipe (`--output-ppm-stream - --output-framerate 30`)
Inspecting `Logstalgia::setFrameExporter()`, `Logstalgia::update()`, and `src/core/ppm.cpp` reveals three critical behaviors:
1. **Fixed-Tick Override (No Native Wall-Clock Pacing):**
   - `setFrameExporter()` computes `fixed_framerate = 60` (`frameskip = 1`) for `-r 30`, and `Logstalgia::update()` overrides `dt = fixed_tick_rate` (`1/60` s) unconditionally (`src/logstalgia.cpp:1244`).
   - Without external pacing (such as FFmpeg `-re` on input), Logstalgia renders as fast as CPU permits during idle windows, causing `elapsed_time` and `currtime` to race ahead of wall-clock time and producing video faster than 1.0x real time!
2. **Synchronous `glReadPixels` + Mutex-Coupled Pipe Backpressure:**
   - Every dumped frame executes a synchronous `glReadPixels(0, 0, W, H, GL_RGB, GL_UNSIGNED_BYTE, next_pixel_ptr)` on the render thread, then acquires `SDL_mutexP(mutex)` to swap the ping-pong buffer with `dumpThr()`.
   - Because `dumpThr()` holds `mutex` across the entire image inversion and `output->write(pixels_out, W * H * 3)` (~2.76 MB/frame = ~82.9 MB/s at 720p30), FFmpeg reading with `-re` (or encoder stall) naturally applies backpressure to Logstalgia through the kernel pipe—preventing unbounded runaway during idle windows, **provided** CPU can sustain >= 30 fps. Conversely, if CPU briefly dips below 30 fps under heavy burst load, output frame timestamps can slow relative to wall clock.
3. **Identified C++ Optimization Target (`src/core/ppm.cpp:134–138`):**
   - `FrameExporter::dumpThr()` flips the OpenGL bottom-up framebuffer vertically using a **nested byte-by-byte scalar loop**:
     ```cpp
     for (int y = 0; y < display.height; y++) {
         for (int x = 0; x < rowstride; x++) {
             pixels_out[x + y * rowstride] =
                 pixels_shared_ptr[x + (display.height - y - 1) * rowstride];
         }
     }
     ```
   - At 1280×720×3 @ 30 fps (82.9 MB/s), replacing the inner byte loop with row-wise `std::memcpy` (or eliminating the copy completely and delegating flip to FFmpeg / shader) is a textbook Phase 6 HPC optimization hypothesis to validate via `perf stat`.

#### Experiment B — Persistent `Xvfb` + FFmpeg `x11grab`
- Logstalgia runs without `frameExporter`, so `update(t, dt)` uses **real wall-clock `dt`** (`delta_msec / 1000.0f`), naturally staying locked to wall-clock time across both 100 req/s bursts and 60-second idle periods!
- FFmpeg captures `:99.0` independently at exact `-framerate 30` wall-clock cadence via X11 SHM (`x11grab`), guaranteeing **rock-steady 30 fps HLS segment cadence during idle windows AND during transient renderer slowdowns** (decoupling encoder frame timing from OpenGL frame drops!).
- Trade-off to measure empirically: Xvfb composite/x11grab overhead and whether Logstalgia spins at 125 Hz (`min_delta_msec = 8` ms) without VSync under Xvfb unless capped (e.g., via `--no-vsync` / `LP_NUM_THREADS` / optional frame-cap patch).

### Phase 2 Empirical Decision Plan
No capture method is selected purely from theory. In Phase 2 we run controlled 60-second active (30 s @ 100 req/s) + idle (30 s @ 0 req/s) benchmarks measuring:
- CPU % breakdown (Logstalgia vs. FFmpeg vs. Xvfb)
- Resident Set Size (RSS MB)
- Actual encoded output FPS and wall-clock pacing ratio (`encoded_video_duration_sec / wall_clock_elapsed_sec`) across both active and idle intervals
- HLS segment freshness, codec compliance, and 1-second closed-GOP verification via `ffprobe`

---

## 6. Phase 2 Empirical Results — Experiment A (`--output-ppm-stream`, macOS ARM64)

> **Environment Scope Note:** Executed locally on **macOS 27.2.1 (Apple Silicon ARM64, 10 cores, native Cocoa OpenGL)** using pinned `acaudwell/Logstalgia v1.1.5` (`823a1a4`) built with `-O2` (`./native/build-logstalgia.sh baseline`, Apple Clang 21.0.0) and **FFmpeg 9.0.2** (`libx264`). Linux **Experiment B (`Xvfb` + Mesa `llvmpipe` + `x11grab`)** is deferred to Phase 5 on the Ubuntu 24.04 LTS EC2 instance so both software rasterization and X11 capture are benchmarked on identical production hardware.

### 6.1 Critical Discovery: Undocumented Default `vsync = true`
Inspecting `src/core/settings.cpp:80` and `src/core/display.cpp:261` after an initial 5-second smoke test revealed that Logstalgia enables `SDL_GL_SetSwapInterval(1)` (`vsync = true`) by default—even though `--no-vsync` is omitted from `--help`.
- **With default `vsync = true` + `-r 30` (`frameskip = 1`) + `glReadPixels()`:** Missing the 60 Hz display VBlank drops the tick loop to 30 Hz, halving PPM output to ~15 fps (~0.5x real time) and causing continuous FFmpeg `-re` lag warnings (`Resumed reading at pts ... after a lag of ...`).
- **With `--no-vsync` added:** The artificial VBlank stall is eliminated, allowing Logstalgia to sustain > 60 ticks/s and letting FFmpeg control pacing cleanly.

### 6.2 Controlled 60-Second Active + Idle Comparison (`unpaced` vs. `paced-re`)

Both trials ran `./scripts/experiment-a-capture.sh` with `--active-sec 30 --idle-sec 30 --rate 100 --seed 553` (emitting **2,999** synthetic sanitized custom-format lines at **99.97 req/s** during seconds `0..30`, followed by **30.00 s** of zero writes while keeping `stdin` open), passing `-1280x720 -x --no-vsync --sync --disable-progress --output-ppm-stream - --output-framerate 30 -` into FFmpeg (`libx264`, `yuv420p`, `main@3.1`, `-preset veryfast -tune zerolatency`, `-b:v 2500k -maxrate 3000k -bufsize 5000k`, `-r 30 -g 30 -keyint_min 30 -sc_threshold 0`, CMAF/fMP4 HLS 1s segments, `hls_list_size=65`). Resource utilization was sampled at 1 Hz ($n = 30$ samples per half, $n = 60$ overall).

| Metric | Experiment A1: `unpaced` (no `-re`) | Experiment A2: `paced-re` (FFmpeg `-re`) |
| --- | --- | --- |
| Active wall clock / encoded video | `30.002 s` / `60.000 s` (`60` segs) | `30.005 s` / `30.000 s` (`30` segs) |
| **Active pacing ratio** (`encoded / wall`) | **`1.9999`** (`60.00` eff. fps — 2x runaway) | **`0.9998`** (`30.00` eff. fps — exact 1x) |
| Idle wall clock / encoded video | `30.010 s` / `61.000 s` (`61` segs) | `30.011 s` / `30.000 s` (`30` segs) |
| **Idle pacing ratio** (`encoded / wall`) | **`2.0327`** (`60.98` eff. fps — 2x runaway) | **`0.9996`** (`29.99` eff. fps — exact 1x) |
| Total 60s pacing ratio | `2.0163` (`121.0 s` encoded in `60.012 s`) | **`0.9997`** (`60.0 s` encoded in `60.015 s`) |
| Max idle inter-segment gap | `1.005 s` | **`1.004 s`** (zero freeze/drop) |
| Newest segment age (active / idle, mean $\pm$ SD) | `0.271 ± 0.149 s` / `0.273 ± 0.128 s` | **`0.144 ± 0.002 s`** / **`0.145 ± 0.002 s`** |
| Logstalgia CPU % (active / idle, mean $\pm$ SD, $n=30$) | `44.13 ± 2.23%` / `38.96 ± 2.51%` | **`27.97 ± 2.30%`** / **`23.53 ± 2.18%`** |
| Logstalgia RSS MB (active / idle, mean $\pm$ SD, $n=30$) | `120.47 ± 2.28` / `121.71 ± 0.11` | **`121.57 ± 2.41`** / **`122.66 ± 0.00`** |
| FFmpeg CPU % (active / idle, mean $\pm$ SD, $n=30$) | `68.49 ± 5.66%` / `40.35 ± 8.96%` | **`40.92 ± 4.59%`** / **`28.27 ± 8.18%`** |
| FFmpeg RSS MB (active / idle, mean $\pm$ SD, $n=30$) | `56.04 ± 0.43` / `56.30 ± 0.05` | **`55.97 ± 0.75`** / **`56.41 ± 0.05`** |
| FFmpeg / Logstalgia stderr warnings | `0` / `0` | **`0` / `0`** |

### 6.3 `ffprobe` Verification & Visual Inspection (`exp-a-paced-re`)
- **Active segment (`seg_00015.m4s`, t $\approx$ 15 s):** `h264`, `Main`, level `31`, `yuv420p`, `1280x720`, `30/1` fps, `duration = 0.99999 s`, `30` frames (`1` I-frame at index `0` + `29` P-frames, **1s closed GOP verified**), `340,352 bytes` (`2,722.84 kbps`).
- **Idle segment (`seg_00056.m4s`, t $\approx$ 56 s):** `h264`, `Main`, level `31`, `yuv420p`, `1280x720`, `30/1` fps, `duration = 0.99999 s`, `30` frames (`1` I-frame at index `0` + `29` P-frames, **1s closed GOP verified**), `16,228 bytes` (`129.83 kbps`).
- **Total 60-second CMAF/fMP4 DVR buffer size:** **`12 MB`** on disk (well within the ~20 MB `/dev/shm` budget even for 65 seconds of continuous active traffic).
- **Visual frame verification:** Extracted frames at `seg_00015.m4s` (Logstalgia clock `21:32:36`, counter `00001339`) and `seg_00056.m4s` (Logstalgia clock `21:33:17`, counter `00002937`) confirm exact 41-second wall-clock synchronization across the 41-segment span, crisp upright rendering, and exact `-x` display of our Node.js-sanitized `/24` subnets (`192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24`) without upstream double-masking.

### 6.4 Empirical Conclusion for Phase 2 (and Phase 5 Follow-Up)
1. **Unpaced `--output-ppm-stream` is unsuitable for live streaming:** It confirmed our source-level prediction by racing ahead at ~2.0x real-time (`121 s` encoded in `60 s`) due to `fixed_tick_rate` overriding `dt` under SDL's `8 ms` tick floor.
2. **FFmpeg `-re` + Logstalgia `--no-vsync` cleanly solves live pacing on hardware that can sustain $\ge 30$ fps:** Pipe backpressure through `FrameExporter`'s mutex locks both active (`0.9998`) and 30-second zero-traffic idle (`0.9996`) halves to exact real-time 30 fps, eliminates all FFmpeg warnings, cuts combined CPU by ~37%, and produces standards-compliant 1s closed-GOP CMAF/fMP4 segments.
3. **Phase 5 Linux EC2 Gate:** Because CPU-only EC2 uses software Mesa `llvmpipe` (slower than Apple Silicon hardware OpenGL), Phase 5 will benchmark both **Experiment A (`paced-re` under `xvfb-run`)** and **Experiment B (persistent `Xvfb` + `x11grab`)** on Ubuntu 24.04 EC2 before locking the final production capture unit.

