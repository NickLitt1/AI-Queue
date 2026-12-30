#!/usr/bin/env bash
# End-of-job cleanup. Removes what this job made; keeps the host caches that make the next job fast.
#
#   cleanup.sh <auth: host|self|app> <repo-dir>
#
# - host: the working copy is a worktree of the host git cache. It is removed, and the cache stays.
# - self / app: the working copy is an actions/checkout clone the runner reuses. Untracked and
#   ignored files (node_modules, build output) are removed and the clone stays.
# - Prunes dependency-cache entries and this runner's Claude and Grok session files unused for
#   AIQ_CACHE_DAYS (default 14). Sessions are kept that long so `resume_session` works on this runner;
#   the run's transcript artifact is the lasting record.
# - Prunes transcripts kept on this machine (keep-transcript.sh) older than AIQ_KEEP_DAYS (default 30).
# Never fails the job: every step is best effort and reports what it did.
set -uo pipefail
HERE="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
AUTH="${1:-}"; DIR="${2:-}"
DAYS="${AIQ_CACHE_DAYS:-14}"
[[ "$DAYS" =~ ^[0-9]+$ ]] || DAYS=14

kb() { du -sk "$1" 2>/dev/null | cut -f1; }

if [[ -n "$DIR" && -e "$DIR" ]]; then
  before="$(kb "$DIR")"
  if [[ "$AUTH" == host ]]; then
    bash "$HERE/checkout-target.sh" --remove "$DIR" && echo "cleanup: removed the job's worktree (${before:-?} KB)"
  elif [[ ! -e "$DIR/.git" ]]; then
    # A failed checkout. git here would reset and clean a parent directory's repo, if there is one.
    echo "cleanup: $DIR is not a git checkout; left alone"
  else
    # Worktrees the agent added under this clone would keep their own copies: drop them too.
    git -C "$DIR" worktree list --porcelain 2>/dev/null | awk '/^worktree /{print $2}' | tail -n +2 | while read -r wt; do
      git -C "$DIR" worktree remove --force "$wt" 2>/dev/null && echo "cleanup: removed extra worktree $wt"
    done
    git -C "$DIR" worktree prune 2>/dev/null
    git -C "$DIR" reset --quiet --hard 2>/dev/null
    git -C "$DIR" clean -ffdxq 2>/dev/null
    echo "cleanup: cleaned the working copy (${before:-?} KB -> $(kb "$DIR") KB)"
  fi
fi

bash "$HERE/deps-cache.sh" prune || true
bash "$HERE/keep-transcript.sh" prune || true

# Claude Code keeps sessions per working directory, named by the path with every non-alphanumeric
# character turned into '-'.
if [[ -n "$DIR" ]]; then
  slug="$(printf '%s' "$DIR" | sed 's/[^A-Za-z0-9]/-/g')"
  sess="$HOME/.claude/projects/$slug"
  if [[ -d "$sess" ]]; then
    n="$(find "$sess" -type f -mtime +"$DAYS" | wc -l)"
    find "$sess" -type f -mtime +"$DAYS" -delete
    find "$sess" -mindepth 1 -type d -empty -delete
    echo "cleanup: pruned $n agent session file(s) older than $DAYS days"
  fi
  # Grok Build: one directory per session, under the URL-encoded path. Whole sessions only.
  enc="$(node -p 'encodeURIComponent(process.argv[1])' "$DIR" 2>/dev/null)"
  gsess="${GROK_HOME:-$HOME/.grok}/sessions/$enc"
  if [[ -n "$enc" && -d "$gsess" ]]; then
    n=0
    for d in "$gsess"/*/; do
      [[ -d "$d" ]] || continue
      # A file used within DAYS days keeps the session.
      [[ -z "$(find "$d" -type f -not -mtime +"$DAYS" -print -quit)" ]] || continue
      rm -rf -- "$d" && n=$((n + 1))
    done
    echo "cleanup: pruned $n Grok session(s) older than $DAYS days"
  fi
fi
exit 0
