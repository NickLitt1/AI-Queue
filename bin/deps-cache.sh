#!/usr/bin/env bash
# Per-host cache of installed dependencies, keyed by lockfile, so a job doesn't reinstall what an
# earlier job on the same host already installed.
#
#   deps-cache.sh prepare <repo-dir>   # before the agent: restore node_modules, or install + store it
#   deps-cache.sh prune                # drop entries unused for AIQ_CACHE_DAYS (default 14)
#
# npm only for now: <repo-dir>/package-lock.json. Key = sha256(lockfile) + node major + OS/arch.
# Cache: AIQ_CACHE_DIR (default ~/.cache/ai-queue)/deps/<key>/node_modules. It must be on the same
# filesystem as the runner's work dir (hardlinks); install-runner.sh sets it beside the runner.
#
# A hit hardlinks the cached tree into the repo (cp -al: seconds, ~no extra disk). A miss runs
# `npm ci`, then hardlinks the result into the cache. Hardlinks share file contents, so a tool that
# edits a file inside node_modules IN PLACE would change the cached copy too; installs replace files
# (new inodes), which is safe. The agent is told not to edit node_modules.
# prepare prints one line for the prompt on stdout's last line: "restored", "installed", or "none".
# AIQ_DEPS=0 turns it all off.
set -euo pipefail
CACHE="${AIQ_CACHE_DIR:-$HOME/.cache/ai-queue}/deps"
DAYS="${AIQ_CACHE_DAYS:-14}"
cmd="${1:?prepare|prune}"

prune() {
  [[ -d "$CACHE" ]] || return 0
  # Each entry's .used is touched on every restore; leftovers of interrupted stores are .tmp-*.
  find "$CACHE" -mindepth 2 -maxdepth 2 -name .used -mtime +"$DAYS" -printf '%h\n' | while read -r d; do
    rm -rf "$d" && echo "deps-cache: pruned $(basename "$d")"
  done
  find "$CACHE" -mindepth 1 -maxdepth 1 -name '.tmp-*' -mmin +1440 -exec rm -rf {} +
}

case "$cmd" in
  prune) prune; exit 0
    ;;
  prepare) ;;
  *) echo "deps-cache: unknown command $cmd" >&2; exit 2 ;;
esac

DIR="${2:?repo dir}"
if [[ "${AIQ_DEPS:-1}" == 0 || ! -f "$DIR/package-lock.json" ]]; then echo none; exit 0; fi
if ! command -v node >/dev/null || ! command -v npm >/dev/null; then
  echo "deps-cache: node/npm not on PATH; skipping" >&2; echo none; exit 0
fi

key="$(sha256sum "$DIR/package-lock.json" | cut -c1-16)-node$(node -p 'process.versions.node.split(".")[0]')-$(uname -s)-$(uname -m)"
entry="$CACHE/$key"
mkdir -p "$CACHE"

if [[ -d "$entry/node_modules" ]]; then
  rm -rf "$DIR/node_modules"
  if cp -al "$entry/node_modules" "$DIR/node_modules" 2>/dev/null; then
    touch "$entry/.used"
    echo "deps-cache: restored node_modules for $key" >&2
    echo restored
    exit 0
  fi
  rm -rf "$DIR/node_modules"
  echo "deps-cache: can't hardlink from $CACHE (another filesystem?); installing instead" >&2
fi

echo "deps-cache: no entry for $key; running npm ci" >&2
( cd "$DIR" && npm ci --no-audit --no-fund ) >&2
# Store a hardlinked copy. Build it beside the cache and rename it in, so a concurrent job never
# sees a half-written entry; if another job stored the same key first, keep theirs.
tmp="$(mktemp -d "$CACHE/.tmp-$key-XXXXXX")"
if cp -al "$DIR/node_modules" "$tmp/node_modules" 2>/dev/null && rm -rf "$tmp/node_modules/.cache"; then
  touch "$tmp/.used"
  if mv -T "$tmp" "$entry" 2>/dev/null; then echo "deps-cache: stored $key" >&2; else rm -rf "$tmp"; fi
else
  rm -rf "$tmp"
  echo "deps-cache: could not store $key (different filesystem?); continuing" >&2
fi
echo installed
