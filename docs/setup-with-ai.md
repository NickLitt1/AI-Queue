# Set up AI-Queue (a guide for an AI agent, or for you)

You are setting up AI-Queue for the person you're working with. The result: a private **control repo**
that runs AI jobs on their machine, and one finished test job.

In the commands, `<control>` is the control repo (`<owner>/ai-queue-ops`), `<repo>` a repo agents work on
(`<owner>/<name>`), and `<agent>` is `claude`, `grok`, or the name of an agent file.

## Rules

- Run this on the machine that will run the jobs. If you are in a cloud sandbox or a container, stop and
  say so: you'd install the runner in the wrong place.
- Ask the questions in step 1 first. Before each command marked **OK first**, show it and wait for a yes.
- **Never attach a runner to a public repo.** The control repo is private, always. The scripts refuse a
  public one: don't work around that.
- Never ask for a token or key in the chat, print one, or put one on a command line. That includes
  short-lived ones. The person runs the login commands themselves, in their own terminal.
- If a step fails, find out why. Don't skip it, and don't loosen a setting to get past it.
- Don't change the target repo. AI-Queue needs nothing in it.

## 1. Look and ask

Check, without changing anything:

```sh
uname -s; id -u                                 # Linux, and not 0: don't run this as root
systemctl --user is-system-running              # "running" or "degraded" are both fine
node --version                                  # 20 or later
git --version; curl --version | head -1
git config --global user.name; git config --global user.email    # both set
gh auth status                                  # admin on the owner's repos; scopes include repo and workflow
claude --version                                # or the CLI of the agent they want
```

If something is missing, say what and how to fix it. The person runs these themselves if needed:
`gh auth refresh -s workflow` (without that scope GitHub refuses the control repo's files) and
`gh auth setup-git` (AI-Queue uses git over HTTPS, even if they normally use SSH). macOS and Windows can't
host a runner with these scripts.

Then ask:

1. Which repo(s) should agents work on?
2. What should the private control repo be called? Suggest `<owner>/ai-queue-ops`.
3. Which agent: Claude Code, Grok Build, or another CLI ([agents.md](agents.md))?
4. Do they want a GitHub Projects board that shows each job's state?
5. **Quick start or hardened?**
   - **Quick start** takes a few minutes. Jobs run as their own user, with approvals turned off: an agent can
     read, change or delete anything that user can, and act on every repo their `gh` login reaches.
   - **Hardened** uses a separate system user and a GitHub App limited to the repos they name. It needs
     `sudo` and takes longer. Recommend it for anything beyond a trial, and always when a target repo is
     public: strangers can write issues and comments there, and agents read them.

Tell them that jobs use their AI subscription or API credit, and that agents push branches and open PRs.

## 2. The control repo

From a checkout of AI-Queue. First see whether it exists: `gh repo view <control>`. **If it does, stop and
ask.** The script pushes to its default branch and overwrites `README.md`, `agents/README.md` and the
workflows from the template. It also clears the allowed repos, board and runner labels unless you pass them
again (`--allowed`, `--project-owner`, `--project-number`, `--runner-labels`); `gh variable list -R <control>`
shows the current ones.

```sh
bin/new-control-repo.sh --repo <control> --allowed "<repo>" --dry-run
```

**OK first**, then the same without `--dry-run`. For a board, add `--board`; it needs
`gh auth refresh -s project`, which the person runs.

Always pass `--allowed`. Without it, a job may target any repo the machine can reach.

For another CLI, add its agent file to the control repo now ([agents.md](agents.md)).

## 3. Quick start

Skip to step 4 for hardened.

**Login.** The person does this in their own terminal:

- **Claude:** with a subscription, `claude setup-token`, then a line `CLAUDE_CODE_OAUTH_TOKEN=...` in
  `~/.config/ai-queue/runner.env`. With API credit, `ANTHROPIC_API_KEY=...` there instead.
- **Grok:** `grok login --device-code`, or `XAI_API_KEY=...` in the same file.
- **Another CLI:** its own login.

You may create the empty file for them, only if it doesn't exist:
`install -D -m 600 /dev/null ~/.config/ai-queue/runner.env`.

**Runners.** Run each with `--dry-run` first and check that its "PATH prepend" line lists the folders. Then
**OK first**:

```sh
DIRS="$(for c in <cli> node gh; do dirname "$(command -v "$c")"; done | awk '!s[$0]++' | paste -sd:)"
runner/install-runner.sh --repo <control> --name "$(hostname -s)-agent-1" --labels <agent>-agent --path-prepend "$DIRS"
runner/install-runner.sh --repo <control> --name "$(hostname -s)-control-1" --labels aiq-control --path-prepend "$DIRS"
```

- `<cli>` is the agent's program (`claude`, `grok`). Set `DIRS` in the same shell as the installs. With a
  version manager that uses per-shell folders (fnm), use the real folder instead.
- One runner runs one job at a time. Add `-agent-2` and so on for more.
- The second runner is for short housekeeping calls, so they never wait behind a long job.

Continue at step 5.

## 4. Hardened

Follow sections 1 to 3 of [runner-setup.md](runner-setup.md), with these points:

- **Registration token:** leave out `--token-file`. The installer then gets one itself from the `gh` login of
  the person running sudo, and nothing is printed.
- **Agent:** `--labels <agent>-agent --agent-cli <cli>`. The login goes in a file that the person writes:
  Claude's token with `--oauth-token-file`, anything else as `KEY=value` with `--secrets-env` (such as
  `XAI_API_KEY` or `ANTHROPIC_API_KEY`). `~/.config/ai-queue/runner.env` isn't used.
