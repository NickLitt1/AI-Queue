# Architecture: public toolkit, private control repo

AI-Queue is split in two, so the tool can be shared while nobody's work is exposed.

| | Public **AI-Queue** (this repo) | Private **control repo** (one per user or team) |
|---|---|---|
| Holds | Reusable workflows, scripts, installer, agent rules, docs, tests | A small caller workflow, settings (repo variables), optional App secrets |
| Runs | Its own CI, on GitHub-hosted runners only | Every agent job, on its own self-hosted runners |
| Keeps | Nothing about anyone's work | Live logs, transcripts, job summaries (Actions run history) |
| Visibility | Public | **Private, always** |

Start one with `bin/new-control-repo.sh --repo <owner>/ai-queue-ops`.

## Why a control repo, not public runs

- **Logs and artifacts of a public repo are public.** An agent can print anything it reads: file
  contents, private code it cloned, values the redaction backstop doesn't recognise. In a public
  run, one mistake is published at once and may be cached or indexed.
- **Self-hosted runners must never serve a public repo**, because outside pull requests could run code
  on the machine. GitHub-hosted runners avoid that, but they have no Claude subscription login:
  you'd store an API key as a secret, pay per token, and rely on masking against output the agent
  controls.
- **On a personal account, a runner serves one repo.** A control repo gives one home for runners
  that work on many repos: each job clones its target itself. In an organization, org-level runners
  are another option (by default they don't serve public repos), but the logs still need a private
  home when the target is public, so the control repo stays.
- **Not a hosted app or service.** A hosted service would need a server, and it would hold users' code
  and transcripts: the exposure this design avoids. Everything here runs on GitHub plus your own
  machines.

Public repos can still get agent work. The run happens in the control repo, and only the branch,
commits and PR land in the public repo, as with any contributor.

## How a job runs

1. `gh workflow run agent.yml -R <control> -f repo=owner/name -f issue=N` (later: a dispatcher picks
   `Ready` items from the board).
2. The caller passes its settings to `agent-job.yml@<ref>`, which runs on a runner with the
   configured labels (default `claude-agent`).
3. **Target checkout and identity**, decided per run:
   - `self`: the target is the calling repo. It uses `actions/checkout`, but doesn't keep the run's
     `GITHUB_TOKEN`; the agent pushes with the host's credentials (PRs opened with `GITHUB_TOKEN`
     don't trigger CI).
   - `host`: another repo, no App. `bin/checkout-target.sh` clones it with the runner host's own
     git/`gh` login, reusing an earlier clone.
   - `app`: secrets `AIQ_APP_ID` / `AIQ_APP_PRIVATE_KEY` are set. A 1-hour installation token scoped
     to the target repo is used for checkout, git push and `gh`, so the agent acts as your App. This
     is the recommended setup once more than one person or machine is involved.
4. `bin/run-agent.sh` runs the agent. `bin/format-stream.mjs` shows a readable, redacted live log and
   keeps the full redacted transcript. `bin/finish.mjs` maps the `RESULT:` line to a board column.
5. The run keeps the log, the `transcript` artifact and the summary. The board item moves.

`AIQ_ALLOWED_REPOS` limits which repos a control repo will target.

## Next

Tracked in #1: a dispatcher (board `Ready` → run when a runner is free), pacing (usage limits),
ending a run to wait for CI and waking it after, resume on another runner, Grok runners, and a
template repo users can create from directly.
