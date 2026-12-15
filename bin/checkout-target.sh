#!/usr/bin/env bash
# Gives a job its own working copy of the target repo, from a per-host git cache, using the runner
# host's own git credentials. Used by agent-job.yml in "host" auth mode.
#
#   checkout-target.sh <owner/repo> <dest-dir> [ref]
#   checkout-target.sh --remove <dest-dir>          # end of job: drop the worktree (cache stays)
#
# Layout (AIQ_CACHE_DIR, default ~/.cache/ai-queue):
#   git/<owner>/<repo>.git   one bare clone per repo per host, shared by every runner on the host;
#                            refreshed with an incremental fetch each job, under a lock.
#   <dest-dir>               a git worktree of that bare clone, detached at the ref. The agent makes
#                            its own branch there and pushes to origin (GitHub).
#
# First use on a host: if AIQ_GIT_SEEDS (colon-separated paths) names an existing local clone of the
# same repo, the cache is cloned from it (local, hardlinked objects: seconds, ~no disk), then fetched
# from GitHub. The seed is only read; jobs never work in it.
#
# ref empty = the repo's default branch. AIQ_GIT_BASE overrides https://github.com (tests only).
set -euo pipefail

CACHE="${AIQ_CACHE_DIR:-$HOME/.cache/ai-queue}"

remove_worktree() {
  local dest="$1" common
  [[ -e "$dest" ]] || return 0
  if common="$(git -C "$dest" rev-parse --git-common-dir 2>/dev/null)" && [[ -f "$dest/.git" ]]; then
    git -C "$dest" worktree remove --force "$dest" 2>/dev/null || true
    rm -rf "$dest"
    git -C "$common" worktree prune 2>/dev/null || true
  else
    rm -rf "$dest"
  fi
}

if [[ "${1:-}" == --remove ]]; then
  remove_worktree "${2:?dest dir}"
  exit 0
fi

REPO="${1:?owner/repo}"; DEST="${2:?dest dir}"; REF="${3:-}"
[[ "$REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || { echo "checkout-target: bad repo '$REPO'" >&2; exit 2; }
[[ -z "$REF" || "$REF" =~ ^[A-Za-z0-9._/-]+$ ]] || { echo "checkout-target: bad ref '$REF'" >&2; exit 2; }
URL="${AIQ_GIT_BASE:-https://github.com}/$REPO.git"
BARE="$CACHE/git/$REPO.git"
mkdir -p "$(dirname "$BARE")"

# Every runner on the host shares the bare clone: fetch and worktree add happen under one lock.
exec 9>"$BARE.lock"
flock -w 600 9 || { echo "checkout-target: timed out waiting for the cache lock on $REPO" >&2; exit 1; }

if [[ ! -d "$BARE" ]]; then
  seeded=""
  IFS=':' read -ra seeds <<< "${AIQ_GIT_SEEDS:-}"
  for s in "${seeds[@]}"; do
    [[ -n "$s" && -d "$s" ]] || continue
    origin="$(git -C "$s" remote get-url origin 2>/dev/null || true)"
    # Match https or ssh remotes for the same owner/repo, with or without .git.
    if [[ "${origin%.git}" =~ [:/]${REPO//./\\.}$ ]]; then
      echo "checkout-target: seeding the cache for $REPO from a local clone"
      git clone --quiet --bare "$s" "$BARE"
      git -C "$BARE" remote set-url origin "$URL"
      seeded=1
      break
    fi
  done
  if [[ -z "$seeded" ]]; then
    echo "checkout-target: cloning $REPO into the host cache"
    git clone --quiet --bare "$URL" "$BARE"
  fi
  # A bare clone has no fetch refspec. Track remote branches under refs/remotes/origin/*, NOT a
  # mirror: with mirror=true a plain `git push origin` would push (and delete) every ref.
  git -C "$BARE" config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'
  git -C "$BARE" config --unset remote.origin.mirror 2>/dev/null || true
else
  echo "checkout-target: using the host cache for $REPO"
  git -C "$BARE" remote set-url origin "$URL"
fi

git -C "$BARE" fetch --quiet --prune origin '+refs/heads/*:refs/remotes/origin/*' '+refs/tags/*:refs/tags/*'
if [[ -z "$REF" ]]; then
  git -C "$BARE" remote set-head origin --auto >/dev/null
  REF="$(git -C "$BARE" symbolic-ref --short refs/remotes/origin/HEAD)"; REF="${REF#origin/}"
fi
if git -C "$BARE" rev-parse --verify --quiet "refs/remotes/origin/$REF^{commit}" >/dev/null; then
  target="refs/remotes/origin/$REF"
else
  target="$REF"   # a tag or a SHA
fi
git -C "$BARE" rev-parse --verify --quiet "$target^{commit}" >/dev/null \
  || { echo "checkout-target: ref '$REF' not found in $REPO" >&2; exit 1; }

remove_worktree "$DEST"
git -C "$BARE" worktree prune
git -C "$BARE" worktree add --quiet --detach "$DEST" "$target"
flock -u 9

# A plain `git push` from a new branch should go to origin with the same name.
git -C "$BARE" config push.autoSetupRemote true
echo "checkout-target: $REPO at $REF ($(git -C "$DEST" rev-parse --short HEAD)) in a worktree of the host cache"
