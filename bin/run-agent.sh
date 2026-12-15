#!/usr/bin/env bash
# Runs one agent job in the current directory (the checked-out target repo) and streams a readable,
# redacted log to stdout. Everything comes in through env vars, never through ${{ }} in a `run:`
# script, so issue text can't be injected into the shell.
#
#   AIQ_PROMPT            the task (required unless AIQ_ISSUE_URL is set)
#   AIQ_ISSUE_URL         issue or PR this run works on (optional; added to the prompt)
#   AIQ_DEPS_STATE        restored|installed|none, from deps-cache.sh (adds a line to the prompt)
#   AIQ_TARGET_REPO       owner/name of the repo in this checkout (default: $GITHUB_REPOSITORY)
#   AIQ_RUN_URL           link to this Actions run (added to the prompt)
#   AIQ_MODEL             model alias or id (default: sonnet)
#   AIQ_EXTRA_PREAMBLE    path, relative to the checkout, of repo-specific rules to append (optional)
#   AIQ_MCP=1             keep MCP servers / connectors (default off: --strict-mcp-config)
#   AIQ_SKILLS=1          keep skills and slash commands (default off: --disable-slash-commands)
#   AIQ_RESUME            session id to resume (optional; the session must exist on this runner)
#   AIQ_OUT_DIR           where transcript.jsonl, result.json and prompt.md go (required)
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

if [[ -z "${AIQ_PROMPT:-}" && -z "${AIQ_ISSUE_URL:-}" ]]; then
  echo "run-agent: set AIQ_PROMPT or AIQ_ISSUE_URL" >&2
  exit 2
fi

MODEL="${AIQ_MODEL:-sonnet}"
if [[ ! "$MODEL" =~ ^[A-Za-z0-9._-]{2,64}$ ]]; then
  echo "run-agent: bad model name" >&2
  exit 2
fi

# --- prompt -----------------------------------------------------------------
{
  cat "$ROOT/prompts/preamble.md"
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
  [[ -n "${AIQ_ISSUE_URL:-}" ]] && printf -- '- Work item: %s (read it with `gh issue view <n> --json title,body,labels,comments` / `gh pr view <n> --json ...`; the plain form can fail on Projects (classic))\n' "$AIQ_ISSUE_URL"
  [[ -n "${AIQ_RUN_URL:-}" ]] && printf -- '- This run: %s\n' "$AIQ_RUN_URL"
  case "${AIQ_DEPS_STATE:-}" in
    restored|installed)
      # shellcheck disable=SC2016  # the backticks are literal Markdown
      printf -- '- Dependencies: node_modules is already installed from package-lock.json. Do not run `npm ci` or `npm install` unless you change package.json or package-lock.json, and never edit files inside node_modules (they are shared with a cache on this machine).\n' ;;
  esac
  printf '\n# Task\n\n'
  if [[ -n "${AIQ_PROMPT:-}" ]]; then
    printf '%s\n' "$AIQ_PROMPT"
  else
    printf 'Work the issue above: read it and its comments, implement it on a new branch, run the checks the repo documents, and open a pull request that links the issue.\n'
  fi
} > "$PROMPT_FILE" || exit 2

# --- launch -----------------------------------------------------------------
# Lean launch: no MCP servers or connectors, no skills, and tools an unattended job never uses denied,
# which keeps their definitions out of every turn's context.
LEAN_SETTINGS='{"permissions":{"deny":["Workflow","ScheduleWakeup","ReportFindings","CronCreate","CronDelete","CronList","RemoteTrigger","PushNotification","DesignSync","NotebookEdit","EnterWorktree","ExitWorktree"]}}'
ARGS=(-p --output-format stream-json --verbose
      --permission-mode bypassPermissions --dangerously-skip-permissions
      --model "$MODEL" --settings "$LEAN_SETTINGS")
[[ "${AIQ_MCP:-0}" == 1 ]] || ARGS+=(--strict-mcp-config)
[[ "${AIQ_SKILLS:-0}" == 1 ]] || ARGS+=(--disable-slash-commands)
if [[ -n "${AIQ_RESUME:-}" ]]; then
  if [[ "$AIQ_RESUME" =~ ^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$ ]]; then ARGS+=(--resume "$AIQ_RESUME")
  else echo "run-agent: malformed AIQ_RESUME ignored" >&2; fi
fi

PRIO=()
if [[ "${AIQ_NICE:-1}" != 0 ]]; then
  command -v nice >/dev/null && PRIO+=(nice -n 19)
  command -v ionice >/dev/null && PRIO+=(ionice -c 2 -n 7)
fi

command -v claude >/dev/null || { echo "run-agent: claude not on PATH ($PATH)" >&2; exit 127; }
# Without node the formatter dies and claude would run with nobody reading its output.
command -v node >/dev/null || { echo "run-agent: node not on PATH ($PATH)" >&2; exit 127; }
echo "run-agent: claude $(claude --version 2>/dev/null | head -1) · model $MODEL · mcp ${AIQ_MCP:-0} · skills ${AIQ_SKILLS:-0}${AIQ_RESUME:+ · resume $AIQ_RESUME}"

# The prompt goes in on stdin so issue text never lands in argv (ps, /proc, error messages).
"${PRIO[@]}" claude "${ARGS[@]}" < "$PROMPT_FILE" 2> >(sed -u 's/^/stderr│ /' >&2) \
  | node "$ROOT/bin/format-stream.mjs" --jsonl "$AIQ_OUT_DIR/transcript.jsonl" --result "$AIQ_OUT_DIR/result.json"
codes=("${PIPESTATUS[@]}")
EC="${codes[0]}"
if [[ "${codes[1]}" != 0 ]]; then
  echo "run-agent: formatter exited ${codes[1]}; the log and transcript are incomplete" >&2
  # A clean agent exit with a dead formatter is still a failed run: nobody saw its output.
  [[ "$EC" == 0 ]] && EC="${codes[1]}"
fi
echo "$EC" > "$AIQ_OUT_DIR/agent-exit"
exit "$EC"
