#!/usr/bin/env bash
# Before the agent starts: can this job push to its repo? Without this, an agent works for an hour and
# only then finds out that nobody can get its work.
#
#   check-push.sh <repo-dir> <owner/name>
#
# A dry-run push of a branch that doesn't exist: GitHub checks write access when the push connects, and
# nothing is created. It uses whatever credentials git has in this checkout and environment, so it also
# catches a runner whose own credential helper replaces the job's token.
# On failure it writes `error=<why>` to $GITHUB_OUTPUT (finish.mjs shows it) and exits 1.
# AIQ_PUSH_RETRY_SECONDS (default 5): pause between the three tries.
set -uo pipefail
DIR="${1:?repo dir}"; REPO="${2:?owner/name}"
[[ -n "${GH_TOKEN:-}" ]] || unset GH_TOKEN
export GIT_TERMINAL_PROMPT=0

out=""
for try in 1 2 3; do
  # --no-verify: the repo's pre-push hook may run its whole test suite.
  if out="$(timeout 60 git -C "$DIR" push --dry-run --no-verify origin "HEAD:refs/heads/aiq-push-check-$$" 2>&1)"; then
    echo "check-push: this runner can push to $REPO"
    exit 0
  fi
  [[ $try == 3 ]] || sleep "${AIQ_PUSH_RETRY_SECONDS:-5}"
done

printf '%s\n' "$out" | tail -n 20
if grep -qiE 'could not read (Username|Password)|Authentication failed|Permission.* denied|Write access|not granted|Repository not found|error: 40[13]|was archived' <<< "$out"; then
  why="this runner can't push to $REPO, so the agent was not started. Give the job's login write access: the GitHub App must be installed on that repo with Contents: write, and a credential helper on the runner must cover it too"
else
  why="the push check for $REPO failed three times, so the agent was not started; the job log has git's message"
fi
echo "::error title=No push access::$why"
[[ -z "${GITHUB_OUTPUT:-}" ]] || echo "error=$why" >> "$GITHUB_OUTPUT"
exit 1
