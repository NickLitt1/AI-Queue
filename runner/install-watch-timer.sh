#!/usr/bin/env bash
# Start the control repo's CI-wake watcher (watch.yml) from a systemd user timer on this host.
# GitHub's `schedule` trigger is best effort: frequent crons can be delayed for a long time or
# dropped, so the timer is what makes the watcher run on time. watch.yml's concurrency group keeps
# a timer run and a cron run from overlapping. Uses this host's gh login.
#
#   runner/install-watch-timer.sh --repo owner/control-repo [--every 10min] [--uninstall]
set -euo pipefail

REPO="" EVERY="10min" UNINSTALL=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo) REPO="$2"; shift 2 ;;
    --every) EVERY="$2"; shift 2 ;;
    --uninstall) UNINSTALL=1; shift ;;
    *) echo "install-watch-timer: unknown argument $1" >&2; exit 2 ;;
  esac
done
[[ "$REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || { echo "install-watch-timer: --repo owner/name is required" >&2; exit 2; }
[[ "$EVERY" =~ ^[0-9]+(s|min|h)$ ]] || { echo "install-watch-timer: --every like 10min" >&2; exit 2; }

NAME="aiq-watch-${REPO//\//-}"
UNIT_DIR="$HOME/.config/systemd/user"
if [[ $UNINSTALL == 1 ]]; then
  systemctl --user disable --now "$NAME.timer" 2>/dev/null || true
  rm -f "$UNIT_DIR/$NAME.service" "$UNIT_DIR/$NAME.timer"
  systemctl --user daemon-reload
  echo "install-watch-timer: removed $NAME"
  exit 0
fi

GH="$(command -v gh)" || { echo "install-watch-timer: gh not on PATH" >&2; exit 1; }
"$GH" workflow view watch.yml -R "$REPO" >/dev/null || { echo "install-watch-timer: $REPO has no watch.yml (or gh can't see it)" >&2; exit 1; }

mkdir -p "$UNIT_DIR"
cat > "$UNIT_DIR/$NAME.service" <<UNIT
# Installed by AI-Queue runner/install-watch-timer.sh
[Unit]
Description=AI-Queue: start the CI-wake watcher on $REPO

[Service]
Type=oneshot
ExecStart=$GH workflow run watch.yml -R $REPO
UNIT
cat > "$UNIT_DIR/$NAME.timer" <<UNIT
# Installed by AI-Queue runner/install-watch-timer.sh
[Unit]
Description=AI-Queue: CI-wake watcher on $REPO every $EVERY

[Timer]
OnBootSec=2min
OnUnitActiveSec=$EVERY
RandomizedDelaySec=30s

[Install]
WantedBy=timers.target
UNIT
systemctl --user daemon-reload
systemctl --user enable --now "$NAME.timer"
echo "install-watch-timer: $NAME.timer every $EVERY -> gh workflow run watch.yml -R $REPO"
