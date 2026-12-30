#!/usr/bin/env bash
# Creates your private AI-Queue control repo from template/control-repo and sets its variables.
#
#   new-control-repo.sh --repo OWNER/NAME [--allowed "o/a,o/b"] [--runner-labels '["claude-agent"]']
#                       [--board [--board-title "AI Queue"] | --project-owner LOGIN --project-number N]
#                       [--overwrite] [--dry-run]
#
# --board sets up the Projects board (bin/setup-board.mjs): it creates a private project titled
# --board-title (default "AI Queue") under OWNER, or reuses one with that title, or uses
# --project-number when given; makes sure the Agent field has every column; links it to the repo.
# Needs the gh `project` scope. --project-owner defaults to OWNER.
#
# The repo is created PRIVATE. If it already exists, it must be private: the script then updates the
# template files (in one commit). Variables you give no option for stay as they are; an empty value
# (--allowed "") clears one. If a template file was changed in the control repo since the last update,
# it lists the file and stops; --overwrite replaces those files with the template's.
# Needs: gh logged in with rights to create repos under OWNER, git.
set -euo pipefail
HERE="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
TEMPLATE="$(dirname "$HERE")/template/control-repo"

REPO="" ALLOWED="" P_OWNER="" P_NUMBER="" LABELS="" DRY=0 OVERWRITE=0 BOARD=0 BOARD_TITLE="AI Queue"
declare -A given=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo) REPO="$2"; shift 2 ;;
    --allowed) ALLOWED="$2"; given[allowed]=1; shift 2 ;;
    --project-owner) P_OWNER="$2"; given[board]=1; shift 2 ;;
    --project-number) P_NUMBER="$2"; given[board]=1; shift 2 ;;
    --runner-labels) LABELS="$2"; given[labels]=1; shift 2 ;;
    --board) BOARD=1; given[board]=1; shift ;;
    --board-title) BOARD_TITLE="$2"; shift 2 ;;
    --overwrite) OVERWRITE=1; shift ;;
    --dry-run) DRY=1; shift ;;
    -h|--help) sed -n '2,18p' "$0"; exit 0 ;;
    *) echo "new-control-repo: unknown argument $1" >&2; exit 2 ;;
  esac
