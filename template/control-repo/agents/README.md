# Your agents

Each `<name>.json` here adds a command-line AI agent to this queue. `claude` and `grok` are built in and
need no file.

1. Add `agents/<name>.json`. A minimal one:

   ```json
   {
     "command": ["mycli", "run", "--auto-approve"],
     "prompt": "stdin",
     "output": "text"
   }
   ```

2. Install and log in to the CLI on a runner host, with a runner labelled `<name>-agent`.
3. Check it: `gh workflow run agent-test.yml -f agent=<name>`
4. Use it: `gh workflow run agent.yml -f repo=owner/name -f issue=123 -f agent=<name>`.
   Add `<name>` to `AIQ_AUTO_AGENTS` to let `agent: auto` choose it (see the repo README).

Don't name a file `auto`: that name means the queue chooses. Never put keys or tokens in these files; they go in `~/.config/ai-queue/runner.env` on the runner host.

All settings, and a Codex example:
[AI-Queue docs/agents.md](https://github.com/NickLitt1/AI-Queue/blob/main/docs/agents.md).
