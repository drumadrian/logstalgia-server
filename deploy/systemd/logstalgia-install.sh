#!/usr/bin/env bash
# Idempotent Ubuntu 24.04 LTS installer for standalone logstalgia-server on EC2.
# Installs native build deps, Node.js 22 LTS, compiles pinned Logstalgia 1.1.5,
# builds TypeScript server + web SPA, installs hardened systemd units, validates
# with `systemd-analyze verify`, and configures Nginx (Stage 1 bootstrap or Stage 2 TLS).
#
# Usage (on Ubuntu 24.04 EC2 instance):
#   sudo ./deploy/systemd/logstalgia-install.sh [--repo-url URL] [--branch main] [--variant baseline]

set -euo pipefail

if [[ "$(id -u)" -ne 0 ]]; then
  echo "ERROR: Please run this installer as root (sudo)." >&2
  exit 1
fi

REPO_URL="${REPO_URL:-https://github.com/drumadrian/logstalgia-server.git}"
BRANCH="${BRANCH:-main}"
BUILD_VARIANT="${BUILD_VARIANT:-baseline}"
APP_DIR="/opt/logstalgia-server"
STATE_DIR="/var/lib/logstalgia-server"
LOG_DIR="/var/log/logstalgia-server"
HLS_DIR="/dev/shm/logstalgia-hls"
CONF_DIR="/etc/logstalgia-server"
CERTBOT_WEBROOT="/var/www/certbot"
SERVICE_USER="logstalgia"
DOMAIN="logstalgia.adriandrummond.com"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo-url)
      REPO_URL="$2"
      shift 2
      ;;
    --branch)
      BRANCH="$2"
      shift 2
      ;;
    --variant)
      BUILD_VARIANT="$2"
      shift 2
      ;;
    --domain)
      DOMAIN="$2"
      shift 2
      ;;
    *)
      echo "ERROR: Unknown argument '$1'" >&2
      exit 1
      ;;
  esac
done

echo "==> [1/8] Installing Ubuntu 24.04 system dependencies (Logstalgia GL/SDL2, Xvfb, FFmpeg, Nginx, Certbot)"
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y --no-install-recommends \
  build-essential autoconf automake pkg-config git curl ca-certificates gnupg \
  libgl1-mesa-dev libglu1-mesa-dev libgl1-mesa-dri libglx-mesa0 \
  libsdl2-dev libsdl2-image-dev \
  libpcre2-dev libfreetype6-dev libglew-dev libglm-dev \
  libboost-dev libboost-filesystem-dev libboost-system-dev \
  libpng-dev libjpeg-dev \
  mesa-utils xvfb ffmpeg \
  nginx certbot python3-certbot-nginx dnsutils python3

echo "==> [2/8] Ensuring Node.js 22 LTS is installed"
NEED_NODE=true
if command -v node >/dev/null 2>&1; then
  NODE_MAJOR="$(node -v | sed -E 's/^v([0-9]+).*/\1/')"
  if [[ "${NODE_MAJOR}" -ge 22 ]]; then
    NEED_NODE=false
    echo "    Found Node.js $(node -v) — OK"
  fi
fi

if [[ "${NEED_NODE}" == "true" ]]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
  echo "    Installed Node.js $(node -v)"
fi

echo "==> [3/8] Creating dedicated unprivileged service user (${SERVICE_USER}) and isolated directories"
if ! id -u "${SERVICE_USER}" >/dev/null 2>&1; then
  useradd --system --home-dir "${STATE_DIR}" --shell /usr/sbin/nologin --user-group "${SERVICE_USER}"
fi

install -d -o "${SERVICE_USER}" -g "${SERVICE_USER}" -m 0755 "${APP_DIR}" "${STATE_DIR}" "${LOG_DIR}" "${HLS_DIR}"
install -d -o root -g root -m 0755 "${CONF_DIR}" "${CERTBOT_WEBROOT}"

# Ensure /dev/shm/logstalgia-hls survives EC2 reboots cleanly
cat >/etc/tmpfiles.d/logstalgia-hls.conf <<EOF
d ${HLS_DIR} 0755 ${SERVICE_USER} ${SERVICE_USER} -
EOF
systemd-tmpfiles --create /etc/tmpfiles.d/logstalgia-hls.conf

echo "==> [4/8] Syncing repository into ${APP_DIR} (branch=${BRANCH})"
if [[ -d "${APP_DIR}/.git" ]]; then
  git -C "${APP_DIR}" fetch --quiet origin
  git -C "${APP_DIR}" checkout --quiet "${BRANCH}"
  git -C "${APP_DIR}" reset --hard "origin/${BRANCH}"
