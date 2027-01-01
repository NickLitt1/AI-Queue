# Runner setup (hardened, recommended)

This guide sets up an agent runner host from scratch in the **hardened mode** of
`runner/install-runner.sh`. One sudo command per host. Rerunning it is safe.

> **Install node and the agent CLIs outside `/home` first.** The runner unit sets
> `ProtectHome=tmpfs`, so jobs can't see `/home` or `/root`. node from nvm, or a CLI in
> `~/.local/bin`, won't be found by jobs. Put them in `/usr/local/bin` or `/opt/...` and pass
> their directories with `--path-prepend`. `--check` fails if one doesn't resolve.

| | Quick start (`install-runner.sh --repo … --name …`) | Hardened (`sudo install-runner.sh --user … --auth app …`) |
|---|---|---|
| Jobs run as | you, as a systemd **user** service | a dedicated system user: no shell, no sudo, home 0700 |
| Jobs can read | everything you can: your `gh` login, SSH keys, cloud and cluster configs, other tools' tokens | their own home only. Other users' homes are hidden (`ProtectHome=tmpfs`), and `NoNewPrivileges=yes` |
| GitHub auth | your `gh` login and git credentials | GitHub App installation tokens, minted per git call by a credential helper, only for the repos the runner serves and with only the permissions named. No `gh` login on the host |
| Jobs longer than 1 hour | not affected (they use your login) | handled: the expired job token is never sent, and `gh` falls back to fresh App tokens |
| Tested | unit tests | unit tests, and a from-scratch install on a clean VM in CI (`runner-from-scratch.yml`) |

The quick-start mode stays, for trying AI-Queue out. Use the hardened mode for anything you leave running.

## 1. Before you start

On the host:

- Linux with systemd, `sudo`, `git`, `curl`, `openssl`.
- **node 20 or later and the agent CLI** (`claude`, and `grok` if you run Grok Build) installed
  **outside any home directory**, e.g. in `/usr/local/bin` or `/opt/...`. The runner's jobs can't see
  `/home` or `/root`, so a CLI installed with nvm or into `~/.local/bin` won't be found. `--check`
  tells you if one doesn't resolve.

On GitHub:

- Your **private control repo** (made with `bin/new-control-repo.sh`). Never attach a self-hosted
  runner to a public repo.
- A **GitHub App** that the host uses for git and `gh`:
  1. Create it under your account or organization (Settings → Developer settings → GitHub Apps).
     No webhook is needed.
  2. Repository permissions: **Contents** read and write, **Pull requests** read and write,
     **Issues** read and write, **Metadata** read. Add **Workflows** read and write only if agents
     may change files under `.github/workflows/`. Even then, the host's helper asks for `workflows` only with
     `AIQ_ALLOW_WORKFLOWS_PERMISSION=1` (section 2).
  3. Install it on every repo agents work on, and on the control repo.
  4. Note the **App ID** and generate a **private key** (a `.pem` file).
- A **Claude Code OAuth token** for unattended runs: `claude setup-token`, saved to a file.

You may use the same App for the control repo's `app_id` / `app_private_key` secrets
(see `agent-job.yml`). The host's copy of the key is separate: it lives only on the host, readable
only by the runner user.

## 2. Install

Get a runner registration token for the control repo. It is valid for one hour. Run this anywhere
you have an admin `gh` login (it need not be the runner host):

```sh
gh api -X POST repos/<owner>/<control-repo>/actions/runners/registration-token -q .token
```

Then, on the host, from a checkout of AI-Queue, paste it on stdin:

```sh
sudo runner/install-runner.sh --user <runner-user> --auth app \
  --repo <owner>/<control-repo> --name <runner-name> --labels claude-agent \
  --app-id <app-id> --app-key <path/to/app-key.pem> \
  --oauth-token-file <path/to/oauth-token> \
  --serve <owner>/<repo>,<owner>/<other-repo> \
  --admin-user <your-login> --sudoers \
  --token-file -
```

Placeholders: `<runner-user>` is a new system user name (e.g. `aiq-runner`); `<runner-name>` names
this slot (e.g. `<host>-agent-1`); `<your-login>` is your own account on the host.

Options:

