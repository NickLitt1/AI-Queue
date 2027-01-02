# AI-Queue

A work queue for AI coding agents built on GitHub itself. Claude Code and Grok Build are built in; any
other command-line agent is [one JSON file](docs/agents.md).

- a **GitHub Projects board** for what to run and where each item stands;
- **self-hosted GitHub Actions runners**, one per agent slot, for claiming and running jobs;
- **Actions run history** for live logs and full transcripts.

Status: pilot. See issue #1.

**How it's meant to be used:** this public repo is the shareable toolkit. Your agent jobs, their logs
and transcripts, and your runners live in **your own private control repo**, made with
`bin/new-control-repo.sh`. See [docs/architecture.md](docs/architecture.md) for why, and
[docs/pilot.md](docs/pilot.md) for setup details.

**Runners:** the recommended setup is the hardened mode, [docs/runner-setup.md](docs/runner-setup.md):
one sudo command per host gives a dedicated no-shell, no-sudo runner user with GitHub App tokens
and no `gh` login on the host, then `--check` proves it. The plain user-service mode is a quick
start, not hardened: its jobs can read everything your login user can.

## Set it up with your AI

Paste this into an AI coding agent (such as Claude Code) running on the Linux machine that will do the work:

```text
Set up AI-Queue for my repo OWNER/REPO.

Clone https://github.com/NickLitt1/AI-Queue, read docs/setup-with-ai.md in it, and follow that guide
step by step. Ask me the questions it lists before you change anything, show me each command that
creates or installs something and wait for my OK, and never ask me to paste a token or key into this
chat. Finish by running the checks at the end and telling me what works and what doesn't.
```

To do it by hand, follow the same steps in [docs/setup-with-ai.md](docs/setup-with-ai.md). It also covers what
comes later: [another repo, updates, reviews and auto-merge](docs/setup-with-ai.md#8-later).

## Layout

| Path | What |
|---|---|
| `.github/workflows/agent-job.yml` | Reusable workflow: one agent job on a self-hosted runner |
| `template/control-repo/` | What `bin/new-control-repo.sh` puts in your private control repo |
| `bin/new-control-repo.sh` | Creates a private control repo, or updates one and keeps its settings |
| `.github/workflows/watch.yml` | Reusable CI wake: fix rounds for failing or conflicting agent PRs |
| `bin/merge-prs.mjs`, `bin/submit-review.mjs`, `lib/pr-merge.mjs` | Auto-merge (off by default): merge what the reviewer App approved |
| `bin/new-reviewer-app.mjs` | Creates the reviewer App in a few clicks and stores its key |
| `bin/watch-prs.mjs`, `bin/track-pr.mjs`, `lib/pr-watch.mjs`, `lib/dispatch.mjs` | CI wake: watch agent PRs; mark the PRs agents open |
| `bin/pickup.mjs`, `lib/pickup.mjs`, `lib/starts-after.mjs`, `lib/close-keywords.mjs`, `lib/markdown.mjs` | Issue pickup, report only so far: which labelled issues could start a job, and why the others wait ([docs/architecture.md](docs/architecture.md#issue-pickup)) |
| `lib/pr-review.mjs`, `bin/post-review.mjs` | Review loop: review, fix, review again until clear ([docs/architecture.md](docs/architecture.md#reviews)) |
| `runner/install-watch-timer.sh` | systemd timer that starts the watcher every 10 min (GitHub cron is best effort) |
| `bin/governor.mjs`, `bin/governor-apply.mjs`, `lib/governor.mjs`, `runner/install-governor.sh` | Board header with pace and the next slot time (pin the board's status update panel to keep it in view); optionally pace-managed runners |
| `bin/board-sweep.mjs`, `lib/board-sweep.mjs` | In the watcher: moves board items when their PR merges, their gate date comes or they go stale |
| `bin/setup-board.mjs` | Creates or checks the Projects board and its `Agent` field |
| `bin/checkout-target.sh` | The job's worktree of the target repo, from the per-host git cache (host login) |
| `bin/deps-cache.sh` | Per-host `node_modules` cache keyed by lockfile |
| `bin/check-gh.sh` | With a token broker, before the agent: stops the job when `gh` doesn't work on this runner |
| `bin/check-push.sh` | Before the agent: stops the job when this runner can't push to the target repo |
| `bin/keep-unpushed.sh`, `bin/scan-commits.mjs`, `bin/keep-transcript.sh` | After it: save commits that weren't pushed; keep the transcript on the runner when its upload fails |
| `bin/cleanup.sh` | End-of-job cleanup; prunes old cache entries and agent sessions |
| `agents/*.json`, `lib/agents.mjs`, `bin/agent-spec.mjs` | Agent files: how to run each agent's CLI ([docs/agents.md](docs/agents.md)) |
| `lib/choose-agent.mjs`, `bin/choose-agent.mjs` | `agent: auto`: choose an agent with a free runner, from `AIQ_AUTO_AGENTS` |
| `bin/agent-test.mjs`, `.github/workflows/agent-test.yml` | Checks an agent on its runner before it gets work |
| `bin/run-agent.sh`, `bin/plain-tool-shell.sh` | Builds the prompt and runs the job's agent from its agent file; keeps color codes out of its tool output |
| `bin/format-stream.mjs`, `lib/stream-format.mjs`, `lib/failure.mjs` | The agent's output (event stream or plain text) and stderr → readable, redacted log + transcript + result |
| `bin/finish.mjs`, `lib/needs-human.mjs` | Decides the board column from the `RESULT:` line (`needs-human=` → Needs human, `gated-until=YYYY-MM-DD` → Time gated, other BLOCKED → Blocked), writes the job summary; a run that ends in Needs human leaves one comment on its issue or PR (job id, RESULT line, run link) |
| `lib/gh-run.mjs` | How the scripts call `gh` |
| `bin/board.mjs` | Sets a single-select field on a Projects board (and, for Time gated runs, the `Gated until` date). The job's final step leaves a future gate in Time gated |
| `prompts/preamble.md` | Rules every unattended run gets |
| `runner/install-runner.sh` | Registers a label-only runner. Quick start: a systemd user service. Hardened (`--user <name> --auth app`, `--check`): see [docs/runner-setup.md](docs/runner-setup.md) |
| `bin/token-broker.mjs`, `lib/token-broker.mjs`, `bin/broker-grant.mjs`, `bin/broker-token.mjs` | Optional token broker: the App keys stay on a control host, agent jobs get 1-hour tokens for their own repo ([docs/token-broker.md](docs/token-broker.md)) |
| `runner/install-runner-hardened.sh`, `runner/git-credential-app.mjs`, `runner/gh-wrapper.sh` | Hardened mode: installer and `--check`, GitHub App git credential helper, `gh` wrapper |
| `.github/workflows/runner-from-scratch.yml` (staged at `runner/ci/` until a maintainer moves it), `test/stub-github.mjs` | CI: the hardened install from scratch on a clean VM, against a stub GitHub |

## Security

- Only call `agent-job.yml` from **private** repos, and only attach agent runners to private repos.
  Job logs and artifacts can contain code and secrets, and a public repo's are public. Outside pull
  requests to a public repo could run code on a self-hosted runner.
- Logs and transcripts are redacted for common token shapes. That is a backstop; the preamble tells
  the agent never to print secrets.
- This repo's own CI runs on GitHub-hosted runners only.

## Changing AI-Queue

See [CONTRIBUTING.md](CONTRIBUTING.md). Tests: `npm test`.
