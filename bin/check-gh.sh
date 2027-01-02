#!/usr/bin/env bash
# Before the agent starts: does `gh` work in this job? A job with a token broker puts its own `gh`
# wrapper first on PATH (broker-token.mjs --install). On a runner that has another wrapper the two can
# end up running each other, and then the review or the PR's label is lost at the very end.
#
#   check-gh.sh <owner/name>
#
# One read of the job's repo, with the job's own PATH and token. On failure it writes `error=<why>` to
# $GITHUB_OUTPUT (finish.mjs shows it) and exits 1.
# AIQ_GH_RETRY_SECONDS (default 5): pause between the three tries.
set -uo pipefail
REPO="${1:?owner/name}"
[[ -n "${GH_TOKEN:-}" ]] || unset GH_TOKEN
export GH_PROMPT_DISABLED=1

out=""
for try in 1 2 3; do
  if out="$(timeout 60 gh api "repos/$REPO" --silent 2>&1)"; then
    echo "check-gh: gh works here and can read $REPO"
    exit 0
  fi
  [[ $try == 3 ]] || sleep "${AIQ_GH_RETRY_SECONDS:-5}"
done

printf '%s\n' "$out" | tail -n 20
type -a gh || true
why="gh doesn't work on this runner (it couldn't read $REPO), so the agent was not started; the job log has gh's message and every gh on PATH. Another gh wrapper on the runner may clash with AI-Queue's"
echo "::error title=gh doesn't work::$why"
[[ -z "${GITHUB_OUTPUT:-}" ]] || echo "error=$why" >> "$GITHUB_OUTPUT"
exit 1