| Option | What |
|---|---|
| `--token-file FILE` or `-` | the registration token from a file or stdin. Without it, the invoking admin's `gh` login is used if there is one. Not needed once the runner is registered |
| `--app-key`, `--oauth-token-file` | copied in with mode 0600; their values are never printed. Leave them off on a rerun to keep what is installed |
| `--secrets-env FILE` | more job secrets as `KEY=value` lines (e.g. `XAI_API_KEY` for Grok Build). Copied into the secrets env file |
| `--auth broker` | instead of `--auth app`: no App key on this host; leave off `--app-id` and `--app-key`. Jobs get tokens from the broker on your control host ([token-broker.md](token-broker.md)). Rerunning an `app` install with it deletes the key |
| `--serve` | the repos jobs work on: jobs get App tokens for these only (`AIQ_ALLOWED_REPOS`), and `--check` tests `git ls-remote` on each. Default: `--repo` |
| `--admin-user` | your login (default: the user running sudo). `--check` proves jobs can't read its home |
| `--sudoers` | lets `--admin-user` run `sudo systemctl start` / `stop` on this runner's unit without a password, for pause windows. Nothing else |
| `--path-prepend "DIR:DIR"` | extra directories for the job `PATH` (after the `gh` wrapper, before the system dirs) |
| `--agent-cli claude,grok` | the CLIs `--check` expects on the job `PATH` (default `claude`) |
| `--home DIR` | the runner user's home (default `/var/lib/<runner-user>`) |
| `--prefix DIR` | where the shared helper and wrapper go (default `/opt/ai-queue`) |
| `--version X.Y.Z` | actions/runner version (default: latest) |

It ends with `--check` and exits non-zero if anything fails.

### What it sets up

- **The runner user**: a system account with no login shell, in no admin group, home 0700.
  The runner, its work dir and the per-host cache live in that home.
- **The App credential helper** (`<prefix>/bin/aiq-git-credential-app`). It answers git for
  `https://github.com` with a fresh installation token, scoped to the one repo in the request
  (`useHttpPath`). Its limits:
  - **Repos:** only those on `AIQ_ALLOWED_REPOS`, which the installer writes into the job env:
    every `--serve` repo, plus the control repo (`--repo`) **read-only** if it isn't served. The
    job's target repo (`AIQ_TARGET_REPO`, or `TARGET_REPO` as `agent-job.yml` sets it) is allowed
    too. Owner-wide or path-less requests (a token for every repo in the installation) are refused
    unless `AIQ_ALLOW_INSTALLATION_WIDE=1`.
  - **Permissions:** every request names them. git gets `contents: write, metadata: read`; the `gh`
    wrapper also gets `pull_requests: write, issues: write`. Override with `AIQ_TOKEN_PERMISSIONS` /
    `AIQ_GH_TOKEN_PERMISSIONS` (`contents=write,metadata=read` or JSON). `workflows` is refused
    unless `AIQ_ALLOW_WORKFLOWS_PERMISSION=1`, even when the App has it.
  - **Over-grants:** the helper checks the permissions and repos GitHub returns. If GitHub grants
    more than was asked for, it refuses and prints no credential.

  Put any of these opt-ins in the secrets env (`--secrets-env`) so systemd passes them to jobs.
  They narrow what a token can do. They are not a sandbox: the job runs as the user that owns
  the App key.

  The helper reads the App config from `AIQ_APP_DIR` (`<home>/app`), **never from `$HOME`**:
  `actions/checkout` runs git with `HOME` set to a temp dir, and with the job token's header cleared
  (next point) the helper is the only credential checkout has.
- **The long-job fix.** `actions/checkout` saves the job's token as an `http.https://github.com/.extraheader`
  in the repo's git config. That token expires after an hour, and git keeps sending it. The job env
  adds an empty `http.https://github.com/.extraheader` through `GIT_CONFIG_*`, after the helper
  entries. Env config comes after every config file, and an empty value clears the list, so git
  never sends the saved token and asks the helper instead.
