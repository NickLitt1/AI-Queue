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
   `Ready` items from the board). `-f agent=auto` picks the agent first ([agent: auto](#agent-auto)).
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
     is the recommended setup once more than one person or machine is involved. `finish.mjs` and
     `track-pr.mjs` use the same token, with `AIQ_LOGIN` set to the App's `<slug>[bot]` login.
   - **Repos under two owners** (#59): simplest is one App that any account may install, installed on both.
     With two Apps instead: an App owned by an organization can only be installed on
     that org's repos, so repos under a personal account need a second App. Set variable
     `AIQ_OWNER_APP_OWNER` to that account's login and secrets `AIQ_OWNER_APP_ID` /
     `AIQ_OWNER_APP_PRIVATE_KEY` to its App. A target under that owner (case-insensitive) gets its
     token from the second App; every other target uses `AIQ_APP_ID` as before. The variable set
     with a secret missing fails the run, never falls back. Put the repo in `AIQ_ALLOWED_REPOS` too.
   - With a **token broker** (`AIQ_BROKER_URL`, [token-broker.md](token-broker.md)): same as `app`, but the App's
     key is on the control host, not in the job's secrets. The board steps then run on the control runner.
   - Board steps (Ready, Running, final column, and the sweep in `watch.yml`) get secret
     `board_token` (`AIQ_BOARD_TOKEN`, a classic PAT: `project`, plus `repo`, `read:org` and `read:discussion` for private-repo items) as `GH_TOKEN` when
     it is set; no other step does. Unset, they use the host's `gh` login as before.
4. `bin/run-agent.sh` runs the agent. `bin/format-stream.mjs` shows a readable, redacted live log and
   keeps the full redacted transcript. `bin/finish.mjs` maps the `RESULT:` line to a board column:
   PASS → Done, PARKED → In review, BLOCKED → Blocked, BLOCKED with `gated-until=YYYY-MM-DD` (a real
   date after today, in `AIQ_TZ`) → Time gated, and `needs-human=<x>`, PARTIAL, FAIL or no `RESULT:`
   line → Needs human (`needs-human=` wins over `gated-until=`). A Time gated run's date goes out as
   the finish step's `gated_until` output; the final-column board step writes it to `Gated until`
   (finish runs on the App token, which can't reach a user-owned board). A board missing the
   `Blocked` column or the date field gets the fallback column (Blocked, then Needs human) and a warning;
   re-running `bin/setup-board.mjs --number <n>` adds them (existing `Agent` options are sent back
   with their ids, so every item keeps its value).
   If that item's `Gated until` is still after today, the final step keeps **Time gated** instead of
   the result column and leaves the date alone (a passing run must not end a gate early). The result
   is still the summary's column and the value the repo finish hook gets. "Today" is the caller's
   `AIQ_TZ` variable, else UTC, the same clock the sweep uses.
   When that column is Needs human, it also posts one comment on the issue (or PR) with the job id,
   the `RESULT:` line and the run link (once per job id; input `explain_needs_human`, default on).
5. The run keeps the log, the `transcript` artifact and the summary. The board item moves.

Three checks keep finished work from getting lost:

- **Push access comes first.** Before the agent starts, `bin/check-push.sh` does a dry-run push with the
  same credentials the agent will use. No access: the run fails there and says so (input `check_push`).
- **Unpushed commits are saved.** `bin/keep-unpushed.sh` bundles commits that never reached GitHub into
  `work.bundle`, next to the transcript, before cleanup. In a clone, get them back with
  `git fetch work.bundle 'refs/aiq-kept/*:refs/heads/kept/*'`. Uncommitted changes are not saved.
  A bundle can't be redacted: when the commits add a `.env` file or hold a known secret shape, it stays
  on the runner (`~/.cache/ai-queue/kept/`) and is not uploaded. That check is a backstop, not a
  guarantee. The issue or PR gets a comment however the run ended (unless `explain_needs_human` is off), and a
  re-run that leaves its own gets another.
  On a shared clone (runner host credentials), a worktree the agent adds outside the workspace is found
  only if its full path is in the `git worktree add` command.
- **Nothing fails silently.** When a run needs a person and its comment can't be posted, the run is red.
  A GitHub App needs *Issues: write* for that comment.

If the artifact upload fails (the owner's Actions storage is full, say), `bin/keep-transcript.sh` keeps the
same files on the runner, in `kept/<run id>-<attempt>` under `AIQ_CACHE_DIR`, for
`artifact_retention_days`. The run's summary names the runner and the folder.

`AIQ_ALLOWED_REPOS` limits which repos a control repo will target.

## Machines: reuse what's there, clean what the job made

Runners are meant to run all the time, so a job doesn't start from nothing. Each host keeps a cache
beside its runners (`AIQ_CACHE_DIR`, set by `install-runner.sh`, on the same filesystem as the work
dirs):

- **Git:** one bare clone per target repo per host, shared by that host's runners and refreshed with
  an incremental fetch (under a lock) at the start of each job. The job works in its own git
  worktree of it, so runners never share a working tree. The first clone can be seeded from an
  existing local checkout (`--git-seeds`): read once, never worked in, since an agent could clobber
  uncommitted work there.
- **Dependencies:** `node_modules` keyed by the lockfile hash (plus Node major and platform). A hit is
  hardlinked into the job (seconds, ~no disk); a miss runs `npm ci` once and stores the result. The
  agent is told the deps are installed, not to reinstall, and not to edit them.

At the end of every job, pass or fail, `bin/cleanup.sh` removes what the job made: its worktree
(or, in `self`/`app` mode, the clone's untracked and build output), extra worktrees the agent added,
dependency-cache entries and this runner's agent sessions unused for `cache_days` (default 14). The
caches themselves stay.

## Repo-owned behaviour: skills, rules, setup

A target repo can shape its jobs without changing AI-Queue:

- `skill`: `-f skill=ship -f issue=123` (or `-f pr=45`) runs `.claude/skills/<skill>/SKILL.md` from
  the target repo, as if invoked as `/<skill> 123`. The run launches lean (no slash commands), so the
  prompt tells the agent to read the skill file. `prompt` becomes an extra note.
- `.github/ai-queue/preamble.md`: the repo's own rules, added after AI-Queue's preamble.
- `.github/ai-queue/setup.sh`: replaces the built-in npm cache step (its last line may say
  `restored`, `installed` or `none`).
- `.github/ai-queue/finish.sh`: runs after the job (copied before the agent starts, so the agent
  can't change it), with `AIQ_STATUS` (board column), `AIQ_VERDICT`, `AIQ_REASON`, `AIQ_JOB_ID`,
  `AIQ_SKILL`, `AIQ_ISSUE`, `AIQ_PR`, `AIQ_AGENT`, `AIQ_MODEL`, `AIQ_SESSION_ID`, `AIQ_RESULT_FILE`, `AIQ_RUN_URL`,
  `AIQ_STARTED_AT`, `AIQ_ENDED_AT`. For a repo's own bookkeeping, such as a job-status row its
  dispatchers read. Failures are warnings.
- A workflow you write yourself that calls `agent-job.yml` (not the template's `agent.yml`, which updates replace)
  can also pass `extra_preamble` (a file with more rules, in the
  calling repo), and `track_prs: false` to leave the PRs an agent opens out of the CI wake.
- `job_id`: a caller's id, shown in the run name and prompt, so a bot can find its run
  (`gh run list -w agent.yml --json displayTitle`).

## Which agent runs

The `agent` input names an agent file: `claude` (the default) and `grok` are built in, and a control
repo adds others in its `agents/` folder. [agents.md](agents.md) has the format and the steps. All get
the same prompt, log, transcript, `RESULT:` line and board moves, and a PR's fix rounds use the agent
and model that opened it. `model` is passed to that agent; empty means its default.

A job with a `model` and no `agent` runs on the built-in agent that model belongs to (`opus` → Claude,
`grok` or `grok-<version>` → Grok), so callers from before `agent` existed keep working. Any other
model name without an agent is an error.

In a control repo, an agent's jobs go to runners labelled `<agent>-agent` (`AIQ_RUNNER_LABELS` and
`AIQ_GROK_RUNNER_LABELS` override that for Claude and Grok), so they only reach hosts set up for it.

### agent: auto

`-f agent=auto` runs a short job on the control runner (`AIQ_CONTROL_LABELS`, default `aiq-control`)
that picks the agent. The agent job then runs on that agent's runners. The run summary has one line
saying which was chosen and why.

It only considers `AIQ_AUTO_AGENTS`, in that order, and only an agent with a runner online. One with
an idle runner comes first. Jobs already queued for an agent count against its idle runners, so a
burst of dispatches spreads out instead of all landing on the same one. GitHub creates a job that
`needs` another only after that dependency finishes, so a run can be chosen and still have no agent
job while Board: Ready waits. Each pick is written to `reservations.json` on the control host (next
to the governor state, `~/.local/state/ai-queue/`) and counted until that run's agent job exists.
Choosing runs one at a time, and up to 100 choose jobs can wait their turn. A named agent's choose
job is skipped. GitHub leaves the name of a skipped job as the expression text, so the run name
carries the agent and the queue reads that until the agent job exists. That job is the called one
named `agent / …`, not `agent / Board: Ready`. A dispatch pinned to other labels is not still
queued once that job exists, and it does not count toward `AIQ_REPO_MAX_ACTIVE`. An empty agent
with a `grok-…` model counts as Grok, because that job uses the Grok runners. Review runs
(`review.yml`) count toward the same queues. When several still have
room, the one with the most usage budget left wins, if the governor's pace is known: its `gap` is
how far past the week's target (positive means over), so the agent furthest under it wins. An agent
with no pace number loses to one that has one. With no numbers, the first in the list wins. When
every candidate is busy, the shortest queue wins.

`AIQ_REPO_MAX_ACTIVE` (empty = off) is how many queued or running `agent.yml` and `review.yml` jobs one repo may have
on one agent. Over the limit, auto chooses another agent. Over it on every candidate, the job queues
as usual and does not fail.

A named `agent` skips the choice; that job does not change. A `model` skips it too, and `agent: auto`
with a model is the same as an empty agent with that model: the model picks the agent, and the
runners follow it (`grok-…` goes to the Grok runners). `agent: auto` together with `runner_labels`
is refused, because that would run Claude's CLI on whatever host those labels name. An empty
`agent` still means Claude, unless `AIQ_AUTO_DEFAULT` is exactly `true`. A fix round the watcher
starts keeps the agent and model on the PR's origin marker, because the watcher names them. A
choice that also names a PR stays with the agent that opened it, when that marker is from a trusted
login (`AIQ_BOT_LOGIN`, or the login of the token the choose job uses). If the read fails, the job
warns and chooses an agent anyway; it is not failed. If the runner list can't be
read, the job runs on Claude and the summary says why. The job is not failed or dropped for it.

The choose job reads this control repo's runners and its `agent.yml` and `review.yml` runs. It uses `AIQ_BOARD_TOKEN`
when that secret is set, otherwise the control runner host's `gh` login. A classic token with
`repo` can list runners, read the queue, and read pull requests on the target repos (that last one
is what keeps a manual `auto` dispatch that names a PR on the agent that opened it). A fine-grained
token needs Administration: Read (list runners) and Actions: Read (the queue) on the control repo,
and Pull requests: Read on each target repo. On a hardened runner there is no `gh` login and the
wrapper cannot mint a token for these calls, so `AIQ_BOARD_TOKEN` is required; without it every
`auto` job runs on Claude ([runner-setup.md](runner-setup.md#agent-auto-on-a-hardened-host)).
The Actions `GITHUB_TOKEN` cannot list runners. The reservation file lives on the control host, so
every `aiq-control` runner has to share that home. A pick made on another host is read back from
that choose job's log once the job has finished.

Agent files come from the control repo, never the target repo: an agent file is a command the runner
host executes, and agents can write to the target repo.

To set up a Grok host, as the runner's user:

1. Install Grok Build, then `grok login --device-code`, or put `XAI_API_KEY=...` in
   `~/.config/ai-queue/runner.env` (mode 600) and restart the runner. A stored login wins over the key.
2. Install a runner with the label: `runner/install-runner.sh --repo <control-repo> --name
   <host>-grok-1 --labels grok-agent --path-prepend "$HOME/.local/bin:$(dirname "$(command -v node)")"`.

Grok runs with `--trust`, so the repo's `AGENTS.md` / `CLAUDE.md`, permission rules and hooks load.

## Issue pickup

**Report only so far:** nothing runs it by itself, and it starts no jobs. `bin/pickup.mjs` prints which
labelled issues could start a job now, and why each other one waits. It only reads, with the `gh` login of
whoever runs it:

```bash
node bin/pickup.mjs --control OWNER/CONTROL-REPO \
  --repos '{"OWNER/REPO": {"skill": "ship", "priority": ["urgent"], "max": 2}}'
```

A repo that isn't in `--repos` is never read. Settings per repo, all optional:

| Setting | Default | What |
|---|---|---|
| `label` | `ai:ready` | The label that approves an issue for the queue |
| `labelers` | none | Bots whose label counts too, by login (`my-app[bot]`) |
| `hold` | `["blocked"]` | Labels that keep an issue waiting. `hold`, `hold-…`, `do-not-merge` and `ai-queue-off` always do |
| `priority` | none | Labels that go first, most urgent first. Then the oldest issue |
| `skill` | none | The repo's skill to run; without one the agent works the issue |
| `max` | 1 | Most jobs at once for the repo. Reviews don't count |

A repo with a setting that isn't understood is left out, with a warning.

**A person approves each issue.** The label counts only when someone who can manage the repo's issues added
it (GitHub's triage role or more). An issue form that sets the label itself approves nothing, unless such a
person opened the issue. A queue that approves what its own jobs find keeps itself busy: each fix is checked,
and the check files the next issue. `labelers` lets one bot's label count, for example one that copies
approvals from elsewhere. An agent that uses a person's own login can't be told apart from that person, so
give agents an App.

An approved issue waits when a job is running for it, when an open PR says it closes it (`Fixes #12`), or when
such a PR was merged after the label was added. To have more done after a merge, take the label off and add
it again. A PR linked by hand, in GitHub's Development box, doesn't count: write it in the PR.

**Order.** A line of its own in the issue, or in a comment by a bot or someone who can manage issues:

```
Starts after: #12
Starts after: #12 merged, 2026-12-11T09:00-05:00
After #12 and #15
Blocked by #12
Starts after: #12 closed; releases: hold
```

- `#12 merged` waits until PR #12 is merged, `#12 closed` until issue or PR #12 is closed. `#12` alone, or
  `#12 done`, takes whichever fits: a PR merged, an issue closed.
- A time needs its offset from UTC: `Z` or `-05:00`.
- All conditions have to be met, on all lines.
- `releases: hold` at the end: once they are met, the label `hold` stops counting. It works only when
  the line's author can manage issues or is in `labelers`.

A line that starts this way but can't be read keeps the issue waiting, and the report says why: `After #12
ships`, for example, or an issue in another repo. A line of its own counts in a code block too, so write an
example in `backticks`.

## Reviews

For the repos in the control repo's `AIQ_REVIEW_REPOS`, the watcher (`watch.yml`, every 10 minutes) also
runs a review loop on every open PR:

1. CI is green at the PR's head: it starts `review.yml` for that commit.
2. The reviewer reads the PR, checks it against the repo's own contributor rules and docs, and ends with `RESULT: PASS review=CLEAR` or `review=CHANGES`. A script posts
   that with the findings as one PR comment. Anything above a nit means changes.
3. Changes: a fix round starts on the PR's branch, with the agent that opened the PR. It fixes each
   finding or answers it with evidence.
4. The new commit goes back to step 1, until a round is clear.

It stops for a human after `AIQ_MAX_REVIEW_ROUNDS` rounds in a row that weren't clear (default 7), when a
fix round disputes every finding, or when a review or its fix round ended three times without a result (no
verdict, or no new commit). The tries are 2 and 6 hours apart, so a 5-hour usage limit doesn't use them up.
A start that GitHub itself drops (HTTP 5xx) is repeated within half a minute, unless the run shows up after all.
A job that is still queued or running never counts, however long it waits: the watcher looks up its run in
the control repo.
To start a PR over, comment `/ai-queue restart` on it, as a login the watcher trusts.

- **Which PRs:** those from branches of the repo itself. Never a fork's: a review runs the PR's code on
  the runner host. Drafts wait. Other bots' PRs are skipped unless labelled `ai-queue`. The label
  `ai-queue-off` stops everything for a PR, for example while you are pushing to it yourself. A person's PR
  stays theirs: only review findings start fix rounds on it, not CI failures, unless it has the `ai-queue`
  label. So if a fix round's own commit fails CI there, the loop waits for the author.
- **CI is required:** a PR with no checks is never reviewed.
- **The reviewer can't change the PR** through the token it gets with a GitHub App: that one is read-only.
  On a host with its own `gh` or git login (or the hardened mode's App key) that is a guard against
  mistakes, not a wall: the prompt is what stops it. The repo's `finish.sh` hook doesn't run for reviews.
- **A clear round is advice.** Its comment proves nothing: an agent that can comment as your App could write
  the marker the watcher reads. Auto-merge needs a real approval instead (next section).
- **The reviewer** is `AIQ_REVIEW_AGENT` / `AIQ_REVIEW_MODEL`: a different agent or a stronger model than the
  one that writes finds more. It must be Claude or Grok (a `text` agent keeps only its last lines).
  `AIQ_REVIEW_RUNNER_LABELS` gives reviews runners of their own.
- **Markers:** the loop's state is in PR comments (`aiq:review`, `aiq:reviewed`, `aiq:fix`, `aiq:stopped`), trusted only
  from the watcher's login and `AIQ_BOT_LOGIN`.

## Auto-merge

Off unless `AIQ_MERGE_REPOS` names a repo, and it only logs until `AIQ_MERGE_MODE` is `live`. The `watch` job
then runs `bin/merge-prs.mjs` after the review loop. It squash-merges a PR, pinned to the commit it checked,
when all of this holds:

- the reviewer App (`AIQ_REVIEWER_LOGIN`) approved exactly the head commit, and that is its last word;
- nobody else's last review asks for changes;
- every check passed, at least one of them really ran, and there are no conflicts;
- the branch has everything that is on the default branch;
- it is a branch of the repo itself, not a draft, and its base is the default branch;
- it has no label `hold`, `hold-…`, `do-not-merge` or `ai-queue-off`;
- it touches no `.github` folder, no path in `AIQ_MERGE_HOLD_PATHS`, and, in AI-Queue itself, none of the
  files that decide merges or handle the reviewer App's key. Those PRs wait for a human.

What can't be read counts as a no.

- **Where the approval comes from:** `review.yml` has a second job, `verdict`, that records the round's result
  as the reviewer App's approval or request for changes. It runs on a GitHub machine, so the App's key never
  reaches a runner host. A round uses about one GitHub Actions minute for it. `AIQ_VERDICT_RUNNER_LABELS` moves
  it to a runner of your own; an agent on that host may then be able to read the key and approve its own PRs.
- **What it doesn't protect against:** the verdict itself comes from the runner host, and the merge uses the
  watcher's login. An agent that can start workflows in the control repo, or use a host `gh` login that can
  merge, doesn't need to fake anything. So use hardened mode, and don't install the agents' App on the control
  repo.
- **PRs that are behind:** the watcher merges the default branch into the oldest approved one. CI and the review
  then run again on the new commit, which costs a review round per PR that has to catch up. The others wait
  up to 2 hours for it.
- **One step per repo and run:** a merge changes what the next PR has to be up to date with.
- **No approval though the round was clear?** Look at the `verdict` job. Then comment `/ai-queue restart` on the
  PR to have it reviewed again.

## Pace: decided at dispatch, shown on the board

Runners listen all the time, like CI runners: an idle runner costs no AI usage, and a job only
runs when something dispatches one. Pace is for the week as a whole (keep usage near the week's
%, leaving room for interactive work), so it decides what **starts**: the producers check it before
they dispatch, and a job that started under pace finishes even if it goes over.

`runner/install-governor.sh` installs a timer (every 3 min) that runs the repo owner's **pace
command** (prints `{"ais": {"claude": {"cap", "tier", "gap", "slotAt", "slotNote"}}}`; you
write it, AI-Queue ships none) and works out the board header (the project's short
description), with times in the zone chosen at install (`--timezone`, default the host's):
`Claude +0.1 · paused · slot ~4:05 PM EST · runners 2/2 │ Grok −1.3 · normal │ as of 3:31 PM EST`.

The governor makes **no GitHub call** (#46). A host `gh` login readable by every agent job is what
it used to need, and there is no token on the host it could use instead. So it splits in two:

- **On the host** (`bin/governor.mjs`, the timer): pace, which runner services listen, and the
  state file `~/.local/state/ai-queue/governor.json`. Its `wants` records the `aiq-paused` label
  each runner should carry (runner id from the unit's `.runner` file), the boards for the header
  and the `fleet` to count.
- **In the `watch` job** (`bin/governor-apply.mjs`, step "Apply the runner governor"): it reads that
  file on its `aiq-control` runner (so that runner must be on the governor's host; input
  `governor_state` names another path) and, with `board_token`, adds or removes `aiq-paused` where
  it has to change, counts the fleet's runners and writes the header, "as of" the governor's tick.
  Unset `board_token`: the host's `gh` login, as before. Labels need `repo` on the token (admin on
  the control repo), the header `project`.

A local file is the one place both sides reach with no token. The file is writable by the host
user, agent jobs included, so the step only does what the governor could ask for: the
`aiq-paused` label and no other, on the control repo's runners only, and the header only on boards
of the watch job's `project_owner`. A file older than 30 minutes (the governor stopped) changes
nothing. Labels and header now lag the governor by up to one watch run (~10 min, longer when
GitHub's cron is late and the host timer can't dispatch). That is safe: `aiq-paused` routes no
job (`runs-on` matches the labels a job asks for, and no job asks for it; a stopped runner takes
nothing anyway), it only tells monitoring a pace stop from an outage. In the gap a pace-stopped
runner can look down for one watch interval, so monitoring that pages on an unlabelled offline
runner should wait 15 minutes first. By default (`manageRunners` off) nothing is ever paused and
the step only clears stale labels.

To see it while you look at the board, open the project's status update panel (the project
details pane on the right of the board) and pin it; GitHub shows the short description there and
keeps the panel open across views.

Opt-in (`"manageRunners": true` in its config): also stop idle runners over the pace cap, labelled
`aiq-paused` so monitoring can skip them, and start them again, for a setup whose dispatchers
don't check pace. Busy runners are never stopped. Off by default: stopped runners look like
outages to monitoring.

## What still needs a `gh` login on the runner host

The goal is nothing. With secrets `AIQ_APP_ID`, `AIQ_APP_PRIVATE_KEY` and `AIQ_BOARD_TOKEN`
(`project`, `repo`, `read:org`, `read:discussion`) set:

| Part | Host login? |
|---|---|
| Agent jobs (`agent.yml`): checkout, push, board steps, finish, track-pr | No |
| `watch` job: PR watcher, board sweep, governor labels and header | No |
| Governor timer (`aiq-governor`) | No (#46) |
| Watch timer (`install-watch-timer.sh`: `gh workflow run watch.yml`) | **Yes.** Without it, `watch` runs only on GitHub's best-effort cron |
| One-off setup by a person: `install-runner.sh` (registration token), `install-watch-timer.sh`, `new-control-repo.sh`, `setup-board.mjs` | Yes, while you run it; log out after |

Without the App secrets, agent jobs push and clone with the host login (`host` mode); without
`AIQ_BOARD_TOKEN`, the board steps, the `watch` job and the governor's labels and header use it.

## CI wake: agents find out when their PR fails

A run that ends with a PR link labels that PR `ai-queue` and posts an origin marker comment (which
issue it came from, which model). Those `gh pr` calls name the repo with `-R`. If marking the PR
fails, the run summary says so and the log has a warning; the step stays green, and nothing watches
that PR until a later run marks it. The control repo's `watch.yml` runs every 10 minutes on a light
`aiq-control` runner and checks every open `ai-queue` PR in `AIQ_ALLOWED_REPOS`:

- CI finished and failed on the head commit, or the branch conflicts with its base → it dispatches
  `agent.yml` on that branch with a fix-round prompt (the failing checks and their links, "switch to
  the branch, fix, run the checks, push, no new PR, don't hide unrelated failures"), and posts a
  marker for that head commit;
- at most one round per head commit, and `AIQ_MAX_FIX_ROUNDS` (default 3) per PR; then one comment
  says it's a human's now, and the board item goes to Needs human;
- CI still running, green, or no checks → nothing.

It polls rather than listening for events, so target repos need no workflow, token or webhook.
Markers are only trusted from the watcher's own login and the ones in `AIQ_BOT_LOGIN`. Removing the `ai-queue` label from a PR stops
the watcher for it.


The same job also sweeps every configured board (`AIQ_PROJECT_NUMBER` plus each `AIQ_PROJECTS`
value) and moves an item with an `Agent` value to **Done** when its work is over:

- its issue or PR is closed or merged;
- it is In review, Needs human, Blocked or Failed, and a PR of the issue's own merged after the item got that
  value: one GitHub links as closing the issue, one whose title ends `(#N)`, or one whose body says
  `fixes/closes/resolves #N`. Repos that keep issues open until a deploy still see Done;
- it has been Needs human, Blocked or Failed for `AIQ_STALE_DAYS` days (input `stale_days`, default 3; 0
  turns it off) with no change. The agent's part is long over by then and the issue itself still
  shows what's open; a new dispatch puts the item back in Running.

It also handles **Time gated** work, which nobody can move before a date (the end of a season, a
pilot's week). The date is the board's `Gated until` Date field, the first day the gate is open,
judged in `AIQ_TZ` (input `timezone`, default UTC):

- an open item with a future `Gated until` moves to Time gated from any column except Running
  (a job is mid-run). Done is included, so a finish that wrote Done over a still-shut gate is put
  back on the next sweep. A run that ends `RESULT: BLOCKED …
  gated-until=YYYY-MM-DD` sets the date and the column itself; the job's final board step keeps an
  existing future date in Time gated immediately, so the card does not sit in Done until that sweep;
- a Time gated item never expires, and on its date goes back to Needs human for someone to pick
  up. One with no date stays where a person put it.

Each move logs its reason in the watch run.
The job sets In review when its PR opens; the merge happens later, outside any job. (GitHub's
built-in "Item closed" project workflow only sets `Status`, not `Agent`.)

## Next

Tracked in #1: a dispatcher (board `Ready` → run when a runner is free), pacing (usage limits),
resume on another runner, and a
template repo users can create from directly.
