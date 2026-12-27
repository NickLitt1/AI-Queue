#!/usr/bin/env bash
# Runs one agent job in the current directory (the checked-out target repo) and streams a readable,
# redacted log to stdout. Everything comes in through env vars, never through ${{ }} in a `run:`
# script, so issue text can't be injected into the shell.
#
#   AIQ_PROMPT            the task (required unless AIQ_ISSUE_URL is set)
#   AIQ_ISSUE_URL         issue this run works on (optional; added to the prompt)
#   AIQ_PR_URL            PR this run works on (optional)
#   AIQ_SKILL             run .claude/skills/<skill>/SKILL.md on the PR, else the issue (AIQ_PROMPT = extra note)
#   AIQ_JOB_ID            the caller's job id (shown in the prompt)
#   AIQ_DEPS_STATE        restored|installed|none, from deps-cache.sh (adds a line to the prompt)
#   AIQ_TARGET_REPO       owner/name of the repo in this checkout (default: $GITHUB_REPOSITORY)
#   AIQ_RUN_URL           link to this Actions run (added to the prompt)
#   AIQ_AGENT             agent file to run: a built-in (claude, grok) or one of AIQ_AGENTS_DIR's
#                         (default: the agent AIQ_MODEL belongs to, else claude)
#   AIQ_MODEL             model alias or id (default: the agent's)
#   AIQ_AGENTS_DIR        the control repo's agents/ folder (optional)
#   AIQ_EXTRA_PREAMBLE    path, relative to the checkout, of repo-specific rules to append (optional)
#   AIQ_MCP=1             keep MCP servers / connectors (default off)
#   AIQ_SKILLS=1          keep skills and slash commands (default off)
#   AIQ_RESUME            session id to resume (optional; the session must exist on this runner)
#   AIQ_OUT_DIR           where transcript.jsonl, result.json, stderr.log and prompt.md go (required)
#   AIQ_NICE=0            don't lower CPU / IO priority (default: nice 19, ionice best-effort 7)
#
# Exit code: the agent's own exit code (0 = it finished; the verdict is in result.json).
set -uo pipefail
[[ -n "${GH_TOKEN:-}" ]] || unset GH_TOKEN
HERE="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
ROOT="$(dirname "$HERE")"
: "${AIQ_OUT_DIR:?AIQ_OUT_DIR is required}"
mkdir -p "$AIQ_OUT_DIR"
PROMPT_FILE="$AIQ_OUT_DIR/prompt.md"

if [[ -z "${AIQ_PROMPT:-}" && -z "${AIQ_ISSUE_URL:-}" && -z "${AIQ_PR_URL:-}" ]]; then
  echo "run-agent: set AIQ_PROMPT, AIQ_ISSUE_URL or AIQ_PR_URL" >&2
  exit 2
fi

# --- prompt -----------------------------------------------------------------
if [[ -n "${AIQ_SKILL:-}" ]]; then
  [[ "$AIQ_SKILL" =~ ^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$ ]] || { echo "run-agent: bad skill name" >&2; exit 2; }
  [[ -f ".claude/skills/$AIQ_SKILL/SKILL.md" ]] || { echo "run-agent: this repo has no .claude/skills/$AIQ_SKILL/SKILL.md" >&2; exit 2; }
  [[ -n "${AIQ_PR_URL:-}${AIQ_ISSUE_URL:-}" ]] || { echo "run-agent: a skill job needs an issue or a PR" >&2; exit 2; }
