# Token broker: keep the keys off the agent host

Off by default. Without it, a job's runner holds your GitHub App's private key (as a job secret, and on
a hardened runner also on disk) and the board token. An agent that may use `sudo`, or that gets past the
runner user, can read them, and they don't expire.

With it, a second machine, the **control host**, holds the keys and runs no agents. Use another VM or
another computer, not another user on the agent host.

| On the control host | On the agent host |
|---|---|
| The App keys, in the broker's own account | 1-hour tokens for the repos of the jobs it runs |
| The `aiq-control` runner: watcher, board moves, `agent: auto`, the reviewer's `verdict` job | The agent runners and the agents' own logins |
| A `gh` login or the board token | One ticket per running job |

## How a job gets a token

1. The `Board: Ready` job, on the control runner, asks the broker for a **ticket** through a unix socket.
   The ticket names one repo.
2. The agent job trades the ticket for a 1-hour token at `AIQ_BROKER_URL`. The job sets up
   `git` and `gh` to do the same when the token runs out, so long jobs keep working on any runner.
   It then tries `gh` once. If that fails, for example because the runner has a `gh` wrapper of its own that
   clashes with this one, the job stops before the agent starts.
3. The first trade moves the board item to Running.
4. The last job, on the control runner, ends the ticket and sets the final column.

- A ticket works for the job's repo only (plus `extra_repos`, if you list any), and only for repos in the
  broker's own list, whatever the workflow asks for. Unused, it ends after 25 hours. In use, it ends an hour after the
  job's time limit at the latest.
- A tool in a job can ask for less than the job may have: `POST /token` with
  `{"ticket": "...", "repo": "acme/web", "permissions": {"contents": "read", "pull_requests": "write"}}`.
  The token gets those permissions, without any the job may not have, and the answer's `permissions` lists
  what it got. Without `permissions` it gets all of the job's. This guards against mistakes, not against the
  agent: it has the ticket, and can ask for the rest.
- A review gets a read-only ticket, and a second one that can comment but not push.
- To re-run a job, use **Re-run all jobs**: the old ticket has ended.

## What it doesn't do

- Tickets and tokens are on the agent host while a job runs. Jobs on the same host can take each other's if
  an agent there is root. A token already handed out works until its hour is over.
- The review's verdict still comes from the agent host. A job that is root there could fake another
  job's clear review. Give reviews a host of their own (`AIQ_REVIEW_RUNNER_LABELS`) if that matters to you.
- The agents' own logins (Claude, Grok) stay on the agent host.
- People who can read the control repo's logs can see a job's ticket in them. It has ended by the time the run is over.

## Set it up

You need a control host with Node 22 and an `aiq-control` runner, and a network path from the agent host
to one port on it. Traffic is plain HTTP, so keep that path private (one machine's loopback, or a VPN).

1. On the control host, make a user `aiq-broker` with no login, whose group the control runner's user is in.
   The runner's user must not be able to read the broker's files. The socket is open to that group only.
2. Put each App's `app-id` and `private-key.pem` in a folder only `aiq-broker` can read.
3. Write `/etc/aiq-broker/config.json`:

   ```json
   {
     "listen": "127.0.0.1:8099",
     "socket": "/run/aiq-broker/control.sock",
     "state": "/var/lib/aiq-broker/tickets.json",
     "repos": ["acme/web", "acme/api"],
     "apps": [{ "owners": ["acme"], "dir": "/etc/aiq-broker/acme", "login": "acme-ai[bot]" }],
     "board_token_file": "/etc/aiq-broker/board-token"
   }
   ```

   | Key | Meaning |
   |---|---|
   | `repos` | The only repos a job may work on. Leave out the control repo, and repos whose merges change your machines |
   | `apps` | One per GitHub App, with the `owners` whose repos it covers |
   | `apps[].permissions` | What an agent's token may do. Default: `contents`, `pull_requests` and `issues` write. Add `"actions": "read"` and `"checks": "read"` for agents that read CI, and `"workflows": "write"` only if agents must change workflow files. Name only what the App has |
   | `extra_repos` | Optional, `{"acme/web": ["acme/docs:read"]}`: more repos that one repo's jobs may reach |
   | `board_token_file` | Optional: lets the broker move an item to Running. Without it, items stay in Ready until the job ends |

4. Check it with `node bin/token-broker.mjs --config /etc/aiq-broker/config.json --check`, then run the same
   command without `--check` as a system service for that user, with `RuntimeDirectory=aiq-broker` and
   `StateDirectory=aiq-broker`.
5. Give the control runner's user a `gh` login with what `AIQ_BOARD_TOKEN` has.
6. Set the repo variable `AIQ_BROKER_URL` in the control repo. Run one agent job and one review. To go back,
   clear it.
7. When both work, remove the keys: rerun `install-runner.sh` on hardened agent hosts with `--auth broker` (log
   out `gh` and remove git credentials on others), delete
   the `AIQ_APP_*`, `AIQ_OWNER_APP_*` and `AIQ_BOARD_TOKEN` secrets from the control repo, then **make new
   keys and revoke the old ones**. The agent host could have kept a copy of those.

Until step 7 the old keys are still exposed; a run warns about it while the App secrets are still there.

`gh_command` wrappers run from the target repo's code, so they don't work for board moves with a broker.
