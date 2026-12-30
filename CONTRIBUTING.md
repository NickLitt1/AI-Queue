# Changing AI-Queue

AI-Queue is for anyone. A change is done when someone else can use it from the docs alone.

- **Docs in the same PR.** When you change what a person sees, sets or runs, update every place that describes it:

  | You changed | Update |
  |---|---|
  | A setting (repo variable or secret) | the tables in `template/control-repo/README.md` |
  | Setup, or what comes after it | `docs/setup-with-ai.md`; for hardened runners also `docs/runner-setup.md` |
  | How something works | `docs/architecture.md` |
  | Agent files | `docs/agents.md` |
  | A file in `bin/`, `lib/` or `runner/` | the Layout table in `README.md` |

- **Settings, not edits.** What differs between users is a repo variable with a safe default, passed on by the
  template's workflows. Nobody should have to edit a template file. Features that spend AI limits or merge are
  off by default.
- **Works for everyone.** No names of your own repos, hosts, Apps or accounts in code, docs or examples.
- **Existing setups keep working.** Workflows run from `main`, so a merge reaches everyone at once: a control repo
  made from an older template must still work. If people have to do something, say so in the PR.
- **Tests:** `npm test`, plus `shellcheck` and `actionlint` for scripts and workflows. `test/docs.test.mjs` fails when a
  setting or file is missing from the docs. It can't tell whether the docs are right: read them.
