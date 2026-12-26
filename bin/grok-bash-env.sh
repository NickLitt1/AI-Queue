# shellcheck shell=bash
# BASH_ENV for Grok Build runs (run-agent.sh): bash reads this before each of Grok's tool commands.
# Grok sets FORCE_COLOR=1 and CLICOLOR_FORCE=1 in its tool shells, over whatever it was started with,
# so gh prints coloured JSON into pipes and every script that parses it fails. Clear them for the
# tool command only: BASH_ENV goes back to what it was, so a script it starts can still force colour.
unset FORCE_COLOR CLICOLOR_FORCE CLICOLOR
if [[ -n "${AIQ_PREV_BASH_ENV:-}" ]]; then
  export BASH_ENV="$AIQ_PREV_BASH_ENV"
  unset AIQ_PREV_BASH_ENV
  # shellcheck disable=SC1090
  [[ ! -r "$BASH_ENV" ]] || . "$BASH_ENV"
else
  unset BASH_ENV
fi
