#!/usr/bin/env bash
# After the agent: commits it made that never reached GitHub are saved before cleanup deletes them.
#
#   keep-unpushed.sh <repo-dir> <auth: host|self|app>
#
# Writes to $AIQ_OUT_DIR, so they travel with the transcript:
#   work.bundle     the commits (get them back: git fetch work.bundle 'refs/aiq-kept/*:refs/heads/kept/*')
#   unpushed.txt    one line per branch, for finish.mjs: "<branch> <commit> <number of commits>"
#   unpushed-state  for finish.mjs, where the commits are: "artifact", "runner <folder>" or "failed"
# A bundle can't be redacted. When the outgoing commits look like they hold a secret (scan-commits.mjs),
# it goes to <cache>/kept/<run id>-<attempt> on this machine instead (keep-transcript.sh prunes it).
# auth=self/app: the clone is this job's, so every local branch and worktree counts.
# auth=host: the clone is shared with other jobs on the machine, so only these count: worktrees under
# this job's workspace, worktrees elsewhere that the transcript shows the agent adding, and branches
# whose tip this checkout's HEAD has been at.
# Uncommitted changes are not saved. Never fails the job.
set -uo pipefail
HERE="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
DIR="${1:?repo dir}"; AUTH="${2:-}"
: "${AIQ_OUT_DIR:?AIQ_OUT_DIR is required}"
# Without its own .git, git would answer for a parent directory's repo.
[[ -e "$DIR/.git" ]] && git -C "$DIR" rev-parse --git-dir >/dev/null 2>&1 || exit 0
export GIT_TERMINAL_PROMPT=0
WORKSPACE="$(dirname "$(realpath "$DIR")")"
rm -f "$AIQ_OUT_DIR/work.bundle" "$AIQ_OUT_DIR/unpushed.txt" "$AIQ_OUT_DIR/unpushed-state"

# `git push` already updates these; this is for work pushed another way. Never prune: a branch merged
# and deleted during the job was still delivered.
timeout 60 git -C "$DIR" fetch --quiet --no-prune origin '+refs/heads/*:refs/remotes/origin/*' 2>/dev/null \
  || echo "keep-unpushed: couldn't refresh from GitHub; using what this checkout knows"

declare -A tips=()   # commit -> name
wt=""
added_by_agent() { # path: did a command of this job's agent add a worktree there?
  # Not a pipe: grep -q stops at the first match, so the writer gets SIGPIPE and pipefail fails the test.
  grep -q 'worktree add' < <(grep -F -- "$1" "$AIQ_OUT_DIR/transcript.jsonl" 2>/dev/null)
}
add_worktree() { # path, commit, branch ("" when detached)
  [[ -n "$1" && -n "$2" ]] || return 0
  [[ "$AUTH" != host || "$1" == "$WORKSPACE"/* ]] || added_by_agent "$1" || return 0
  tips[$2]="${3:-detached-${2:0:8}}"
}
sha="" branch=""
while IFS= read -r line; do
  case "$line" in
    "worktree "*) wt="${line#worktree }" ;;
    "HEAD "*) sha="${line#HEAD }" ;;
    "branch "*) branch="${line#branch refs/heads/}" ;;
    "") add_worktree "$wt" "$sha" "$branch"; wt="" sha="" branch="" ;;
  esac
done < <(git -C "$DIR" worktree list --porcelain; echo)
declare -A visited=()   # commits this checkout's HEAD has been at
if [[ "$AUTH" == host ]]; then
  while read -r sha; do visited[$sha]=1; done < <(git -C "$DIR" log -g --format=%H HEAD 2>/dev/null)
fi
while read -r sha branch; do
  [[ "$AUTH" != host || -n "${visited[$sha]:-}" ]] && tips[$sha]="$branch"
done < <(git -C "$DIR" for-each-ref --format='%(objectname) %(refname:lstrip=2)' refs/heads)

# A tag counts as pushed only if GitHub has it: the agent may have just made one (npm version). When
# GitHub can't be asked, no tag counts, which saves too much rather than too little.
pushed=()
while read -r sha _; do
  git -C "$DIR" cat-file -e "$sha^{commit}" 2>/dev/null && pushed+=("$sha")
done < <(timeout 60 git -C "$DIR" ls-remote --tags origin 2>/dev/null)

NS="refs/aiq-kept"
refs=()
failed=""
for sha in "${!tips[@]}"; do
  n="$(git -C "$DIR" rev-list --count "$sha" --not --remotes "${pushed[@]}" 2>/dev/null)" || continue
  [[ "$n" -gt 0 ]] || continue
  name="${tips[$sha]}"
  echo "$name $sha $n" >> "$AIQ_OUT_DIR/unpushed.txt"
  # The short commit keeps jobs that share a clone apart.
  ref="$NS/$name-${sha:0:8}"
  if git -C "$DIR" update-ref "$ref" "$sha"; then refs+=("$ref"); else failed=1; fi
done
[[ -f "$AIQ_OUT_DIR/unpushed.txt" ]] || { echo "keep-unpushed: nothing unpushed"; exit 0; }

# Until a bundle is written, the answer is that saving failed.
echo failed > "$AIQ_OUT_DIR/unpushed-state"
save() {
  local dest="$AIQ_OUT_DIR" state=artifact
  [[ -z "$failed" && ${#refs[@]} -gt 0 ]] || return 1
  # Fail closed: a scan that breaks keeps the bundle off the artifact too.
  if ! node "$HERE/scan-commits.mjs" "$DIR" "${refs[@]}" --not --remotes "${pushed[@]}"; then
    dest="${AIQ_CACHE_DIR:-$HOME/.cache/ai-queue}/kept/${GITHUB_RUN_ID:-0}-${GITHUB_RUN_ATTEMPT:-1}"
    state="runner $dest"
    (umask 077; mkdir -p "$dest") || return 1
  fi
  if ! (umask 077; git -C "$DIR" bundle create --quiet "$dest/work.bundle" "${refs[@]}" --not --remotes "${pushed[@]}"); then
    rm -f "$dest/work.bundle"
    return 1
  fi
  echo "$state" > "$AIQ_OUT_DIR/unpushed-state"
  if [[ "$state" == artifact ]]; then
    echo "::warning title=Unpushed commits::The agent left commits that are not on GitHub. Saved in work.bundle, with the transcript."
  else
    echo "::warning title=Unpushed commits::The agent left commits that are not on GitHub. They may hold a secret, so work.bundle was not uploaded: it is on ${RUNNER_NAME:-this runner} in $dest"
  fi
}
save || echo "::warning title=Unpushed commits::The agent left commits that are not on GitHub, and saving them failed."
cat "$AIQ_OUT_DIR/unpushed.txt"
for ref in "${refs[@]}"; do git -C "$DIR" update-ref -d "$ref"; done
exit 0