- **A `gh` wrapper** first on the job `PATH`. When a job's `GH_TOKEN` is missing or has expired (a
  401), it mints a fresh App token for the repo (`-R`, `GH_REPO`, the job's target repo, or the
  checkout's origin) through the helper, so the same allowlist and permissions apply. Then it runs
  the real `gh`. It has a recursion guard: on re-entry it goes straight
  to the real `gh`, and it never runs a copy of itself.
- **Env files** in `/etc/ai-queue/`: `runner-<name>.env` (the job env, not secret) and
  `runner-<name>.secrets.env` (root, 0600; systemd reads it, the runner user can't).
- **A system unit**, `aiq-runner-<name>.service`, with `User=<runner-user>`, `NoNewPrivileges=yes`
  and `ProtectHome=tmpfs`.
- **Registration** with `--no-default-labels`, so only workflows asking for your labels land on it.
  The script refuses a public `--repo`.

## 3. Check

```sh
sudo runner/install-runner.sh --check                  # every hardened runner on the host
sudo runner/install-runner.sh --check --name <runner-name>
```

Read-only. It checks:

- the unit runs as the runner user, with `NoNewPrivileges` and `ProtectHome=tmpfs`;
- the runner user has no login shell, no admin group, no sudoers rule, no `gh` login;
- file modes: home 0700, App key 0600, secrets env 0600 root;
- the job env sets `AIQ_APP_DIR` and `AIQ_ALLOWED_REPOS`, and has the empty extraheader entry after
  the helper entries;
- **inside the unit's own sandbox and env** (via `systemd-run`): the job can't sudo, can't read the
  secrets env or the admin's home; `gh` is the wrapper; node and the agent CLIs resolve; the helper
  refuses a repo not on the allowlist and a token with `workflows`; and
  `git ls-remote` works on each `--serve` repo with a temp `HOME` and a planted stale extraheader,
  just as `actions/checkout` leaves things;
- if registered, the unit is active.

## 4. More slots, pause windows

- **Another slot**: rerun with another `--name` (same `--user`). Slots share the user, App config
  and cache.
- **Pause**: `sudo systemctl stop aiq-runner-<runner-name>` (a running job is cancelled) and
  `start` again. With `--sudoers`, your admin user can do that without a password. To drain instead
  (finish the current job, take no new ones), remove the runner's label in GitHub.
- The runner governor (`install-governor.sh`) manages quick-start (user service) runners only.

## 5. Upgrade

Update your AI-Queue checkout, then rerun **the same command** (the secret file options can be left
off). Only what differs is rewritten. It prints each change and `N changes`; a rerun with nothing
new prints `0 changes`. If the unit or its env changed, the unit is restarted, which cancels a job in
progress: drain the runner first. `--check` runs at the end.

### From the quick-start (user service) mode

On the host, as your own user:

1. Drain the old runner (remove its label in GitHub) and wait for its job to finish.
2. Stop it: `systemctl --user disable --now aiq-runner-<name>.service`, then remove
   `~/.config/systemd/user/aiq-runner-<name>.service`.
3. Remove the old registration in GitHub (repo Settings → Actions → Runners), or with a removal
   token: `./config.sh remove --token <removal-token>` in the old runner dir.
4. Note any job secrets you kept in `~/.config/ai-queue/runner.env` (e.g. `CLAUDE_CODE_OAUTH_TOKEN`,
   `XAI_API_KEY`). Pass them with `--oauth-token-file` / `--secrets-env`.
5. Run the hardened install (section 2). It can reuse the same runner name and labels.
6. Once `--check` passes and a job has run, delete the old runner dir. If the host's `gh` login
   was only there for AI-Queue, log it out (`gh auth logout`).

## 6. Rollback

```sh
sudo systemctl disable --now aiq-runner-<runner-name>.service
sudo rm -f /etc/systemd/system/aiq-runner-<runner-name>.service /etc/ai-queue/runner-<runner-name>.* \
  /etc/sudoers.d/aiq-runner-<runner-name>
sudo systemctl daemon-reload
```

Remove the runner in GitHub (Settings → Actions → Runners), then install the quick-start mode again
if you want it. When no hardened runner is left, `sudo userdel -r <runner-user>` and
`sudo rm -r /opt/ai-queue` remove the user (with its App key and cache) and the shared helper.

## agent: auto on a hardened host

A hardened host has no `gh` login. The `agent: auto` choose job lists the control repo's runners
and its `agent.yml` and `review.yml` runs, and, when a dispatch names a PR, reads that repo's
pull-request comments so the job stays with the agent that opened it. The `gh` wrapper only mints
an App token when the command names a repo (`-R`, `GH_REPO`, the job's target, or the checkout's
origin). These calls don't, so nothing is minted. The App in section 1 also has no Administration
permission, which listing runners needs.

Set `AIQ_BOARD_TOKEN` on the control repo or every `auto` job runs on Claude and the summary says
the runner list couldn't be read. A classic PAT needs `repo` (runners, the queue, and pull requests
on the target repos). A fine-grained token needs **Administration: Read** and **Actions: Read** on
the control repo, and **Pull requests: Read** on each target repo.

Each pick is recorded in `~/.local/state/ai-queue/reservations.json` (the runner user's home, next
to the governor state) until that run's agent job exists. Choosing runs one at a time, and a
waiting choose is kept. Every runner with the control labels has to share that home, so the next
choose sees the pick. A pick made on another host is read back from that job's log once it has
finished.

## CI

`.github/workflows/runner-from-scratch.yml` runs this installer on a clean GitHub-hosted Ubuntu VM
for every change: a dummy App key, a local stub GitHub (`test/stub-github.mjs`), the install, `--check`,
a rerun that must report `0 changes` and leave every file untouched, and proof that `--check` fails
on a job env without the extraheader entry, without `AIQ_APP_DIR` or without `AIQ_ALLOWED_REPOS`. It uses no secrets and
registers no runner. Make its `hardened-install` job a required status check on `main`.
