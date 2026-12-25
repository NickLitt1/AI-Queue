#!/usr/bin/env bash
# aiq-gh-wrapper (marker: a file with this line in its head is a copy of this wrapper)
# `gh` for agent jobs on a hardened runner (installed first on the job PATH as `gh`).
#
# The host has no gh login. A job's GH_TOKEN (the App token agent-job.yml passes) expires after an
# hour; a long job's later gh calls would then fail. This wrapper checks the token it was given and,
# when there is none or it no longer works, mints a fresh installation token for the repo through the
# App credential helper (AIQ_CREDENTIAL_HELPER), then runs the real gh.
#
# Repo for a minted token: -R/--repo in the arguments, else GH_REPO, AIQ_TARGET_REPO, TARGET_REPO,
# else the origin remote of the current directory. No repo: the real gh runs unchanged.
#
# Recursion guard: AIQ_GH_WRAPPED is set before the real gh runs. If the wrapper is entered again
# with it set (a gh alias or extension calling `gh`, or a second copy of this wrapper on PATH), it
# goes straight to the real gh, and it refuses to exec anything that is a copy of itself.
#
#   AIQ_REAL_GH     path of the real gh (default: the first `gh` on PATH that is not this wrapper)
#   AIQ_GITHUB_API  REST API base for the token check (default https://api.github.com)
set -uo pipefail

self="$(readlink -f "${BASH_SOURCE[0]}")"

is_wrapper() { # is $1 this script, or another copy of it?
  local f; f="$(readlink -f "$1" 2>/dev/null)" || return 1
  [[ "$f" == "$self" ]] && return 0
  head -c 4096 "$f" 2>/dev/null | grep -qa '^# aiq-gh-wrapper '
}

real_gh() {
  if [[ -n "${AIQ_REAL_GH:-}" ]]; then
    is_wrapper "$AIQ_REAL_GH" && return 1
    printf '%s\n' "$AIQ_REAL_GH"; return 0
  fi
  local d IFS=:
  for d in $PATH; do
    [[ -n "$d" && -x "$d/gh" && ! -d "$d/gh" ]] || continue
    is_wrapper "$d/gh" && continue
    printf '%s\n' "$d/gh"; return 0
  done
  return 1
}

gh_bin="$(real_gh)" || { echo "gh (AI-Queue wrapper): no real gh found on PATH" >&2; exit 127; }

if [[ -n "${AIQ_GH_WRAPPED:-}" ]]; then
  exec "$gh_bin" "$@"
fi
export AIQ_GH_WRAPPED=1

pick_repo() {
  local prev="" a
  for a in "$@"; do
    case "$prev" in -R|--repo) printf '%s\n' "$a"; return ;; esac
    case "$a" in --repo=*) printf '%s\n' "${a#--repo=}"; return ;; esac
    prev="$a"
  done
  local r="${GH_REPO:-${AIQ_TARGET_REPO:-${TARGET_REPO:-}}}"
  if [[ -z "$r" ]]; then
    r="$(git remote get-url origin 2>/dev/null || true)"
    r="${r%.git}"; r="${r#*://}"; r="${r#*@}"; r="${r#*[:/]}"
  fi
  printf '%s\n' "$r"
}

token_works() { # the token in $1 still authenticates (rate_limit is free)
  local code
  code="$(printf 'Authorization: token %s\n' "$1" | curl -sS -o /dev/null -w '%{http_code}' --max-time 15 \
    -H @- -H 'User-Agent: ai-queue-gh-wrapper' "${AIQ_GITHUB_API:-https://api.github.com}/rate_limit" 2>/dev/null)"
  # Only a clear 401 means expired; a network error leaves the token in place.
  [[ "$code" != 401 ]]
}

tok="${GH_TOKEN:-${GITHUB_TOKEN:-}}"
if [[ -z "$tok" ]] || ! token_works "$tok"; then
  repo="$(pick_repo "$@")"
  if [[ "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ && -n "${AIQ_CREDENTIAL_HELPER:-}" ]]; then
    if fresh="$("$AIQ_CREDENTIAL_HELPER" token "$repo")" && [[ -n "$fresh" ]]; then
      export GH_TOKEN="$fresh"
      unset GITHUB_TOKEN
    else
      echo "gh (AI-Queue wrapper): could not mint an App token for $repo" >&2
    fi
  fi
fi

exec "$gh_bin" "$@"
