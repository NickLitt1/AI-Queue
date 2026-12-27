# Set up AI-Queue (a guide for an AI agent, or for you)

You are setting up AI-Queue for the person you're working with. The result: a private **control repo**
that runs AI jobs on their machine, and one finished test job.

## Rules

- Run this on the machine that will run the jobs. If you are in a cloud sandbox or a container, stop and
  say so: you'd install the runner in the wrong place.
- Ask the questions in step 1 first. Before each command marked **OK first**, show it and wait for a yes.
- **Never attach a runner to a public repo.** The control repo is private, always; the repo the agents work
  on may be public. Both scripts refuse a public one: don't work around that.
- Never ask for a token or key in the chat, print one, or put one on a command line. The person runs the
  login commands themselves, in their own terminal.
- If a step fails, find out why. Don't skip it, and don't loosen a setting to get past it.
- Don't change the target repo. AI-Queue needs nothing in it.

## 1. Look and ask

Check, without changing anything:

```sh
uname -s; systemctl --user is-system-running    # Linux with systemd is required
node --version                                  # 20 or later
git --version; curl --version | head -1
gh auth status                                  # logged in, with admin on the owner's repos
claude --version                                # or the CLI of the agent they want
```

If something is missing, say what and how to install it. macOS and Windows can't host a runner with these
scripts.

Then ask:

1. Which repo(s) should agents work on?
2. What should the private control repo be called? Suggest `<owner>/ai-queue-ops`.
3. Which agent: Claude Code, Grok Build, or another CLI ([agents.md](agents.md))?
4. Do they want a GitHub Projects board that shows each job's state?
5. **Quick start or hardened?** Quick start is a few minutes, but jobs run as their own user and can read
   everything that user can. Hardened uses a separate system user and a GitHub App, needs `sudo`, and is
   the one to leave running. Recommend hardened for anything beyond a trial.

Tell them that jobs use their AI subscription or API credit, and that agents can push branches and open
PRs in the repos they name.

## 2. The control repo

From a checkout of AI-Queue. Dry run first:

```sh
bin/new-control-repo.sh --repo <owner>/ai-queue-ops --allowed "<owner>/<repo>" --dry-run
```

**OK first**, then the same without `--dry-run`. For a board, add `--board`; it needs
`gh auth refresh -s project`, which the person runs. If the control repo exists already, read its variables
first (`gh variable list -R <control>`): this script clears `AIQ_ALLOWED_REPOS`, the board and the runner
labels when you don't pass them again.

Always pass `--allowed`. Without it, jobs may target any repo the machine can reach.

## 3. The agent's login

The person does this in their own terminal, as the user jobs will run as:

- **Claude:** `claude setup-token`, then a line `CLAUDE_CODE_OAUTH_TOKEN=...` in
  `~/.config/ai-queue/runner.env`, mode 600.
- **Grok:** `grok login --device-code`, or `XAI_API_KEY=...` in the same file.
- **Another CLI:** its own login, plus an agent file ([agents.md](agents.md)).

You may create the empty file for them (`install -D -m 600 /dev/null ~/.config/ai-queue/runner.env`, only
if it doesn't exist). For hardened mode, see step 4 instead.

## 4. The runners

**Hardened:** follow [runner-setup.md](runner-setup.md) from top to bottom, including its `--check`. Then
install the `aiq-control` runner below the same way, with another `--name`.

**Quick start**, **OK first** (each has `--dry-run`):

```sh
DIRS="$(dirname "$(command -v claude)"):$(dirname "$(command -v node)")"
runner/install-runner.sh --repo <control> --name "$(hostname -s)-agent-1" --labels claude-agent --path-prepend "$DIRS"
runner/install-runner.sh --repo <control> --name "$(hostname -s)-control-1" --labels aiq-control --path-prepend "$DIRS"
```

- For another agent, use its CLI in `DIRS` and the label `<agent>-agent`.
- One runner runs one job at a time. Add `-agent-2` and so on for more.
- The second runner is for short housekeeping calls, so they never wait behind a long job.
- To keep them running after logout: `loginctl enable-linger "$USER"` (**OK first**).

Then start the watcher that fixes failing PRs, **OK first**: `runner/install-watch-timer.sh --repo <control>`.

## 5. Check it

```sh
gh api repos/<control>/actions/runners -q '.runners[]|"\(.name) \(.status) \([.labels[].name]|join(","))"'
gh workflow run agent-test.yml -R <control> -f agent=claude
gh run list -R <control> -L 3          # then: gh run watch <id> -R <control>
```

Every runner must be `online`, and every agent-test check must pass. Then one real job that changes nothing:

```sh
gh workflow run agent.yml -R <control> -f repo=<owner>/<repo> \
  -f prompt="Read the README and list the commands CI runs. Change nothing and open no PR."
```

It passes when the run is green and its log ends with a `RESULT: PASS` line.

| Problem | Look at |
|---|---|
| Run stays queued | No online runner has the job's label. Compare the labels above with `<agent>-agent` |
| "is not logged in" | Step 3, then restart the runner: `systemctl --user restart aiq-runner-<name>` |
| "is not on this runner's PATH" | `--path-prepend` lacks the CLI's folder |
| Can't clone or push the target | The runner user's git login, or the App isn't installed on that repo |

## 6. Hand over

Tell the person, briefly:

- what you created: the control repo, runners and timer, by name;
- what you checked and the result, and anything you skipped;
- how to run a job: `gh workflow run agent.yml -R <control> -f repo=<owner>/<repo> -f issue=<n>`;
- how to stop: `systemctl --user stop aiq-runner-<name>`, and for the timer
  `runner/install-watch-timer.sh --repo <control> --uninstall`;
- that logs are in the control repo's Actions tab, and that it must stay private.
