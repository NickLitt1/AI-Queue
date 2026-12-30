#!/usr/bin/env bash
# After the agent: commits it made that never reached GitHub are saved before cleanup deletes them.
#
#   keep-unpushed.sh <repo-dir> <auth: host|self|app>
#
# Writes to $AIQ_OUT_DIR, so they travel with the transcript:
#   work.bundle    the commits (get them back: git fetch work.bundle 'refs/aiq-kept/*:refs/heads/kept/*')
#   unpushed.txt   one line per branch, for finish.mjs: "<branch> <commit> <number of commits>"
# Looks at every worktree under this job's workspace and at local branches. With auth=host the branches
# live in a clone that other jobs on the machine share, so only the ones checked out here count.
# Uncommitted changes are not saved. Never fails the job.
set -uo pipefail
DIR="${1:?repo dir}"; AUTH="${2:-}"
: "${AIQ_OUT_DIR:?AIQ_OUT_DIR is required}"
git -C "$DIR" rev-parse --git-dir >/dev/null 2>&1 || exit 0
export GIT_TERMINAL_PROMPT=0
WORKSPACE="$(dirname "$(realpath "$DIR")")"
rm -f "$AIQ_OUT_DIR/work.bundle" "$AIQ_OUT_DIR/unpushed.txt"

# `git push` already updates these; this is for work pushed another way. Never prune: a branch merged
# and deleted during the job was still delivered.
timeout 60 git -C "$DIR" fetch --quiet --no-prune origin '+refs/heads/*:refs/remotes/origin/*' 2>/dev/null \
  || echo "keep-unpushed: couldn't refresh from GitHub; using what this checkout knows"

declare -A tips=()   # commit -> name
wt=""
add_worktree() { # path, commit, branch ("" when detached)
  [[ -n "$1" && -n "$2" && "$1" == "$WORKSPACE"/* ]] || return 0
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
if [[ "$AUTH" != host ]]; then
  while read -r sha branch; do tips[$sha]="$branch"; done \
    < <(git -C "$DIR" for-each-ref --format='%(objectname) %(refname:lstrip=2)' refs/heads)
fi

NS="refs/aiq-kept"
refs=()
for sha in "${!tips[@]}"; do
  n="$(git -C "$DIR" rev-list --count "$sha" --not --remotes --tags 2>/dev/null)" || continue
  [[ "$n" -gt 0 ]] || continue
  name="${tips[$sha]}"
  # The short commit keeps jobs that share a clone apart.
  ref="$NS/$name-${sha:0:8}"
  git -C "$DIR" update-ref "$ref" "$sha" || continue
  refs+=("$ref")
  echo "$name $sha $n" >> "$AIQ_OUT_DIR/unpushed.txt"
done
[[ ${#refs[@]} -gt 0 ]] || { echo "keep-unpushed: nothing unpushed"; exit 0; }

if git -C "$DIR" bundle create --quiet "$AIQ_OUT_DIR/work.bundle" "${refs[@]}" --not --remotes --tags; then
  echo "::warning title=Unpushed commits::The agent left commits that are not on GitHub. Saved in work.bundle, with the transcript."
else
  echo "::warning title=Unpushed commits::The agent left commits that are not on GitHub, and saving them failed."
  rm -f "$AIQ_OUT_DIR/work.bundle"
fi
cat "$AIQ_OUT_DIR/unpushed.txt"
for ref in "${refs[@]}"; do git -C "$DIR" update-ref -d "$ref"; done
exit 0
