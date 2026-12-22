#!/usr/bin/env bash
# Installs the always-on capture as a systemd service on a fresh Ubuntu server (22.04 or 24.04).
# Clone the repository to /opt first, then run this script as root:
#   git clone https://github.com/tom-ovens/market_making_exploration.git /opt/market_making_exploration
#   sudo bash /opt/market_making_exploration/deploy/setup.sh
# Running it again is safe: it keeps an existing /etc/polymarket-capture.env and restarts the service.
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "Run as root (sudo bash $0)"; exit 1; }
REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
RUN_USER=capture

# Packages: chrony keeps the clock right (receive timestamps matter), Node.js 22+ runs the service.
apt-get update
apt-get install -y ca-certificates curl git chrony
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 22 ]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi
systemctl enable --now chrony

# A dedicated user without login owns the repository and the data.
id "$RUN_USER" >/dev/null 2>&1 || useradd --system --home-dir "$REPO_DIR" --shell /usr/sbin/nologin "$RUN_USER"
chown -R "$RUN_USER:$RUN_USER" "$REPO_DIR"

ENV_FILE=/etc/polymarket-capture.env
if [ ! -f "$ENV_FILE" ]; then
  cat > "$ENV_FILE" <<ENV
# Settings of the capture service; see the top of service.mjs. Apply with: systemctl restart polymarket-capture
LEAGUES=epl,nba
DATA_DIR=$REPO_DIR/data/live
SEGMENT_MINUTES=60
CHECK_SECONDS=300
MIN_FREE_GB=2
# HEALTHCHECK_URL=https://hc-ping.com/<your-check-uuid>
ENV
fi

sed -e "s|__USER__|$RUN_USER|" -e "s|__DIR__|$REPO_DIR|" -e "s|__NODE__|$(command -v node)|" \
  "$REPO_DIR/deploy/polymarket-capture.service" > /etc/systemd/system/polymarket-capture.service
systemctl daemon-reload
systemctl enable polymarket-capture
systemctl restart polymarket-capture
sleep 15
systemctl --no-pager status polymarket-capture || true
journalctl -u polymarket-capture -n 20 --no-pager
