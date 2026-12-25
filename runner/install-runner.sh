#!/usr/bin/env bash
# Registers one self-hosted Actions runner that ONLY takes agent jobs, and runs it as a systemd user
# service. One runner = one concurrent agent job ("slot"); install more with different --name values.
#
#   install-runner.sh --repo OWNER/REPO --name NAME [--labels claude-agent] [--dir DIR] [--work DIR]
#                     [--path-prepend "DIR:DIR"] [--cache-dir DIR] [--git-seeds "CLONE:CLONE"]
#                     [--version X.Y.Z] [--dry-run]
#
# - --repo must be a PRIVATE repo: never attach a self-hosted runner to a public one.
# - The runner is registered with --no-default-labels, so it has only the labels you give it and
#   no workflow that asks for `self-hosted` (or `linux`, `x64`) can land on it.
# - --path-prepend puts the agent CLIs (claude, grok, node) on the jobs' PATH (set on the unit). The service
#   does not read your login shell, so nvm / ~/.local/bin paths must be listed here.
# - --cache-dir (default: aiq-cache beside the runner dir) holds the per-host git and dependency
#   cache shared by this host's runners; keep it on the work dir's filesystem. --git-seeds lists
#   existing local clones the git cache may be seeded from on first use (read only).
# - Needs: gh logged in with admin on the repo (for the registration token), curl, tar, systemd --user.
#
# This is the quick-start mode, NOT hardened: jobs run as you and can read everything you can. The
# recommended setup is the hardened mode (a dedicated runner user and GitHub App tokens, run with
# sudo): `install-runner.sh --user <name> --auth app ...` and `--check`. See docs/runner-setup.md.
#
# Unit name: aiq-runner-<name>.service. Stop = the runner goes offline (a job in progress is
# cancelled). To drain instead (finish the current job, take no new ones), remove the runner's label:
#   gh api -X DELETE repos/OWNER/REPO/actions/runners/<id>/labels/<label>
set -euo pipefail

# Hardened mode (--user / --check / --print-env) lives in runner/install-runner-hardened.sh.
for a in "$@"; do
  case "$a" in --user|--check|--print-env) exec bash "$(cd "$(dirname "$0")" && pwd)/install-runner-hardened.sh" "$@" ;; esac
done

REPO="" NAME="" LABELS="claude-agent" DIR="" WORK="" PATH_PREPEND="" VERSION="" DRY=0 CACHE_DIR="" SEEDS=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo) REPO="$2"; shift 2 ;;
    --name) NAME="$2"; shift 2 ;;
    --labels) LABELS="$2"; shift 2 ;;
    --dir) DIR="$2"; shift 2 ;;
    --work) WORK="$2"; shift 2 ;;
    --path-prepend) PATH_PREPEND="$2"; shift 2 ;;
    --version) VERSION="$2"; shift 2 ;;
    --cache-dir) CACHE_DIR="$2"; shift 2 ;;
    --git-seeds) SEEDS="$2"; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    -h|--help) sed -n '2,25p' "$0"; exit 0 ;;
    *) echo "install-runner: unknown argument $1" >&2; exit 2 ;;
  esac
done
[[ "$REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || { echo "install-runner: --repo OWNER/REPO required" >&2; exit 2; }
[[ "$NAME" =~ ^[A-Za-z0-9_.-]+$ ]] || { echo "install-runner: --name required (letters, digits, . _ -)" >&2; exit 2; }
[[ "$LABELS" =~ ^[A-Za-z0-9_.,-]+$ ]] || { echo "install-runner: bad --labels" >&2; exit 2; }
DIR="${DIR:-$HOME/aiq-runners/$NAME}"
WORK="${WORK:-$DIR/_work}"
UNIT="aiq-runner-$NAME.service"
CACHE_DIR="${CACHE_DIR:-$(dirname "$DIR")/aiq-cache}"

vis="$(gh repo view "$REPO" --json visibility -q .visibility)"
if [[ "$vis" != "PRIVATE" && "$vis" != "INTERNAL" ]]; then
  echo "install-runner: $REPO is $vis. Self-hosted agent runners must only serve private repos." >&2
  exit 3
fi
if [[ -z "$VERSION" ]]; then
  VERSION="$(gh api repos/actions/runner/releases/latest -q .tag_name)"; VERSION="${VERSION#v}"
fi
case "$(uname -m)" in x86_64) ARCH=x64 ;; aarch64|arm64) ARCH=arm64 ;; *) echo "install-runner: unsupported arch" >&2; exit 2 ;; esac