- **Programs:** the agent's CLI, node and `gh` must all be installed outside `/home`.
- **Second runner:** run the install again with another `--name` and `--labels aiq-control`.
- **Board token:** the watcher (step 5) and any board need more than the App's tokens give. The person makes a
  classic token with `repo`, `project`, `read:org` and `read:discussion`, then runs
  `gh secret set AIQ_BOARD_TOKEN -R <control>`, which asks for it. If they don't want that, skip the watcher
  and the board.

## 5. The watcher

It starts a fix round when an agent's PR fails CI or conflicts. Check that it works, then install its timer,
**OK first**:

```sh
gh workflow run watch.yml -R <control> -f dry_run=true
gh run list -R <control> -w watch.yml -L 1      # must end in success
runner/install-watch-timer.sh --repo <control>
```

The timer, and quick-start runners, stop when the person logs out unless they allow them to stay:
`loginctl enable-linger "$USER"` (**OK first**).

## 6. Check it

These two jobs use a little of the person's AI limits, so **OK first**.

```sh
gh api repos/<control>/actions/runners -q '.runners[]|"\(.name) \(.status) \([.labels[].name]|join(","))"'
gh workflow run agent-test.yml -R <control> -f agent=<agent>
gh run list -R <control> -L 3                   # then: gh run watch <id> -R <control>
```

Every runner must be `online`, and every agent-test check must pass. Then one real job that changes nothing:

```sh
gh workflow run agent.yml -R <control> -f agent=<agent> -f repo=<repo> -f prompt="Read the README and list the commands CI runs. Change nothing and open no PR."
gh run view <id> -R <control> --log | grep RESULT:
```

It passes when the run is green and the log has the agent's `RESULT: PASS` line. Its "Check push
access" step also proves that the runner can push to that repo, without creating anything.

| Problem | Look at |
|---|---|
| Run stays queued | No online runner has the job's label. Compare the labels above with `<agent>-agent` |
| Run fails before any step, or the runner won't register | In an organization: Settings → Actions → General must allow reusable workflows and actions from `NickLitt1/AI-Queue` and `actions/*`, and self-hosted runners for repos |
| "Libicu's dependencies is missing" | `sudo ~/aiq-runners/<name>/bin/installdependencies.sh` (hardened: `/var/lib/<runner user>/runners/<name>/bin/…`), then the install again |
| "is not logged in" | Quick start: step 3, then `systemctl --user restart aiq-runner-<name>`. Hardened: run the installer again with the new login file; it restarts the runner |
| "is not on this runner's PATH" | `--path-prepend` lacks the CLI's folder |
| Can't clone or push the target | Quick start: `gh auth setup-git`. Hardened: the App must be installed on that repo, and `--serve` must list it |
| The board doesn't move | Hardened: `AIQ_BOARD_TOKEN` (step 4). Quick start: `gh auth refresh -s project` |

## 7. Hand over

Tell the person, briefly:

- what you created: the control repo, runners and timer, by name;
- what you checked and the result, and anything you skipped;
- how to run a job: `gh workflow run agent.yml -R <control> -f agent=<agent> -f repo=<repo> -f issue=<n>`;
- how to stop a runner for good: `systemctl --user disable --now aiq-runner-<name>` (hardened:
  `sudo systemctl disable --now aiq-runner-<name>`), and the timer:
  `runner/install-watch-timer.sh --repo <control> --uninstall`;
- that logs are in the control repo's Actions tab, and that it must stay private.
