# Adding an agent

An agent is a command-line program plus one JSON file that says how to run it. Claude Code
(`agents/claude.json`) and Grok Build (`agents/grok.json`) are built in. Yours go in your **control
repo**, as `agents/<name>.json`.

## What the CLI has to do

- Run without a person: a flag that stops it asking for approval.
- Take its prompt on stdin or from a file.
- Print the agent's final message on stdout, last, and exit non-zero when it fails.

AI-Queue's rules (`prompts/preamble.md`, part of every prompt) tell the agent to end with a `RESULT:`
line, which sets the board column.

## Steps

1. Add `agents/<name>.json` to your control repo. For OpenAI's Codex CLI (flags checked with 0.180.0):

   ```json
   {
     "label": "Codex",
     "command": ["codex", "exec", "--dangerously-bypass-approvals-and-sandbox", "-"],
     "prompt": "stdin",
     "output": "text",
     "model": { "args": ["--model", "{model}"] },
     "login": { "fix": "codex login" },
     "failures": { "login": "not logged in", "limit": "usage limit|rate limit" }
   }
   ```

2. On a runner host, install the CLI and log in as the runner's user (or put its API key in
   `~/.config/ai-queue/runner.env`, mode 600). Install a runner labelled `<name>-agent`:
   `runner/install-runner.sh --repo <control-repo> --name <host>-<name>-1 --labels <name>-agent
   --path-prepend "<the CLI's folder>:$(dirname "$(command -v node)")"`.
3. Test it on that runner: `gh workflow run agent-test.yml -R <control-repo> -f agent=<name>`.
   On the host itself: `node bin/agent-test.mjs <name> --agents-dir <control repo>/agents`.
4. Run a job: `gh workflow run agent.yml -R <control-repo> -f repo=owner/name -f issue=1 -f agent=<name>`.
   Add `<name>` to the control repo's `AIQ_AUTO_AGENTS` to let `agent: auto` choose it.

A job for an agent no runner is labelled for waits in the queue until GitHub drops it, so do step 2 first.

## Settings

Only the first three are required. Unknown keys are errors, so a typo can't be ignored.

| Key | Meaning |
|---|---|
| `command` | The program and its arguments, as a list. No shell reads it. |
| `prompt` | `"stdin"`, or `"file"` with `{prompt_file}` somewhere in `command`. Never an argument: other users on the host can see those. |
| `output` | `"text"` for any CLI. `"claude-json"` / `"grok-json"` for Claude Code's stream-json and Grok Build's streaming-messages-json, which also give tool calls, turns, cost and the session id. |
| `label` | Name shown in messages (default: the file name) |
| `env` | Extra environment variables. **No secrets.** |
| `model` | `args`: added when there is a model, with `{model}` in them. `default`: optional. Without this key the agent refuses a `model` input. |
| `resume` | Arguments that continue a session, with `{session}` |
| `noMcp`, `noSkills` | `args` and `env` that turn off MCP servers and skills, used unless a job asks for them. Without `noMcp`, the CLI uses whatever the host has configured. |
| `login` | Check before each run: `command` must exit 0, or print something matching `match`. Skipped when a variable in `envAny` is set. `fix`: what to tell the person. |
| `failures` | Regular expressions (any case) that recognise a failed run's message: `login`, `limit` (usage limit). `alsoOnSuccess`: look even when the CLI reported success. |
| `plainToolShells` | Default `true`: the agent's bash tool commands don't get forced colour, which breaks scripts that parse `gh`'s JSON. |

## What the test checks

`agent-test` runs one small job in a throwaway repo, the same way real jobs run, and checks that:

- the file is valid, the CLI is installed and (with `login.command`) logged in;
- the run ends by itself with exit 0, and its `RESULT:` line is read;
- the agent can run a command and write a file;
- its tool shell doesn't force colour;
- a made-up token printed by a command is redacted from the log and transcript, and isn't there as a
  list of bytes or in base64.

Run it again after a CLI update.

## Limits

- **Redaction is a backstop.** It knows common token shapes in readable text. If a CLI encodes command
  output (Grok uses byte arrays), the test fails, and that format needs a decoder in
  `lib/stream-format.mjs` before you use it.
- **With `text`**, the log shows what the CLI prints, and the summary has no turns, cost or session id.
  `RESULT:` must be in the last 20 non-empty lines. stderr is shown too and kept as `stderr.log`.
- **Pace** doesn't know about a new agent until the governor's pace command reports it. `agent: auto` still runs an agent listed in `AIQ_AUTO_AGENTS`; with no pace number it treats that agent's budget as unknown and uses the list order.
- **`auto` is reserved.** It means the queue chooses the agent. A file `agents/auto.json` is rejected.
- `bin/cleanup.sh` prunes old Claude and Grok sessions only.