else
  rm -rf "${APP_DIR}"
  git clone --branch "${BRANCH}" "${REPO_URL}" "${APP_DIR}"
fi
chown -R "${SERVICE_USER}:${SERVICE_USER}" "${APP_DIR}"

echo "==> [5/8] Building Node.js/TypeScript server + web SPA and pinned Logstalgia 1.1.5 (${BUILD_VARIANT})"
su -s /bin/bash "${SERVICE_USER}" -c "cd '${APP_DIR}' && npm ci && npm run build"
su -s /bin/bash "${SERVICE_USER}" -c "cd '${APP_DIR}' && ./native/build-logstalgia.sh '${BUILD_VARIANT}'"

if [[ ! -f "${CONF_DIR}/env" ]]; then
  cat >"${CONF_DIR}/env" <<EOF
# Optional overrides for logstalgia-ingest.service (loaded via EnvironmentFile=-/etc/logstalgia-server/env)
# Examples:
#   CAPTURE_MODE=ppm-direct    # or xvfb-x11grab
#   LP_NUM_THREADS=2
#   FFMPEG_THREADS=2
#   POLL_INTERVAL_MS=500
#   PRIVACY_MASKING=none
EOF
  chmod 0644 "${CONF_DIR}/env"
fi

echo "==> [6/8] Installing and validating hardened systemd units"
install -m 0644 "${APP_DIR}/deploy/systemd/logstalgia-xvfb.service" /etc/systemd/system/logstalgia-xvfb.service
install -m 0644 "${APP_DIR}/deploy/systemd/logstalgia-ingest.service" /etc/systemd/system/logstalgia-ingest.service
systemctl daemon-reload

echo "    Running systemd-analyze verify..."
systemd-analyze verify /etc/systemd/system/logstalgia-xvfb.service /etc/systemd/system/logstalgia-ingest.service

systemctl enable logstalgia-xvfb.service logstalgia-ingest.service
systemctl restart logstalgia-xvfb.service
sleep 1
systemctl restart logstalgia-ingest.service

# Ensure automatic Certbot renewals always reload Nginx
install -d -m 0755 /etc/letsencrypt/renewal-hooks/deploy
cat >/etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh <<'EOF'
#!/bin/sh
systemctl reload nginx
EOF
chmod +x /etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh

echo "==> [7/8] Configuring Nginx (Stage 2 HTTPS if certs exist, else Stage 1 HTTP bootstrap)"
NGINX_SITE="/etc/nginx/sites-available/${DOMAIN}"
CERT_FULLCHAIN="/etc/letsencrypt/live/${DOMAIN}/fullchain.pem"

if [[ -f "${CERT_FULLCHAIN}" ]]; then
  echo "    TLS certificate found — installing Stage 2 production HTTPS config"
  install -m 0644 "${APP_DIR}/deploy/nginx/logstalgia.adriandrummond.com.conf" "${NGINX_SITE}"
else
  echo "    No TLS certificate yet — installing Stage 1 HTTP-01 bootstrap config"
  install -m 0644 "${APP_DIR}/deploy/nginx/logstalgia.adriandrummond.com.bootstrap.conf" "${NGINX_SITE}"
fi

ln -sfn "${NGINX_SITE}" "/etc/nginx/sites-enabled/${DOMAIN}"
rm -f /etc/nginx/sites-enabled/default
nginx -t
systemctl enable nginx
systemctl reload nginx

echo "==> [8/8] Verifying service startup and loopback /healthz"
sleep 4
systemctl --no-pager --full status logstalgia-xvfb.service logstalgia-ingest.service || true
echo ""
echo "==> Loopback /healthz output:"
curl -sS http://127.0.0.1:3080/healthz || true
echo ""
if [[ ! -f "${CERT_FULLCHAIN}" ]]; then
  echo "==> Next step once 'dig +short ${DOMAIN}' returns this EC2 Elastic IP:"
  echo "    sudo certbot certonly --webroot -w ${CERTBOT_WEBROOT} -d ${DOMAIN} --email <YOUR_EMAIL> --agree-tos --non-interactive"
  echo "    sudo cp ${APP_DIR}/deploy/nginx/logstalgia.adriandrummond.com.conf ${NGINX_SITE} && sudo nginx -t && sudo systemctl reload nginx"
fi
