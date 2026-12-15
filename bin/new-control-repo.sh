#!/usr/bin/env bash
# Creates your private AI-Queue control repo from template/control-repo and sets its variables.
#
#   new-control-repo.sh --repo OWNER/NAME [--allowed "o/a,o/b"] [--project-owner LOGIN --project-number N]
#                       [--runner-labels '["claude-agent"]'] [--dry-run]
#
# The repo is created PRIVATE. If it already exists, it must be private: the script then only
# updates the template files (in one commit) and the variables.
# Needs: gh logged in with rights to create repos under OWNER, git.
set -euo pipefail
HERE="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
TEMPLATE="$(dirname "$HERE")/template/control-repo"

REPO="" ALLOWED="" P_OWNER="" P_NUMBER="" LABELS="" DRY=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo) REPO="$2"; shift 2 ;;
    --allowed) ALLOWED="$2"; shift 2 ;;
    --project-owner) P_OWNER="$2"; shift 2 ;;
    --project-number) P_NUMBER="$2"; shift 2 ;;
    --runner-labels) LABELS="$2"; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
    *) echo "new-control-repo: unknown argument $1" >&2; exit 2 ;;
  esac
done
[[ "$REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || { echo "new-control-repo: --repo OWNER/NAME required" >&2; exit 2; }
[[ -z "$P_NUMBER" || "$P_NUMBER" =~ ^[0-9]+$ ]] || { echo "new-control-repo: --project-number must be a number" >&2; exit 2; }
[[ -z "$P_OWNER" || -n "$P_NUMBER" ]] || { echo "new-control-repo: --project-owner needs --project-number" >&2; exit 2; }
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
echo "  board: ${P_OWNER:+$P_OWNER/#$P_NUMBER}${P_OWNER:-none}"
echo "  runner labels: ${LABELS:-default [\"claude-agent\"]}"
if [[ $DRY == 1 ]]; then echo "new-control-repo: dry run, nothing changed"; exit 0; fi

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
  2. Optional board field: see docs/pilot.md ("Board field").
  3. Optional GitHub App: secrets AIQ_APP_ID and AIQ_APP_PRIVATE_KEY on $REPO.
  4. gh workflow run agent.yml -R $REPO -f repo=owner/name -f issue=N
EOF