fi
[[ -z "${AIQ_JOB_ID:-}" || "$AIQ_JOB_ID" =~ ^[A-Za-z0-9._-]{1,100}$ ]] || { echo "run-agent: bad job id" >&2; exit 2; }
{
  cat "$ROOT/prompts/preamble.md"
  # Repo-owned rules: .github/ai-queue/preamble.md in the target repo, then an explicit extra file.
  if [[ -f .github/ai-queue/preamble.md ]]; then
    printf '\n'
    cat .github/ai-queue/preamble.md
  fi
  if [[ -n "${AIQ_EXTRA_PREAMBLE:-}" ]]; then
    case "$AIQ_EXTRA_PREAMBLE" in /*|*..*) echo "run-agent: AIQ_EXTRA_PREAMBLE must be a path inside the checkout" >&2; exit 2 ;; esac
    if [[ -f "$AIQ_EXTRA_PREAMBLE" ]]; then
      printf '\n'
      cat "$AIQ_EXTRA_PREAMBLE"
    else
      echo "run-agent: AIQ_EXTRA_PREAMBLE $AIQ_EXTRA_PREAMBLE not found; continuing without it" >&2
    fi
  fi
  printf '\n# This run\n\n'
  printf -- '- Repository: %s (this checkout)\n' "${AIQ_TARGET_REPO:-${GITHUB_REPOSITORY:-$(git remote get-url origin 2>/dev/null || pwd)}}"
  # shellcheck disable=SC2016  # the backticks are literal Markdown
  if [[ -n "${AIQ_ISSUE_URL:-}" ]]; then printf -- '- Issue: %s (read it with `gh issue view <n> --json title,body,labels,comments`; the plain form can fail on Projects (classic))\n' "$AIQ_ISSUE_URL"; fi
  # shellcheck disable=SC2016  # the backticks are literal Markdown
  if [[ -n "${AIQ_PR_URL:-}" ]]; then printf -- '- Pull request: %s (read it with `gh pr view <n> --json title,body,comments,headRefName`)\n' "$AIQ_PR_URL"; fi
  if [[ -n "${AIQ_JOB_ID:-}" ]]; then printf -- '- Job id: %s\n' "$AIQ_JOB_ID"; fi
  if [[ -n "${AIQ_RUN_URL:-}" ]]; then printf -- '- This run: %s\n' "$AIQ_RUN_URL"; fi
  case "${AIQ_DEPS_STATE:-}" in
    restored|installed)
      # shellcheck disable=SC2016  # the backticks are literal Markdown
      printf -- '- Dependencies: already installed for this checkout. Do not reinstall them (`npm ci`, `npm install`) unless you change package.json or package-lock.json, and never edit files inside node_modules (they are shared with a cache on this machine).\n' ;;
  esac
  printf '\n# Task\n\n'
  if [[ -n "${AIQ_SKILL:-}" ]]; then
    if [[ -n "${AIQ_PR_URL:-}" ]]; then target="PR #${AIQ_PR_URL##*/}"; arg="${AIQ_PR_URL##*/}"; else target="issue #${AIQ_ISSUE_URL##*/}"; arg="${AIQ_ISSUE_URL##*/}"; fi
    # Skills aren't loaded as slash commands in this run (lean launch): the agent reads the file.
    # shellcheck disable=SC2016  # the backticks are literal Markdown
    printf 'Run the `%s` skill on %s, as if invoked as `/%s %s`: read `.claude/skills/%s/SKILL.md` and follow it exactly. Where it says to run another skill, read that skill'"'"'s SKILL.md the same way.\n' "$AIQ_SKILL" "$target" "$AIQ_SKILL" "$arg" "$AIQ_SKILL"
    if [[ -n "${AIQ_PROMPT:-}" ]]; then printf '\nNote from the requester:\n\n%s\n' "$AIQ_PROMPT"; fi
  elif [[ -n "${AIQ_PROMPT:-}" ]]; then
    printf '%s\n' "$AIQ_PROMPT"
  elif [[ -n "${AIQ_PR_URL:-}" ]]; then
    printf 'Work the pull request above: read it, its review comments and its CI results, make the changes it needs on its branch, run the checks the repo documents, and push.\n'
  else
    printf 'Work the issue above: read it and its comments, implement it on a new branch, run the checks the repo documents, and open a pull request that links the issue.\n'
  fi
} > "$PROMPT_FILE" || { echo "::error title=run-agent::building the prompt failed (see the lines above)"; exit 2; }

# --- launch -----------------------------------------------------------------
if [[ -n "${AIQ_RESUME:-}" && ! "$AIQ_RESUME" =~ ^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$ ]]; then
  echo "run-agent: malformed AIQ_RESUME ignored" >&2
  AIQ_RESUME=""
fi

