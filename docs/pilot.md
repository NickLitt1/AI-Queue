# Pilot: agent jobs on self-hosted Actions runners

Tracking issue: #1. The pilot runs next to the existing queue for about a week, on a small set of items,
to decide whether the board + runners design replaces it.

## What it is

- **`.github/workflows/agent-job.yml`**, a reusable workflow. A private repo calls it; it runs one
  Claude Code job on a runner labelled `claude-agent`, in a fresh checkout of the calling repo.
- **Live log**: the job log shows the agent's messages, each tool call (`▶ Bash: …`) and the first 60
  lines of each tool result, redacted. It streams while the job runs and stays in run history.
- **Full transcript**: the `transcript` artifact holds the whole redacted stream-json, the prompt and
  the final result event (30 days by default).
- **Job summary**: board column, the `RESULT:` line, turns, duration, cost and session id.
- **Board**: if `project_owner` / `project_number` are set, the run sets a single-select field
  (default `Agent`) to `Running` at the start and to the final column at the end.

| Agent ended with | Column |
|---|---|
| `RESULT: PASS …` | Done |
| `RESULT: PARKED …` | In review |
| `RESULT: BLOCKED … gated-until=YYYY-MM-DD` (a real date after today) | Time gated, with `Gated until` set to that date |
| `RESULT: BLOCKED …` with no `needs-human=` (or a bad or past `gated-until=`) | Blocked |
| `RESULT: PARTIAL …` with a wait tag: a dependency (`blocked-by=#N`, `waits on #N`, `starts after #N`) or `wait=<reason>` (e.g. `wait=infra`) | Blocked (Time gated with a future `gated-until=`) |
| `RESULT: PARTIAL / FAIL …` otherwise (words in the reason are never read as a wait), no `RESULT:` line, or a `needs-human=` marker in the person categories | Needs human |
| error, max turns, timeout, cancel | Failed |

An item whose `Gated until` is still ahead stays **Time gated** when the job finishes, whichever row
above the result was. The `RESULT:` line is still in the summary and, through the repo finish hook,
in the job-status record. The sweep puts an open Done item back too, if a finish wrote Done over a
shut gate.

Needs human means a person has to act (set the repo variable `AIQ_HUMAN_CATEGORIES`, e.g. `go,secret,prod-write,hand-merge,decision`, to limit which `needs-human=` tags count; unset means any, and another tag goes to Blocked. Leave `go` out and every GO ask lands in Blocked instead of Needs human): the run said so with `needs-human=<go|secret|decision|prod-write|hand-merge>`,
or it ended without a `RESULT:` line. **Blocked** is waiting on something else (another PR, the job's
time limit, infrastructure) and isn't counted as anyone's. `gated-until=` on the RESULT line is how a
run says "nothing moves before this date"; `needs-human=` wins when both are there.

The control repo's watch job later moves In review, Needs human, Blocked and Failed items to Done when
the issue's own PR merges, and Needs human / Blocked / Failed ones after 3 days with no change. An open
item whose `Gated until` date is still ahead moves to **Time gated** from any column except Running
(Done included) and comes back to Ready on that date (see [architecture](architecture.md)).

The pilot uses its own field, not the board's `Status`, so it can't fight with anything that already
writes `Status`.

## Setup

### 1. Board

`bin/new-control-repo.sh --repo <owner>/<ops> --board` does this for a control repo. For any project:

```sh
bin/setup-board.mjs --owner <owner> --create "AI Queue" --link-repo <owner>/<ops>   # new or same-titled project
bin/setup-board.mjs --owner <owner> --number <n>                                    # an existing project
```

