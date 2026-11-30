#!/usr/bin/env bash
# Reproducible builder for pinned upstream acaudwell/Logstalgia (v1.1.5)
# Supports macOS (Homebrew ARM64/x86_64) and Ubuntu 24.04 LTS (EC2 x86_64/arm64).
#
# Usage:
#   ./native/build-logstalgia.sh [variant]
# Variants:
#   baseline  - Portable -O2 build (default)
#   native    - Host-tuned -O3 -march=native (or -mcpu=native on Apple Silicon)
#   lto       - Host-tuned -O3 + Link-Time Optimization (-flto)
#   pgo-gen   - PGO instrumentation build (-fprofile-generate)
#   pgo-use   - PGO optimized build (-fprofile-use)

set -euo pipefail

VARIANT="${1:-baseline}"
UPSTREAM_REPO="https://github.com/acaudwell/Logstalgia.git"
UPSTREAM_TAG="logstalgia-1.1.5"
UPSTREAM_COMMIT="823a1a4dbdba8f682e2d31851c11e369e50aa0f7"
CORE_SUBMODULE_COMMIT="f7fa400ec164f6fb36bcca5b85d2d2685cd3c7e8"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
UPSTREAM_DIR="${SCRIPT_DIR}/upstream/Logstalgia"
PATCHES_DIR="${SCRIPT_DIR}/patches"
BUILD_BASE="${SCRIPT_DIR}/build"
STAGE_DIR="${BUILD_BASE}/src-${VARIANT}"
PREFIX_DIR="${BUILD_BASE}/${VARIANT}"
PGO_DATA_DIR="${BUILD_BASE}/pgo-data"

OS_NAME="$(uname -s)"
ARCH_NAME="$(uname -m)"

if [[ "${OS_NAME}" == "Darwin" ]]; then
  CPU_COUNT="$(sysctl -n hw.ncpu)"
else
  CPU_COUNT="$(nproc)"
fi

# Determine host optimization flags cleanly for Clang (Apple Silicon) vs GCC/Linux
NATIVE_TUNE_FLAG="-march=native"
if [[ "${OS_NAME}" == "Darwin" && "${ARCH_NAME}" == "arm64" ]]; then
  NATIVE_TUNE_FLAG="-mcpu=native"
fi

case "${VARIANT}" in
  baseline)
    OPT_FLAGS="-O2"
    LD_OPT_FLAGS=""
    ;;
  native)
    OPT_FLAGS="-O3 ${NATIVE_TUNE_FLAG}"
    LD_OPT_FLAGS=""
    ;;
  lto)
    OPT_FLAGS="-O3 ${NATIVE_TUNE_FLAG} -flto"
    LD_OPT_FLAGS="-flto"
    ;;
  pgo-gen)
    mkdir -p "${PGO_DATA_DIR}"
    OPT_FLAGS="-O3 ${NATIVE_TUNE_FLAG} -fprofile-generate=${PGO_DATA_DIR}"
    LD_OPT_FLAGS="-fprofile-generate=${PGO_DATA_DIR}"
    ;;
  pgo-use)
    if [[ ! -d "${PGO_DATA_DIR}" ]]; then
      echo "ERROR: PGO profile data directory not found at ${PGO_DATA_DIR}. Run pgo-gen workload first." >&2
      exit 1
    fi
    OPT_FLAGS="-O3 ${NATIVE_TUNE_FLAG} -fprofile-use=${PGO_DATA_DIR}"
    LD_OPT_FLAGS="-fprofile-use=${PGO_DATA_DIR}"
    ;;
  *)
    echo "ERROR: Unknown build variant '${VARIANT}'. Expected: baseline|native|lto|pgo-gen|pgo-use" >&2
    exit 1
    ;;
esac

echo "==> Logstalgia reproducible build"
echo "    Variant:         ${VARIANT}"
echo "    OS / Arch:       ${OS_NAME} / ${ARCH_NAME} (${CPU_COUNT} cores)"
echo "    Upstream Tag:    ${UPSTREAM_TAG} (${UPSTREAM_COMMIT})"
echo "    Core Submodule:  ${CORE_SUBMODULE_COMMIT}"
echo "    Install Prefix:  ${PREFIX_DIR}"
echo "    Compiler Flags:  ${OPT_FLAGS}"

mkdir -p "${SCRIPT_DIR}/upstream" "${BUILD_BASE}"

if [[ ! -d "${UPSTREAM_DIR}/.git" ]]; then
  echo "==> Cloning upstream Logstalgia into ${UPSTREAM_DIR}"
  git clone --recursive "${UPSTREAM_REPO}" "${UPSTREAM_DIR}"
fi