echo "install-runner: $NAME -> $REPO, labels [$LABELS] only, runner $VERSION ($ARCH)"
echo "  dir $DIR, work $WORK, unit $UNIT"
[[ -n "$PATH_PREPEND" ]] && echo "  PATH prepend: $PATH_PREPEND"
echo "  cache: $CACHE_DIR${SEEDS:+ (git seeds: $SEEDS)}"
if [[ "$DRY" == 1 ]]; then echo "install-runner: dry run, nothing changed"; exit 0; fi

[[ -e "$DIR/.runner" ]] && { echo "install-runner: $DIR is already a configured runner" >&2; exit 4; }
mkdir -p "$DIR" "$WORK"
cd "$DIR"
if [[ ! -x ./config.sh ]]; then
  tgz="actions-runner-linux-$ARCH-$VERSION.tar.gz"
  curl -fsSL -o "$tgz" "https://github.com/actions/runner/releases/download/v$VERSION/$tgz"
  tar xzf "$tgz" && rm -f "$tgz"
fi

TOKEN="$(gh api -X POST "repos/$REPO/actions/runners/registration-token" -q .token)"
./config.sh --unattended --url "https://github.com/$REPO" --token "$TOKEN" \
  --name "$NAME" --labels "$LABELS" --no-default-labels --work "$WORK" --replace
unset TOKEN

# Jobs inherit the listener's PATH (current runners don't apply .path to jobs), so it is set on the
# unit itself; .path is kept in step for runner versions that do read it.
base_path="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
RUN_PATH="${PATH_PREPEND:+$PATH_PREPEND:}$base_path"
echo "$RUN_PATH" > .path

mkdir -p "$HOME/.config/systemd/user"
cat > "$HOME/.config/systemd/user/$UNIT" <<EOF
# AI-Queue agent runner $NAME for $REPO: labels [$LABELS] only (installed by runner/install-runner.sh).
[Unit]
Description=AI-Queue agent runner ($NAME)
After=network-online.target

[Service]
Type=simple
WorkingDirectory=$DIR
ExecStart=$DIR/run.sh
Environment=PATH=$RUN_PATH
# Per-host git and dependency cache, shared by this host's runners. Beside the runner, so it is
# on the same filesystem as the work dir (the dependency cache uses hardlinks).
Environment=AIQ_CACHE_DIR=$CACHE_DIR
${SEEDS:+Environment=AIQ_GIT_SEEDS=$SEEDS
}# Optional secrets for jobs, e.g. CLAUDE_CODE_OAUTH_TOKEN from \`claude setup-token\` (a long-lived
# login for unattended runs) or XAI_API_KEY for Grok Build. Keep it mode 600; the '-' means the file may be absent.
EnvironmentFile=-%h/.config/ai-queue/runner.env
Restart=always
RestartSec=10
# control-group: stopping the unit stops the listener AND the job it runs, so no orphan listener
# keeps a duplicate session open.
KillMode=control-group
TimeoutStopSec=2min

[Install]
WantedBy=default.target
EOF
systemctl --user daemon-reload
systemctl --user enable --now "$UNIT"
sleep 3
systemctl --user --no-pager --lines=5 status "$UNIT" || true
echo "install-runner: done. Check: gh api repos/$REPO/actions/runners -q '.runners[]|select(.name==\"$NAME\")|.status'"
