# copresence: Node command-line version

> Most people should use the [desktop app](../README.md). This version needs Node.js 20+ and is configured from the command line.

Discord Rich Presence for AI coding agents. One small background process covers **Claude Code, Codex, Cursor, Gemini CLI and OpenCode**, and shows what your agent is doing right now, not just that an editor is open.

```
Playing Coding with AI
Claude Code · Running tests
+1 agent active · Autonomous · 12-day streak
23:41 elapsed
```

## What it shows

- **Live agent status:** Thinking, Editing code, Running tests, Building, Installing packages, Using git, Reading code, Researching, Delegating to subagents, Waiting for approval, Idle · waiting for input.
- **Autonomous:** shown when the agent has been working on one prompt for 5+ minutes without you.
- **Several agents at once:** the card says "+2 agents active" and rotates between them. An agent waiting for approval is always shown first.
- **Stats:** a day streak, PRs and commits made today (detected from `git commit` / `gh pr create`), files touched, and tokens used (Claude Code and Codex).
- **Crew (opt-in):** friends see each other's live agents and a daily leaderboard in the terminal or on a web page.
- **Private by default:** no project names, file names or commands are shown unless you allow them for a project.

## Resource use

copresence is designed to cost close to nothing:

| | How | Cost |
|---|---|---|
| Claude Code tool events | Native `http` hooks POST straight to the daemon | **No process spawned**, ~3 ms |
| Codex / Cursor / Gemini tool events | A shim that runs `curl` | ~30 ms, no Node |
| Session start / prompt submit | Small Node hook client (wakes the daemon if it's asleep) | ~110 ms, once per prompt |
| OpenCode | In-process plugin, fire-and-forget `fetch` | ~0 |
| Daemon | Event-driven: no polling. It wakes only when the status would change, and Discord renders the elapsed time itself | ~0% CPU, ~60 MB RAM while you code (≈50 MB of that is Node itself) |
| When you stop | The daemon exits after 10 idle minutes and releases the Discord pipe | **0** |

Discord updates are batched and sent at most once every 4 seconds, and only when the text actually changes. There are no dependencies.

## Setup

Requires Node 20+ and the **Discord desktop app**. Discord in a browser has no Rich Presence.

```sh
npm i -g copresence          # or clone this repo and `npm link`
```

1. `copresence install` adds hooks for every agent it finds. Use `--dry-run` to preview, or `--only claude-code,codex` to pick agents.
2. Restart your agents. The daemon starts by itself on your next prompt.

That's it. Your profile shows "Playing **Coding with AI**" with the agent's icon. You don't need a Discord developer account.

Check everything with `copresence doctor`. See what's live with `copresence status`.

**Optional: your own Discord app.** For a custom "Playing ___" name or your own images, create an app at https://discord.com/developers/applications. Under *Rich Presence → Art Assets*, upload images keyed `claude-code`, `codex`, `cursor`, `gemini`, `opencode`, `copresence`, then run `copresence setup --client-id <APPLICATION_ID>`. To switch back to the shared app, run `copresence setup --reset`.

> Use a global install (`npm i -g` or `npm link`), not `npx`. The hooks point at the installed files, and npx's cache can move.

## Privacy

| Command | Effect |
|---|---|
| `copresence privacy public my-oss-project` | Show this project's name and file names |
| `copresence privacy hide client-work` | Mask this project (shows only "Coding") |
| `copresence privacy mode invisible` | Hidden projects aren't shown at all |
| `copresence privacy projects on` / `files on` | Show names for every project |
| `copresence privacy commands on` | Show the program name (`Running cargo`), never the full command |

Entries match a folder name (`client-work`) or an absolute path prefix (`C:\work\clients`). Crew sharing uses the same sanitized text Discord shows, never more.

## Crew

Run the relay anywhere (a VPS, Fly, Render, a Raspberry Pi):

```sh
PORT=8787 SAVE_FILE=./crews.json node server/crew-server.js
```

```sh
copresence crew create --server https://relay.example.com --name sam
# share the printed join line with friends:
copresence crew join https://relay.example.com#k3f9x8q2abcd --name alex
copresence crew            # live table + today's leaderboard
```

Each crew also gets a web leaderboard at `https://relay.example.com/c/<code>`. The crew code is the shared secret. Each member's slot is protected by a private token that never leaves their machine (the server stores only its hash).

## How each agent is hooked

| Agent | Mechanism | Config touched |
|---|---|---|
| Claude Code | `command` hook for SessionStart / UserPromptSubmit, `http` hooks for everything else | `~/.claude/settings.json` |
| Codex | `[features] hooks = true` + inline `[[hooks.*]]` (`async = true` for tool events) | `~/.codex/config.toml` (your `notify` is left alone) |
| Cursor | Observe-only hooks plus `beforeSubmitPrompt`. Never permission hooks, so copresence can't block a command | `~/.cursor/hooks.json` |
| Gemini CLI | `hooks` in settings (BeforeTool/AfterTool/BeforeAgent/…) | `~/.gemini/settings.json` |
| OpenCode | Global plugin | `~/.config/opencode/plugins/copresence.js` |

Every edit is backed up to `~/.copresence/backups/` first. Only entries containing `copresence` are ever added or removed, and `copresence uninstall` puts files back the way they were.

**Confidence notes:** The Claude Code, Cursor and Gemini CLI integrations follow the current official hook docs. Codex's lifecycle hooks are documented, but their payload fields aren't, so copresence assumes the Claude-compatible fields (`session_id`, `tool_name`, `tool_input`, …). The OpenCode event names follow OpenCode's plugin API but couldn't be checked against current docs. Gemini CLI has been superseded by Antigravity CLI. If an agent's status looks wrong, run `copresence status` and open an issue with what you see.

## Commands

```
copresence setup [--client-id|--reset] copresence status [--json]
copresence install [--only] [--dry-run]  copresence stats
copresence uninstall [--only]         copresence doctor
copresence start | stop | restart     copresence privacy …
copresence crew …                     copresence config
```

Files live in `~/.copresence/`: `config.json`, `stats.json`, `daemon.log`, `bin/` (the hook shim) and `backups/`.

## Architecture

```
agents ──hooks──▶ http://127.0.0.1:47873/v1/hook/<agent> ──▶ daemon
                    (http / curl / node / plugin)            │ normalize → session state machine
                                                             │ → presence builder (pure, returns "next change at")
                                                             ├──▶ Discord IPC pipe (own client, no deps)
                                                             └──▶ crew relay (opt-in, sanitized)
```

The daemon accepts only local, non-browser requests: any request with an `Origin` header or a foreign `Host` is rejected. That blocks web pages from spoofing your status.

## Development

```sh
npm test    # unit + end-to-end (real daemon, fake Discord pipe, temp configs)
copresence daemon --foreground
```

The shared Discord app's images are in `assets/`. The agent logos come from [Simple Icons](https://simpleicons.org) (CC0), drawn in white on a solid background at 1024 px.

## Trademarks

Claude, Codex, Cursor, Gemini and OpenCode are trademarks of their respective owners (Anthropic, OpenAI, Anysphere, Google and the OpenCode project). Their logos appear only to show which tool you're using. copresence is an independent project, not affiliated with or endorsed by any of them, or by Discord.