PRIO=()
if [[ "${AIQ_NICE:-1}" != 0 ]]; then
  command -v nice >/dev/null && PRIO+=(nice -n 19)
  command -v ionice >/dev/null && PRIO+=(ionice -c 2 -n 7)
fi

# Without node nothing can read the agent file, or the agent's output.
command -v node >/dev/null || { echo "run-agent: node not on PATH ($PATH)" >&2; exit 127; }

# How to run this agent comes from its agent file (agents/<name>.json; lib/agents.mjs), checked and
# filled in by agent-spec.mjs. Nothing below may depend on which agent it is.
SPEC="$(mktemp -d)"
trap 'rm -rf "$SPEC"' EXIT
AIQ_PROMPT_FILE="$PROMPT_FILE" node "$ROOT/bin/agent-spec.mjs" --launch > "$SPEC/spec"
rc=$?
if [[ $rc != 0 ]]; then
  echo "$rc" > "$AIQ_OUT_DIR/agent-exit"
  exit "$rc"
fi
CMD=() AGENT="" MODEL="" FORMAT="" PROMPT_BY="" PLAIN=1 MCP=""
while IFS= read -r -d '' rec; do
  v="${rec#*=}"
  case "${rec%%=*}" in
    agent) AGENT="$v" ;;
    model) MODEL="$v" ;;
    output) FORMAT="$v" ;;
    prompt) PROMPT_BY="$v" ;;
    plain) PLAIN="$v" ;;
    mcp) MCP="$v" ;;
    env) export "${v?}" ;;
    arg) CMD+=("$v") ;;
  esac
done < "$SPEC/spec"
# The step's output file is for the launch check above. The agent, and whatever tests or scripts it
# runs, must not be able to write there: finish.mjs reads `error` from it.
unset GITHUB_OUTPUT
if [[ "$PLAIN" == 1 ]]; then
  [[ -z "${BASH_ENV:-}" ]] || export AIQ_PREV_BASH_ENV="$BASH_ENV"
  export BASH_ENV="$ROOT/bin/plain-tool-shell.sh"
fi
# Only a version number is shown: a CLI that ignores --version could print anything here.
VERSION="$(timeout 10 "${CMD[0]}" --version 2>/dev/null < /dev/null | grep -oE '[0-9]+(\.[0-9]+)+' | head -1)"
echo "run-agent: $AGENT${VERSION:+ $VERSION} · model ${MODEL:-default} · mcp $MCP · skills ${AIQ_SKILLS:-0}${AIQ_RESUME:+ · resume $AIQ_RESUME}"

# The prompt goes in on stdin or as a file, so issue text never lands in argv (ps, /proc, error
# messages). stderr has its own reader: many CLIs print their activity and errors there, so it needs
# the same redaction, and finish.mjs looks in stderr.log for why a run failed.
STDIN=/dev/null
[[ "$PROMPT_BY" != stdin ]] || STDIN="$PROMPT_FILE"
mkfifo "$SPEC/stderr"
node "$ROOT/bin/format-stream.mjs" --format stderr --log "$AIQ_OUT_DIR/stderr.log" < "$SPEC/stderr" >&2 &
ERR_PID=$!
"${PRIO[@]}" "${CMD[@]}" < "$STDIN" 2> "$SPEC/stderr" \
  | node "$ROOT/bin/format-stream.mjs" --format "$FORMAT" --jsonl "$AIQ_OUT_DIR/transcript.jsonl" --result "$AIQ_OUT_DIR/result.json"
codes=("${PIPESTATUS[@]}")
# Let the stderr reader finish, but not for longer than 5s: a process the agent left behind can keep
# its stderr open for good.
for _ in {1..50}; do kill -0 "$ERR_PID" 2>/dev/null || break; sleep 0.1; done
kill "$ERR_PID" 2>/dev/null
EC="${codes[0]}"
if [[ "${codes[1]}" != 0 ]]; then
  echo "run-agent: formatter exited ${codes[1]}; the log and transcript are incomplete" >&2
  # A clean agent exit with a dead formatter is still a failed run: nobody saw its output.
  [[ "$EC" == 0 ]] && EC="${codes[1]}"
fi
echo "$EC" > "$AIQ_OUT_DIR/agent-exit"
exit "$EC"