done
[[ "$REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || { echo "new-control-repo: --repo OWNER/NAME required" >&2; exit 2; }
[[ -z "$P_NUMBER" || "$P_NUMBER" =~ ^[0-9]+$ ]] || { echo "new-control-repo: --project-number must be a number" >&2; exit 2; }
[[ -z "$P_OWNER" || -n "$P_NUMBER" || $BOARD == 1 ]] || { echo "new-control-repo: --project-owner needs --project-number (or --board)" >&2; exit 2; }
[[ $BOARD == 0 || -n "$P_OWNER" ]] || P_OWNER="${REPO%%/*}"
[[ -z "$P_NUMBER" || -n "$P_OWNER" ]] || { echo "new-control-repo: --project-number needs --project-owner (or --board): whose board is it?" >&2; exit 2; }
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
default() { if [[ $exists == 1 ]]; then echo "unchanged"; else echo "$1"; fi; }
if [[ -n "${given[allowed]:-}" ]]; then echo "  allowed repos: ${ALLOWED:-any}"; else echo "  allowed repos: $(default any)"; fi
if [[ -z "${given[board]:-}" ]]; then echo "  board: $(default none)"
elif [[ $BOARD == 1 ]]; then echo "  board: set up ${P_NUMBER:+#$P_NUMBER}${P_NUMBER:-\"$BOARD_TITLE\"} under $P_OWNER"
else echo "  board: ${P_OWNER:+$P_OWNER/#$P_NUMBER}${P_OWNER:-none}"; fi
if [[ -n "${given[labels]:-}" ]]; then echo "  runner labels: ${LABELS:-default [\"claude-agent\"]}"; else echo "  runner labels: $(default 'default ["claude-agent"]')"; fi
BOARD_ARGS=()
if [[ -n "$P_NUMBER" ]]; then BOARD_ARGS=(--number "$P_NUMBER"); else BOARD_ARGS=(--create "$BOARD_TITLE"); fi

# The template goes into a clone first, so an edited file stops the script before it changes anything.
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
update=0
if [[ $exists == 1 ]] && gh api "repos/$REPO/commits?per_page=1" >/dev/null 2>&1; then
  update=1
  git clone --quiet "https://github.com/$REPO.git" "$work/repo"
  # What this script pushed last. Without such a commit, every file that differs counts as edited.
  last="$(git -C "$work/repo" log -1 --format=%H --grep='^AI-Queue control repo template ([a-z0-9]*)$')"
  edited=()
  while IFS= read -r f; do
    if [[ ! -f "$work/repo/$f" ]]; then
      # New in the template, or removed or renamed here since?
      if [[ -n "$last" ]] && git -C "$work/repo" cat-file -e "$last:$f" 2>/dev/null; then edited+=("$f (removed)"); fi
      continue
    fi
    cmp -s "$TEMPLATE/$f" "$work/repo/$f" && continue
    [[ -n "$last" ]] && git -C "$work/repo" diff --quiet "$last" HEAD -- "$f" && continue
    edited+=("$f")
  done < <(cd "$TEMPLATE" && find . -type f -printf '%P\n' | sort)
  if [[ ${#edited[@]} -gt 0 ]]; then
    echo "new-control-repo: changed in $REPO, and different from the template:"
    printf '  %s\n' "${edited[@]}"
    if [[ $OVERWRITE == 0 ]]; then
      for f in "${edited[@]}"; do [[ -f "$work/repo/$f" ]] || continue; git -C "$work/repo" --no-pager diff --no-index -- "$f" "$TEMPLATE/$f" || true; done
      echo "new-control-repo: stopped, nothing changed. --overwrite drops the lines marked -. Most such edits can be a repo variable instead (README, Settings)." >&2
      exit 4
    fi
    echo "  --overwrite: these get the template's version"
  fi
else
  git init --quiet -b main "$work/repo"
  git -C "$work/repo" remote add origin "https://github.com/$REPO.git"
fi
cp -R "$TEMPLATE/." "$work/repo/"
git -C "$work/repo" add -A

if [[ $DRY == 1 ]]; then
  if [[ $update == 1 ]]; then git -C "$work/repo" --no-pager diff --cached --stat; fi
  if [[ $BOARD == 1 ]]; then
    node "$HERE/setup-board.mjs" --owner "$P_OWNER" "${BOARD_ARGS[@]}" --link-repo "$REPO" --dry-run | sed '$d'
  fi
  echo "new-control-repo: dry run, nothing changed"; exit 0
fi

if [[ $exists == 0 ]]; then
  gh repo create "$REPO" --private --description "Private AI-Queue control repo: agent runs, logs and runners" >/dev/null
fi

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
# Only what an option names: a rerun must not undo settings.
if [[ -n "${given[allowed]:-}" ]]; then setvar AIQ_ALLOWED_REPOS "$ALLOWED"; fi
if [[ -n "${given[board]:-}" ]]; then
  setvar AIQ_PROJECT_OWNER "$P_OWNER"
  setvar AIQ_PROJECT_NUMBER "$P_NUMBER"
fi
if [[ -n "${given[labels]:-}" ]]; then setvar AIQ_RUNNER_LABELS "$LABELS"; fi
board_next() {
  [[ -n "$P_NUMBER" ]] || { echo "none. Re-run with --board to set one up."; return; }
  echo "$P_OWNER #$P_NUMBER is set$([[ $BOARD == 0 ]] || echo " (setup-board added a Board view with columns by Agent)"). Board moves use secret AIQ_BOARD_TOKEN (a classic PAT with project, plus repo, read:org and read:discussion for private repos) when set, else the runner host's gh, which then needs the project scope (gh auth refresh -s project)."
}
if [[ $update == 1 ]]; then
  echo "new-control-repo: $REPO is up to date"
  [[ -z "${given[board]:-}" ]] || echo "  Board: $(board_next)"
  echo "  No runners or watcher yet? docs/setup-with-ai.md, steps 3 to 6."
  exit 0
fi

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
  2. Board: $(board_next)
  3. Optional GitHub App: secrets AIQ_APP_ID and AIQ_APP_PRIVATE_KEY on $REPO.
  4. gh workflow run agent.yml -R $REPO -f repo=owner/name -f issue=N
EOF
