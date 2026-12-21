#!/usr/bin/env bash
# Install the runner governor on this host: a systemd user timer that runs bin/governor.mjs, which
# sets how many agent runners listen from your pace command and records the board header and the
# aiq-paused runner labels it wants. It makes no GitHub call and needs no gh login (#46): the
# control repo's watch job applies the labels and header (bin/governor-apply.mjs), so that job's
# aiq-control runner must be on this host.
#
#   runner/install-governor.sh --pace 'node /path/pace-cap.mjs' [--pace-cwd DIR] \
#     --group claude=aiq-runner-host-agent-1,aiq-runner-host-agent-2 [--group grok=...] \
#     [--board owner/3 ...] [--fleet claude=owner/control:claude-agent] [--timezone America/New_York] \
#     [--every 3min] [--uninstall]
#
# --fleet: count that AI's runners in the header from GitHub (all hosts' runners with the label on
# the repo) instead of this host's --group units.
# --timezone: the zone the header's times are shown in (default: this host's). The pace command's
# argv is split on spaces. Re-running rewrites the config and keeps the timer.
# The header is the project's short description: pin the board's status update panel to keep it in
# view while you look at the board.
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"

PACE="" PACE_CWD="" TZ_NAME="" EVERY="3min" UNINSTALL=0
AI_GROUPS=() BOARDS=() FLEETS=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --pace) PACE="$2"; shift 2 ;;
    --pace-cwd) PACE_CWD="$2"; shift 2 ;;
    --group) AI_GROUPS+=("$2"); shift 2 ;;
    --board) BOARDS+=("$2"); shift 2 ;;
    --fleet) FLEETS+=("$2"); shift 2 ;;
    --timezone) TZ_NAME="$2"; shift 2 ;;
    --every) EVERY="$2"; shift 2 ;;
    --uninstall) UNINSTALL=1; shift ;;
    *) echo "install-governor: unknown argument $1" >&2; exit 2 ;;
  esac
done

UNIT_DIR="$HOME/.config/systemd/user"
if [[ $UNINSTALL == 1 ]]; then
  systemctl --user disable --now aiq-governor.timer 2>/dev/null || true
  rm -f "$UNIT_DIR/aiq-governor.service" "$UNIT_DIR/aiq-governor.timer"
  systemctl --user daemon-reload
  echo "install-governor: removed (runners keep their current state; start any stopped ones by hand)"
  exit 0
fi
[[ -n "$PACE" && ${#AI_GROUPS[@]} -gt 0 ]] || { echo "install-governor: --pace and at least one --group are required" >&2; exit 2; }
[[ "$EVERY" =~ ^[0-9]+(s|min)$ ]] || { echo "install-governor: --every like 3min" >&2; exit 2; }
NODE="$(command -v node)" || { echo "install-governor: node not on PATH" >&2; exit 1; }

CONFIG="$HOME/.config/ai-queue/governor.json"
mkdir -p "$(dirname "$CONFIG")"
PACE="$PACE" PACE_CWD="$PACE_CWD" TZ_NAME="$TZ_NAME" "$NODE" - "$CONFIG" "${AI_GROUPS[@]/#/g:}" "${BOARDS[@]/#/b:}" "${FLEETS[@]/#/f:}" <<'JS'
const fs = require("fs");
const [file, ...rest] = process.argv.slice(2);
const tz = process.env.TZ_NAME || Intl.DateTimeFormat().resolvedOptions().timeZone;
try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); } catch { console.error(`install-governor: unknown timezone ${tz}`); process.exit(2); }
const cfg = { pace: process.env.PACE.split(" ").filter(Boolean), groups: {}, boards: [], timezone: tz };
if (process.env.PACE_CWD) cfg.paceCwd = process.env.PACE_CWD;
for (const a of rest) {
  if (a.startsWith("g:")) {
    const [ai, units] = a.slice(2).split("=");
    if (!/^[a-z][a-z0-9-]*$/.test(ai || "") || !units) { console.error(`install-governor: --group ai=unit,unit (got ${a.slice(2)})`); process.exit(2); }
    cfg.groups[ai] = units.split(",").map((u) => u.replace(/\.service$/, "")).filter(Boolean);
  } else if (a.startsWith("b:")) {
    const m = a.slice(2).match(/^([A-Za-z0-9_.-]+)\/(\d+)$/);
    if (!m) { console.error(`install-governor: --board owner/number (got ${a.slice(2)})`); process.exit(2); }
    cfg.boards.push({ owner: m[1], number: Number(m[2]) });
  } else if (a.startsWith("f:")) {
    const m = a.slice(2).match(/^([a-z][a-z0-9-]*)=([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?::([A-Za-z0-9_.-]+))?$/);
    if (!m) { console.error(`install-governor: --fleet ai=owner/repo[:label] (got ${a.slice(2)})`); process.exit(2); }
    (cfg.fleet ??= {})[m[1]] = { repo: m[2], label: m[3] || `${m[1]}-agent` };
  }
}
fs.writeFileSync(file, JSON.stringify(cfg, null, 1) + "\n");
console.log(`install-governor: config ${file} (timezone ${tz}; groups ${Object.keys(cfg.groups).join(", ")}; boards ${cfg.boards.map((b) => `${b.owner}/${b.number}`).join(", ") || "none"})`);
JS

mkdir -p "$UNIT_DIR"
cat > "$UNIT_DIR/aiq-governor.service" <<UNIT
# Installed by AI-Queue runner/install-governor.sh
[Unit]
Description=AI-Queue runner governor (pace -> listening runners, board header)

[Service]
Type=oneshot
Environment=PATH=$(dirname "$NODE"):/usr/bin:/bin
ExecStart=$NODE $HERE/bin/governor.mjs --config $CONFIG
UNIT
cat > "$UNIT_DIR/aiq-governor.timer" <<UNIT
# Installed by AI-Queue runner/install-governor.sh
[Unit]
Description=AI-Queue runner governor every $EVERY

[Timer]
OnBootSec=1min
OnUnitActiveSec=$EVERY

[Install]
WantedBy=timers.target
UNIT
systemctl --user daemon-reload
systemctl --user enable --now aiq-governor.timer
echo "install-governor: aiq-governor.timer every $EVERY. Dry run: node $HERE/bin/governor.mjs --dry-run"
echo "install-governor: the header is each board's short description; pin the board's status update panel to keep it in view."
echo "install-governor: the control repo's watch job writes the header and runner labels (every ~10 min, with secret AIQ_BOARD_TOKEN); it needs an aiq-control runner on this host."
