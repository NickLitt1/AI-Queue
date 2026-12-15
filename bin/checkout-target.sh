#!/usr/bin/env bash
# Clones (or refreshes) the target repo with the runner host's own git credentials, for a control
# repo whose jobs work on OTHER repos and has no App token. Used by agent-job.yml in "host" auth mode.
#
#   checkout-target.sh <owner/repo> <dest-dir> [ref]
#
# - ref empty = the repo's default branch.
# - An existing clone of the same repo in <dest-dir> is reused (fetch + hard reset + clean), so a
#   big repo isn't cloned from scratch every run; anything else in <dest-dir> is removed first.
# - Leaves a detached HEAD at the ref; the agent makes its own branch.
set -euo pipefail
REPO="${1:?owner/repo}"; DEST="${2:?dest dir}"; REF="${3:-}"
[[ "$REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || { echo "checkout-target: bad repo '$REPO'" >&2; exit 2; }
[[ -z "$REF" || "$REF" =~ ^[A-Za-z0-9._/-]+$ ]] || { echo "checkout-target: bad ref '$REF'" >&2; exit 2; }
URL="${AIQ_GIT_BASE:-https://github.com}/$REPO.git"   # AIQ_GIT_BASE: tests only

if [[ -d "$DEST/.git" ]] && [[ "$(git -C "$DEST" remote get-url origin 2>/dev/null)" == "$URL" ]]; then
  echo "checkout-target: refreshing existing clone of $REPO"
else
  rm -rf "$DEST"
  echo "checkout-target: cloning $REPO"
  git clone --quiet --no-checkout "$URL" "$DEST"
fi

cd "$DEST"
git fetch --quiet --prune origin '+refs/heads/*:refs/remotes/origin/*' '+refs/tags/*:refs/tags/*'
if [[ -z "$REF" ]]; then
  git remote set-head origin --auto >/dev/null
  REF="$(git symbolic-ref --short refs/remotes/origin/HEAD)"; REF="${REF#origin/}"
fi
if git rev-parse --verify --quiet "refs/remotes/origin/$REF^{commit}" >/dev/null; then
  target="origin/$REF"
else
  target="$REF"   # a tag or a SHA
fi
git checkout --quiet --force --detach "$target"
git reset --quiet --hard
git clean -ffdxq
echo "checkout-target: $REPO at $REF ($(git rev-parse --short HEAD))"