It adds a single-select field `Agent` with `Ready, Running, In review, Needs human, Time gated, Done,
Failed, Blocked`, and a Date field `Gated until`. An existing `Agent` field that lacks columns gets
them appended at the end: setup-board reads the options and sends every existing one back unchanged,
in order and with its id, then adds the missing ones. Options keep their values when they are sent back
with their ids; existing options are never renamed, recolored, reordered or removed. As a check, it
snapshots every item's `Agent` value first and compares afterwards; if any changed, it restores them by
option name and exits non-zero with the list. `--dry-run` prints what it would add and changes nothing.
(A board made before `Blocked` existed: re-run `setup-board.mjs --number <n>`. Until then a Blocked
run lands in Needs human, and a Time gated one whose date can't be written in Blocked or Needs human.) It also adds a Board view with columns by `Agent` ("Agent board"), since the project's
default view uses `Status`. The API can create views but not edit or delete them.

The token the job uses for board calls needs project access. Either pass the `board_token` secret
(a classic PAT with `project`, plus `repo`, `read:org` and `read:discussion` when the board holds private-repo issues; gh's project commands insist on `read:org` and `read:discussion`; a GitHub App installation token can't reach a
user-owned project), or give the runner host's `gh` login the `project` scope
(`gh auth refresh -s project`), or pass `gh_command` to use a wrapper that has it. `board_token` goes
to the board steps only (Ready, Running, final column; the sweep, PR watcher and governor step in
`watch.yml`), never to the agent.

What still needs a `gh` login on the runner host is listed in
[architecture](architecture.md#what-still-needs-a-gh-login-on-the-runner-host): with the App and
`board_token` secrets set, only the watch timer (`install-watch-timer.sh`) and one-off setup. The
runner governor makes no GitHub call; the `watch` job applies its runner labels and board header.

### 2. Runner

Recommended: the hardened mode in [runner-setup.md](runner-setup.md) (a dedicated runner user,
GitHub App tokens, no `gh` login on the host). The quick start below runs jobs as your own user.

On the host that will run agents, logged in as the user whose Claude Code login and git credentials
the agent should use:

```sh
runner/install-runner.sh --repo <owner>/<private-repo> --name <host>-agent-1 \
  --labels claude-agent --path-prepend "$HOME/.local/bin:$(dirname "$(command -v node)")"
```

- The script refuses public repos, and registers with `--no-default-labels`, so no other workflow
  (`runs-on: self-hosted`, `linux`, …) can land on the runner.
- One runner is one slot. Add slots with more `--name`s. Take a slot away by stopping its unit
  (cancels a running job), or drain it by removing its label (the current job finishes first).
- The agent pushes with the host's git credentials, not the run's `GITHUB_TOKEN` (PRs opened with
  `GITHUB_TOKEN` don't trigger CI).

### 3. Caller in the private repo

`.github/workflows/agent.yml` on the default branch (manual dispatch needs it there):

```yaml
name: agent
on:
  workflow_dispatch:
    inputs:
      issue: { description: "Issue number", required: false, type: string }
      prompt: { description: "Task (empty = work the issue)", required: false, type: string }
      model: { required: false, type: choice, options: [sonnet, opus, haiku], default: sonnet }
permissions:
  contents: read
jobs:
  agent:
    uses: NickLitt1/AI-Queue/.github/workflows/agent-job.yml@main
    with:
      issue: ${{ inputs.issue }}
      prompt: ${{ inputs.prompt }}
      model: ${{ inputs.model }}
      project_owner: <owner>
      project_number: "<number>"
    secrets:                                         # all optional
      app_id: ${{ secrets.AIQ_APP_ID }}              # agent, finish and track-pr act as the App
      app_private_key: ${{ secrets.AIQ_APP_PRIVATE_KEY }}
      board_token: ${{ secrets.AIQ_BOARD_TOKEN }}    # board steps; else the host's gh login
```

Dispatch: `gh workflow run agent.yml -R <owner>/<repo> -f issue=123`.

The scripts are fetched at the same commit as the workflow, so pinning `@v1` (or a SHA) in `uses:`
pins both. `ai_queue_ref` is an optional override (empty by default); set it only to run scripts
from a different ref than the workflow.

## Not in the pilot yet

- **Dispatcher** (Ready → run in priority order when a runner is idle). Runs are dispatched by hand.
  Don't queue many runs at once: a run waiting for a runner fails after about a day.
- **Pacing**: nothing checks usage limits before a run starts.
- **Ending a run to wait for CI**: agents are told to end with `RESULT: PARKED` (→ In review), but
  nothing wakes them again when CI finishes.
- **Resume on another runner**: `resume_session` only works on the runner that ran the session.
- **Dependency cache**: each run checks out fresh (`git clean`), so installs aren't reused.

## What to compare at the end

- Did the board and run history match reality, from every device, without "sync" lag?
- Were transcripts complete and readable when you needed them?
- Failures caused by the runner setup vs by the agent.
- Time spent maintaining the pipeline vs the existing queue in the same week.
