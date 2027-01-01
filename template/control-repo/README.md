# AI-Queue control repo

This **private** repo is where your AI agent jobs run and where their records live: live logs,
transcripts and summaries in Actions run history, and the self-hosted runners that do the work.
The code comes from the public [AI-Queue](https://github.com/NickLitt1/AI-Queue) toolkit; nothing of
yours goes there.

Keep this repo private. Job logs and transcripts can contain code from the repos agents work on.

## Run a job

```sh
gh workflow run agent.yml -R <this-repo> -f repo=owner/name -f issue=123
gh run watch -R <this-repo>
```

Jobs run on Claude. Add `-f agent=grok` for Grok Build, `-f agent=<name>` for any agent you add in
[`agents/`](agents/README.md), or `-f agent=auto` to let the queue choose (below). `-f model=<m>`
picks that agent's model.

The result is in the run: the live log, the job summary (`RESULT:` line, cost, session id) and the
`transcript` artifact. With a board configured, the item's `Agent` field moves Running → Done /
In review / Needs human / Blocked / Time gated / Failed. An item whose `Gated until` is still ahead
stays Time gated; the result is still in the run summary and the repo finish hook.

## Let the queue choose

```sh
gh variable set AIQ_AUTO_AGENTS -R <this-repo> --body "claude,grok"
gh workflow run agent.yml -R <this-repo> -f repo=owner/name -f issue=123 -f agent=auto
```

`auto` considers those agents, in that order, and only if one of their runners is online. It prefers
an agent with an idle runner, and counts jobs already queued so a burst of dispatches spreads out.
A pick is recorded on the control host until that run's agent job exists. Choosing runs one at a
time, and a waiting choose is kept (up to 100), so the next one sees the pick even while Board:
Ready is still queued. A named agent is counted from the run name until its agent job exists
(`agent / …`, not the Ready job), including when that job was pinned to other labels.
Review jobs count toward the same queues. When several have room, the one furthest under its usage budget wins, if the runner governor's pace
is known; otherwise the first in the list. When all are busy, the shortest queue wins. The run
summary says which agent was chosen and why, in one line.

An empty `agent` still means Claude. Set `AIQ_AUTO_DEFAULT` to `true` to make empty mean `auto`.
A named `agent` is never overridden. `agent: auto` with a `model` skips the choice and lets the
model pick the agent, the same as leaving `agent` empty. `agent: auto` with `runner_labels` is
refused: name the agent, or leave the labels empty. A fix round the watcher starts
already names its agent. A manual `auto` dispatch that names a PR stays with that author when the
origin marker is from `AIQ_BOT_LOGIN` or from the token's own login.

`AIQ_REPO_MAX_ACTIVE` (a number, empty = off) is how many queued or running agent or review jobs one repo may have
on one agent. Over it, auto picks another agent; over it on every agent, the job queues anyway.

The choose job runs on the watcher runner (`AIQ_CONTROL_LABELS`) and reads this repo's runners and
its `agent.yml` and `review.yml` runs. It uses `AIQ_BOARD_TOKEN` when set, otherwise that host's `gh` login. A classic
token with `repo` can list runners, read the queue, and read pull requests on the target repos.
A fine-grained token also needs **Administration: Read** (runners)
and **Actions: Read** (the queue) on this repo, and **Pull requests: Read** on each target repo
(so a dispatch that names a PR can stay with its author). The workflow's own `GITHUB_TOKEN` cannot list
runners. On a hardened runner there is no `gh` login, so `auto` needs `AIQ_BOARD_TOKEN`; without it
the job runs on Claude. If the runner list can't be read, the job runs on Claude and the summary says so.

An existing control repo needs this `agent.yml` (update with `bin/new-control-repo.sh`) before
`auto` does anything. Until `AIQ_AUTO_AGENTS` is set, `auto` runs on Claude.
Details: [architecture.md](https://github.com/NickLitt1/AI-Queue/blob/main/docs/architecture.md#agent-auto).

## Settings

| Repo variable | Meaning |
|---|---|
| `AIQ_ALLOWED_REPOS` | Comma list of repos jobs may target. Empty = any repo the runner host can reach. |
| `AIQ_RUNNER_LABELS` | JSON list of runner labels, default `["claude-agent"]`. A dispatch can override it for one job with the `runner_labels` input, e.g. `-f runner_labels='["claude-agent","big-host"]'` to keep a heavy job on runners that also carry `big-host` |
| `AIQ_GROK_RUNNER_LABELS` | The same for Grok jobs, default `["grok-agent"]`. Any other agent's jobs run on `["<agent>-agent"]` |
| `AIQ_AUTO_AGENTS` | Agents `agent: auto` may choose, comma list, first preferred, e.g. `claude,grok`. Only ones with a runner online. Empty = auto runs on Claude |
| `AIQ_AUTO_DEFAULT` | `true` makes an empty `agent` mean auto. Unset or anything else: empty still means Claude |
| `AIQ_REPO_MAX_ACTIVE` | How many queued or running agent or review jobs one repo may have on one agent before auto chooses another. Empty = no limit. Over the limit on every agent, the job queues anyway |
| `AIQ_PROJECT_OWNER`, `AIQ_PROJECT_NUMBER` | Projects board to update (empty = none) |
| `AIQ_PROJECTS` | Per-repo boards, JSON `{"owner/repo": N}`; repos not listed use `AIQ_PROJECT_NUMBER` |
| `AIQ_PROJECT_FIELD` | Single-select field the run moves (default `Agent`) |
| `AIQ_TZ` | Time zone that decides when a `Gated until` date has come, e.g. `Europe/Berlin` (default `UTC`) |
| `AIQ_STALE_DAYS` | Days without a change before an item in Needs human, Blocked or Failed moves to Done (default 3; 0 = never) |
| `AIQ_HUMAN_CATEGORIES` | Which `needs-human=` tags put an item in Needs human, e.g. `go,secret,decision,prod-write,hand-merge`; others go to Blocked. Empty = all of them do |
| `AIQ_WATCH_REPOS` | Repos the CI-wake watcher covers (default `AIQ_ALLOWED_REPOS`); leave out a repo with its own fix-round dispatcher |
| `AIQ_CONTROL_LABELS` | JSON runner labels for the watcher and the `agent: auto` choose job (default `["aiq-control"]`) |
| `AIQ_BROKER_URL` | Where agent runners reach your token broker, e.g. `http://10.0.2.2:8099`. Jobs then get their tokens there and no long-lived key goes to the agent host ([docs/token-broker.md](https://github.com/NickLitt1/AI-Queue/blob/main/docs/token-broker.md)). Empty = off |
| `AIQ_OWNER_APP_OWNER` | A login whose repos get their token from the second App (`AIQ_OWNER_APP_ID`); empty = one App for every repo (#59) |
| `AIQ_MAX_FIX_ROUNDS` | Fix rounds per PR before it's handed to a human (default 3) |
| `AIQ_REVIEW_REPOS` | Repos whose PRs are reviewed until clear (see Reviews). Empty = off |
| `AIQ_BOT_LOGIN` | Your GitHub App's login, e.g. `my-app[bot]`. Needed for reviews when `AIQ_APP_ID` is set, so the watcher trusts what jobs post, and so `agent: auto` trusts an origin marker when a dispatch names a PR. With a second App, both logins, comma-separated |
| `AIQ_REVIEW_AGENT`, `AIQ_REVIEW_MODEL` | Who reviews (default: Claude, its default model) |
| `AIQ_REVIEW_RUNNER_LABELS` | JSON runner labels for reviews, e.g. `["review-agent"]` (default: that agent's runners) |
| `AIQ_MERGE_REPOS` | Repos whose approved PRs are merged (see Auto-merge). Empty = off |
| `AIQ_MERGE_MODE` | `live` merges. Anything else only logs what it would merge |
| `AIQ_REVIEWER_LOGIN` | The reviewer App's login, e.g. `my-reviewer[bot]`. Needed for auto-merge |
| `AIQ_MERGE_HOLD_PATHS` | More paths a human merges, e.g. `infra/,Dockerfile` (one that ends in `/` is a folder) |
| `AIQ_VERDICT_RUNNER_LABELS` | JSON runner labels for the short job that records the approval, e.g. `["aiq-control"]`. Default: a GitHub machine, which keeps the reviewer App's key off your runner hosts. Set it only if you can't use GitHub's machines: agents on that host may then be able to read the key and approve PRs |
| `AIQ_MAX_REVIEW_ROUNDS` | Review rounds per PR before it's handed to a human (default 7) |

| Secret | Meaning |
|---|---|
| `AIQ_APP_ID`, `AIQ_APP_PRIVATE_KEY` | Optional GitHub App. The agent gets a 1-hour token for the target repo and pushes as the App. Without it, the agent uses the runner host's `gh` / git login. |
| `AIQ_OWNER_APP_ID`, `AIQ_OWNER_APP_PRIVATE_KEY` | Optional second GitHub App, for repos under the login in variable `AIQ_OWNER_APP_OWNER` (an org's App can't be installed on another owner's repos). Both are required once that variable is set. |
| `AIQ_BOARD_TOKEN` | Optional classic PAT for the Projects board (an App token can't reach a user-owned project): `project`, plus `repo`, `read:org` and `read:discussion` when the board holds private-repo issues. Only the board steps, the `watch` job (PR watcher and board sweep, AI-Queue code only) and the `agent: auto` choose job get it; with `repo` the watcher needs no host login, and the choose job can list this repo's runners and `agent.yml` and `review.yml` runs. A fine-grained token needs Administration: Read and Actions: Read on this repo for that list, and Pull requests: Read on each target repo so a dispatch that names a PR stays with its author (a classic token's `repo` scope already includes all three). On a hardened runner there is no `gh` login, so `auto` needs this secret. Without the secret, those steps use the runner host's `gh` login, and on a hardened host `auto` runs on Claude. |

With all three secrets set, no step in `agent.yml` or `watch.yml` needs a `gh` login on the runner
host, and neither does the runner governor (it makes no GitHub call; `watch.yml` applies its
`aiq-paused` labels and board header). What still needs one:

- the watch timer (`runner/install-watch-timer.sh` runs `gh workflow run watch.yml`); without a
  login, `watch.yml` runs only on GitHub's best-effort cron;
- one-off setup while you run it: `install-runner.sh` (registration token),
  `install-watch-timer.sh`, `new-control-repo.sh`, `setup-board.mjs`.

## CI wake

PRs that agents open get the `ai-queue` label. `watch.yml` checks them every 10 minutes and starts
a fix round when CI fails or the branch conflicts: at most one round per commit and
`AIQ_MAX_FIX_ROUNDS` per PR, then it hands the PR to a human. Remove the label to stop it for a PR.
`gh workflow run watch.yml -f dry_run=true` shows what it would do. GitHub's cron is best effort
(frequent schedules can be delayed for an hour or dropped), so also start it from the runner host:
`runner/install-watch-timer.sh --repo <this-repo>`.

## Reviews

```sh
gh variable set AIQ_REVIEW_REPOS -R <this-repo> --body "owner/name"
gh variable set AIQ_BOT_LOGIN -R <this-repo> --body "my-app[bot]"     # only with a GitHub App
gh workflow run watch.yml -R <this-repo> -f dry_run=true               # see what it would review
```

Every open PR in those repos from a branch of the repo itself is reviewed when its CI is green. Findings
start a fix round, and the new commit is reviewed again, until a round is clear. Each round is a full
agent job, so it uses your AI limits. Label a PR `ai-queue-off` to leave it alone
(create the label once per repo: `gh label create ai-queue-off -R owner/name`). Nothing is merged
unless you turn on auto-merge.
Leave out a repo that has its own review loop.
Details: [architecture.md](https://github.com/NickLitt1/AI-Queue/blob/main/docs/architecture.md#reviews).

## Auto-merge

Off by default. It squash-merges a PR once a **second GitHub App**, the reviewer, approved its exact last
commit, CI is green and the branch is up to date. A separate App is the point: agents can post as the first
one, so its comments prove nothing.

1. Here, under Settings → Environments, create `ai-queue-reviewer` and allow only the `main` branch. (A plan
   without environments for private repos, such as GitHub Free, can't do this, and the script in step 2 needs
   it: set the App up by hand, as described there.)
2. On your own computer, not on a runner host (the App's private key passes through the script), run AI-Queue's `bin/new-reviewer-app.mjs --control <this-repo>` and open the page it prints. It creates the
   App with one permission, Pull requests: read and write, and stores its id and key in that environment.
   Add `--org ORG` when the repos belong to an organization: otherwise the App is yours and can't be installed
   there. Add `--public` when your repos have different owners, such as you and an organization: one reviewer
   then serves them all. Install the App on the target repos only, not on this one.
   By hand instead: create such an App, and add the secrets `AIQ_REVIEWER_APP_ID` and
   `AIQ_REVIEWER_APP_PRIVATE_KEY` to the environment. (If your plan has no environments for private repos,
   use repo secrets.)
3. Set the variables. It only logs until the last one:

```sh
gh variable set AIQ_REVIEWER_LOGIN -R <this-repo> --body "my-reviewer[bot]"
gh variable set AIQ_MERGE_REPOS -R <this-repo> --body "owner/name"      # also in AIQ_REVIEW_REPOS
gh workflow run watch.yml -R <this-repo> -f dry_run=true                 # "would merge ..."
gh variable set AIQ_MERGE_MODE -R <this-repo> --body live
```

PRs that touch a `.github` folder always wait for you, and so does one labelled `hold` or `do-not-merge`.
Details: [architecture.md](https://github.com/NickLitt1/AI-Queue/blob/main/docs/architecture.md#auto-merge).

## Update

Get the latest AI-Queue, then from its checkout:

```sh
bin/new-control-repo.sh --repo <this-repo> --dry-run    # which files would change
bin/new-control-repo.sh --repo <this-repo>
```

Settings stay as they are unless you pass an option for them. If you edited one of the template's files here, the
script shows the difference and stops: move the edit to a setting above, then run it with `--overwrite`.
The scripts that jobs run come from AI-Queue's `main` and need no update.

## Runners

Install with AI-Queue's `runner/install-runner.sh --repo <this-repo> --name <host>-agent-N`. One
runner is one concurrent job. The watcher needs one light runner too:
`--name <host>-control-1 --labels aiq-control` (it only runs short `gh` calls). A job can target any repo, because it clones the target itself.

With the runner governor (`runner/install-governor.sh`), put the `aiq-control` runner on the
governor's host: `watch.yml` reads the governor's state file there
(`~/.local/state/ai-queue/governor.json`) and sets the runners' `aiq-paused` label and the board
header from it, with `AIQ_BOARD_TOKEN` (labels need its `repo` scope). Only boards of
`AIQ_PROJECT_OWNER` get the header.