echo "==> Pinning upstream repository to ${UPSTREAM_COMMIT}"
git -C "${UPSTREAM_DIR}" fetch --tags --quiet origin
git -C "${UPSTREAM_DIR}" checkout --force --quiet "${UPSTREAM_COMMIT}"
git -C "${UPSTREAM_DIR}" submodule update --init --recursive --quiet

ACTUAL_COMMIT="$(git -C "${UPSTREAM_DIR}" rev-parse HEAD)"
ACTUAL_CORE="$(git -C "${UPSTREAM_DIR}/src/core" rev-parse HEAD)"
if [[ "${ACTUAL_COMMIT}" != "${UPSTREAM_COMMIT}" ]]; then
  echo "ERROR: Upstream commit mismatch: got ${ACTUAL_COMMIT}, expected ${UPSTREAM_COMMIT}" >&2
  exit 1
fi
if [[ "${ACTUAL_CORE}" != "${CORE_SUBMODULE_COMMIT}" ]]; then
  echo "ERROR: Core submodule commit mismatch: got ${ACTUAL_CORE}, expected ${CORE_SUBMODULE_COMMIT}" >&2
  exit 1
fi

echo "==> Preparing isolated staging tree ${STAGE_DIR}"
rm -rf "${STAGE_DIR}"
cp -R "${UPSTREAM_DIR}" "${STAGE_DIR}"

if [[ -d "${PATCHES_DIR}" ]]; then
  shopt -s nullglob
  PATCH_FILES=("${PATCHES_DIR}"/*.patch)
  shopt -u nullglob
  if [[ ${#PATCH_FILES[@]} -gt 0 ]]; then
    echo "==> Applying ${#PATCH_FILES[@]} isolated patch(es) from ${PATCHES_DIR}"
    for patch_file in "${PATCH_FILES[@]}"; do
      echo "    Applying $(basename "${patch_file}")"
      git -C "${STAGE_DIR}" apply --check "${patch_file}"
      git -C "${STAGE_DIR}" apply "${patch_file}"
    done
  fi
fi

CONFIGURE_ARGS=("--prefix=${PREFIX_DIR}")
EXTRA_CPPFLAGS=""
EXTRA_LDFLAGS=""

if [[ "${OS_NAME}" == "Darwin" ]]; then
  BREW_PREFIX="$(brew --prefix)"
  export PATH="${BREW_PREFIX}/bin:${PATH}"
  export PKG_CONFIG_PATH="${BREW_PREFIX}/lib/pkgconfig:${BREW_PREFIX}/share/pkgconfig:${PKG_CONFIG_PATH:-}"
  EXTRA_CPPFLAGS="-I${BREW_PREFIX}/include -DGL_SILENCE_DEPRECATION"
  EXTRA_LDFLAGS="-L${BREW_PREFIX}/lib -Wl,-rpath,${BREW_PREFIX}/lib"
  CONFIGURE_ARGS+=("--with-boost=${BREW_PREFIX}" "--with-boost-libdir=${BREW_PREFIX}/lib")
else
  # Ubuntu 24.04 multiarch Boost library path
  MULTIARCH="$(dpkg-architecture -qDEB_HOST_MULTIARCH 2>/dev/null || echo x86_64-linux-gnu)"
  if [[ -d "/usr/lib/${MULTIARCH}" ]]; then
    CONFIGURE_ARGS+=("--with-boost-libdir=/usr/lib/${MULTIARCH}")
  fi
fi

echo "==> Running autoreconf in ${STAGE_DIR}"
(
  cd "${STAGE_DIR}"
  autoreconf -f -i
  echo "==> Running ./configure ${CONFIGURE_ARGS[*]}"
  CPPFLAGS="${EXTRA_CPPFLAGS} ${CPPFLAGS:-}" \
  CXXFLAGS="-std=c++17 ${OPT_FLAGS} ${EXTRA_CPPFLAGS} ${CXXFLAGS:-}" \
  LDFLAGS="${EXTRA_LDFLAGS} ${LD_OPT_FLAGS} ${LDFLAGS:-}" \
  ./configure "${CONFIGURE_ARGS[@]}"

  echo "==> Compiling with -j${CPU_COUNT}"
  make -j"${CPU_COUNT}"
  echo "==> Installing into ${PREFIX_DIR}"
  make install
)

BIN_PATH="${PREFIX_DIR}/bin/logstalgia"
if [[ ! -x "${BIN_PATH}" ]]; then
  echo "ERROR: Expected compiled binary at ${BIN_PATH} was not found." >&2
  exit 1
fi

echo "==> Build succeeded: ${BIN_PATH}"
ls -lh "${BIN_PATH}"
"${BIN_PATH}" --help | head -n 12 || true
