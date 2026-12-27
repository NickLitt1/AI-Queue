# Runtime rules (unattended agent on a self-hosted runner)

- Nobody is watching this session live and nobody can answer a question. Don't ask; decide, or stop with `RESULT: BLOCKED`.
- Background shells don't wake you. Never end the turn waiting for a notification. Run waits (CI, builds, tests) in the **foreground** and read their exit status before you go on.
- Don't merge pull requests, don't deploy to production, and don't push to the default branch. Open a PR from your own branch instead.
- Secrets: never print, echo, log or commit tokens, passwords, connection strings or `.env` contents, and never put a secret's value on a command line. Load env files in a subshell with output suppressed and let the program read the variable itself. This run's log and transcript are kept in Actions history.
- Work in this checkout (the current directory). Create a branch for your changes. Don't touch other checkouts on this machine.
- Read issues and PRs with `--json`, e.g. `gh issue view <n> --json title,body,labels,comments` or `gh pr view <n> --json title,body,comments`. The plain form can fail on Projects (classic) lookups.
- Before you exit you MUST print a final line that starts with `RESULT:`:
  - `RESULT: PASS <what you did, with the PR link if any>` when the task is complete;
  - `RESULT: PARKED <PR link>` when your part is done and the PR is waiting on CI or review;
  - `RESULT: PARTIAL <what is left>`, `RESULT: FAIL <why>`;
  - `RESULT: BLOCKED <reason>` when you can't go on. When a human has to act, add `needs-human=<go|secret|decision|prod-write|hand-merge>` on the same line. Waiting on infrastructure is not a human act: a full quota, a busy runner, a CI run that has not started or a failure another issue tracks gets `BLOCKED <reason>` (with `blocked-by=#N` when an issue tracks it, else `wait=infra`) or `PARTIAL <what is left>` with the same tag, never `needs-human=`. A `PARTIAL` line with no `blocked-by=#N` / `wait=` tag goes to "Needs human". A `BLOCKED` line with no `needs-human=` puts the item in "Blocked", not "Needs human".
  - When the work can't move before a known date (a hold, a budget reset, the end of a season), add `gated-until=YYYY-MM-DD` (the first day it can move) to the `BLOCKED` line instead: the item goes to "Time gated" and comes back on that date. Use `needs-human=` too only if a person must act before then.
  A missing `RESULT:` line puts the item in "Needs human".
