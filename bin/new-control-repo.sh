#!/usr/bin/env bash
# Creates your private AI-Queue control repo from template/control-repo and sets its variables.
#
#   new-control-repo.sh --repo OWNER/NAME [--allowed "o/a,o/b"] [--runner-labels '["claude-agent"]']
#                       [--board [--board-title "AI Queue"] | --project-owner LOGIN --project-number N]
#                       [--dry-run]
#
# --board sets up the Projects board (bin/setup-board.mjs): it creates a private project titled
# --board-title (default "AI Queue") under OWNER, or reuses one with that title, or uses
# --project-number when given; makes sure the Agent field has every column; links it to the repo.
# Needs the gh `project` scope. --project-owner defaults to OWNER.
#
# The repo is created PRIVATE. If it already exists, it must be private: the script then only
# updates the template files (in one commit) and the variables.
# Needs: gh logged in with rights to create repos under OWNER, git.
set -euo pipefail
HERE="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
TEMPLATE="$(dirname "$HERE")/template/control-repo"

REPO="" ALLOWED="" P_OWNER="" P_NUMBER="" LABELS="" DRY=0 BOARD=0 BOARD_TITLE="AI Queue"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo) REPO="$2"; shift 2 ;;
    --allowed) ALLOWED="$2"; shift 2 ;;
    --project-owner) P_OWNER="$2"; shift 2 ;;
    --project-number) P_NUMBER="$2"; shift 2 ;;
    --runner-labels) LABELS="$2"; shift 2 ;;
    --board) BOARD=1; shift ;;
    --board-title) BOARD_TITLE="$2"; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
    *) echo "new-control-repo: unknown argument $1" >&2; exit 2 ;;
  esac
done
[[ "$REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || { echo "new-control-repo: --repo OWNER/NAME required" >&2; exit 2; }
[[ -z "$P_NUMBER" || "$P_NUMBER" =~ ^[0-9]+$ ]] || { echo "new-control-repo: --project-number must be a number" >&2; exit 2; }
[[ -z "$P_OWNER" || -n "$P_NUMBER" || $BOARD == 1 ]] || { echo "new-control-repo: --project-owner needs --project-number (or --board)" >&2; exit 2; }
[[ $BOARD == 0 || -n "$P_OWNER" ]] || P_OWNER="${REPO%%/*}"
[[ -d "$TEMPLATE" ]] || { echo "new-control-repo: template not found at $TEMPLATE" >&2; exit 2; }

exists=0
if vis="$(gh repo view "$REPO" --json visibility -q .visibility 2>/dev/null)"; then
  exists=1
  if [[ "$vis" != PRIVATE && "$vis" != INTERNAL ]]; then
    echo "new-control-repo: $REPO exists and is $vis. A control repo must be private." >&2
    exit 3
  fi
fi

echo "new-control-repo: $REPO ($([[ $exists == 1 ]] && echo "exists, private: update" || echo "create private"))"
echo "  allowed repos: ${ALLOWED:-any}"
if [[ $BOARD == 1 ]]; then echo "  board: set up ${P_NUMBER:+#$P_NUMBER}${P_NUMBER:-\"$BOARD_TITLE\"} under $P_OWNER"
else echo "  board: ${P_OWNER:+$P_OWNER/#$P_NUMBER}${P_OWNER:-none}"; fi
echo "  runner labels: ${LABELS:-default [\"claude-agent\"]}"
BOARD_ARGS=()
if [[ -n "$P_NUMBER" ]]; then BOARD_ARGS=(--number "$P_NUMBER"); else BOARD_ARGS=(--create "$BOARD_TITLE"); fi
if [[ $DRY == 1 ]]; then
  if [[ $BOARD == 1 ]]; then
    node "$HERE/setup-board.mjs" --owner "$P_OWNER" "${BOARD_ARGS[@]}" --link-repo "$REPO" --dry-run | sed '$d'
  fi
  echo "new-control-repo: dry run, nothing changed"; exit 0
fi

if [[ $exists == 0 ]]; then
  gh repo create "$REPO" --private --description "Private AI-Queue control repo: agent runs, logs and runners" >/dev/null
fi

work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
if [[ $exists == 1 ]] && gh api "repos/$REPO/commits?per_page=1" >/dev/null 2>&1; then
  git clone --quiet "https://github.com/$REPO.git" "$work/repo"
else
  git init --quiet -b main "$work/repo"
  git -C "$work/repo" remote add origin "https://github.com/$REPO.git"
fi
cp -R "$TEMPLATE/." "$work/repo/"
git -C "$work/repo" add -A
if git -C "$work/repo" diff --cached --quiet; then
  echo "new-control-repo: template files already up to date"
else
  git -C "$work/repo" commit --quiet -m "AI-Queue control repo template ($(git -C "$(dirname "$HERE")" rev-parse --short HEAD 2>/dev/null || echo unknown))"
  git -C "$work/repo" push --quiet origin HEAD
  echo "new-control-repo: template pushed"
fi

if [[ $BOARD == 1 ]]; then
  board_out="$(node "$HERE/setup-board.mjs" --owner "$P_OWNER" "${BOARD_ARGS[@]}" --link-repo "$REPO")" || exit 1
  printf '%s\n' "$board_out" | sed '$d'
  P_NUMBER="$(printf '%s\n' "$board_out" | tail -1)"
fi

setvar() { # name value; an empty value deletes the variable
  if [[ -n "$2" ]]; then gh variable set "$1" -R "$REPO" --body "$2" >/dev/null
  else gh variable delete "$1" -R "$REPO" >/dev/null 2>&1 || true; fi
}
setvar AIQ_ALLOWED_REPOS "$ALLOWED"
setvar AIQ_PROJECT_OWNER "$P_OWNER"
setvar AIQ_PROJECT_NUMBER "$P_NUMBER"
setvar AIQ_RUNNER_LABELS "$LABELS"

cat <<EOF
new-control-repo: done. Next:
  1. A runner (on the machine whose Claude and git logins the agent should use):
       runner/install-runner.sh --repo $REPO --name <host>-agent-1 \\
         --path-prepend "\$HOME/.local/bin:\$(dirname "\$(command -v node)")"
     and one light runner for the CI-wake watcher (short gh calls only):
       runner/install-runner.sh --repo $REPO --name <host>-control-1 --labels aiq-control \\
         --path-prepend "\$(dirname "\$(command -v node)")"
     and a timer that starts the watcher on time (GitHub's cron is best effort):
       runner/install-watch-timer.sh --repo $REPO
  2. Board: $([[ -n "$P_NUMBER" ]] && echo "$P_OWNER #$P_NUMBER is set (setup-board added a Board view with columns by Agent). Board moves use secret AIQ_BOARD_TOKEN (a classic PAT with only the project scope) when set, else the runner host's gh, which then needs the project scope (gh auth refresh -s project)." || echo "none. Re-run with --board to set one up.")
  3. Optional GitHub App: secrets AIQ_APP_ID and AIQ_APP_PRIVATE_KEY on $REPO.
  4. gh workflow run agent.yml -R $REPO -f repo=owner/name -f issue=N
EOF
