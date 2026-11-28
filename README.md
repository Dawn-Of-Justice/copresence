<p align="center">
  <img src="assets/copresence.svg" width="88" alt="copresence logo">
</p>

<h1 align="center">copresence</h1>

<p align="center">
  Show what your AI coding agent is doing as your Discord status.<br>
  Claude Code, Codex, Cursor, Gemini CLI and OpenCode, in one small tray app for Windows, macOS and Linux.
</p>

<p align="center">
  <a href="https://github.com/Dawn-Of-Justice/copresence/releases/latest"><b>Download</b></a>
  ·
  <a href="#build-from-source">Build from source</a>
  ·
  <a href="CONTRIBUTING.md">Contribute</a>
</p>

<p align="center">
  <img src="docs/screenshots/status.png" width="760" alt="The copresence window showing the live Discord card: Claude Code, Editing code, +1 agent active, Plan 3/7, 6 files">
</p>

## What your friends see

```
Playing Coding with AI
Claude Code · Running tests
+1 agent active · Plan 3/7 · 3-day streak
23:41 elapsed
```

The first line is the agent and what it's doing right now: thinking, editing code, running tests, building, waiting for your approval, or idle. It updates by itself. The second line is yours to build from these items:

| Item | Looks like | | Item | Looks like |
|---|---|---|---|---|
| Project name | In my-app | | Day streak | 12-day streak |
| Other agents working | +1 agent active | | Tokens this session | 48.2k tokens |
| Autonomous | Autonomous | | Tokens today | 1.2M tokens today |
| Plan progress | Plan 3/7 | | Agent time today | 5h 4m today |
| Files touched | 6 files | | Prompts today | 42 prompts today |
| Lines written | +120 −30 lines | | Tool calls | 87 tool calls |
| PRs or commits today | 1 PR today | | Model | Opus 5.5 |

<p align="center">
  <img src="docs/screenshots/card.png" width="640" alt="The Card tab: a preview of the Discord card and the ordered list of second-line items">
</p>

## Private by default

Your card never names a project, file or command unless you allow it. Set each project to **Public**, **Private** or **Hidden** (shows only "Coding"), or pause sharing from the tray at any time. Stats are counted on your computer and never sent anywhere.

<p align="center">
  <img src="docs/screenshots/privacy.png" width="640" alt="The Privacy tab with per-project Public, Private and Hidden settings">
</p>

## Light on your computer

- One native process: about **3–5 MB** of memory in the tray, a 2 MB installer, no Node.js or runtime to install.
- Nothing polls. The app sleeps until an agent does something, and Discord counts the elapsed time on its own.
- The settings window is created when you open it and closed completely when you close it.
- Claude Code reports over native HTTP hooks; Codex, Cursor and Gemini use a tiny `curl` call. No process is started for most events.

## Install

1. Download copresence for your system from [the latest release](https://github.com/Dawn-Of-Justice/copresence/releases/latest):
   - **Windows:** the `-setup.exe` installer. It installs for your user account, no admin needed.
   - **macOS** (Apple silicon and Intel): the `.dmg`. Open it and drag copresence to Applications. The app isn't notarized by Apple yet, so the first time, right-click copresence in Applications, choose **Open**, then **Open** again. If macOS offers no Open button (macOS 15 and later), go to System Settings → Privacy & Security and click **Open Anyway**. copresence lives in the menu bar and has no Dock icon.
   - **Linux** (x86_64): the `.AppImage` (make it executable with `chmod +x`, then run it) or, on Debian and Ubuntu, the `.deb` (`sudo apt install ./copresence_*_amd64.deb`). The tray icon needs AppIndicator support, which KDE Plasma and Ubuntu have built in; on other GNOME desktops, install the "AppIndicator and KStatusNotifierItem Support" extension. Without a tray, start copresence again to open its window.
2. Open copresence, go to **Agents**, and turn on the agents you use. copresence adds its hooks to each agent's settings and backs the file up first.
3. Restart your agents and keep the **Discord desktop app** open (Discord in a browser can't show activity). On Linux, the Flatpak and Snap versions of Discord work too.

Then send a prompt. Your card appears within a few seconds.

> If your card doesn't show up, check Discord → User Settings → **Activity Privacy** → "Share your detected activities with others", and make sure your status isn't Invisible.

**Updates:** copresence checks for new versions at start and every 6 hours, and installs one only when you click **Install**. Every update is signed, and the app rejects any update without the project's signature. On Linux, the AppImage updates itself; the `.deb` asks for your password to install an update.

## Supported agents

| Agent | How it reports |
|---|---|
| Claude Code | HTTP hooks in `~/.claude/settings.json` |
| Codex | Lifecycle hooks in `~/.codex/config.toml` (your `notify` setting is left alone) |
| Cursor | Observe-only hooks in `~/.cursor/hooks.json`, so copresence can never block a command |
| Gemini CLI | Hooks in `~/.gemini/settings.json` |
| OpenCode | A small plugin in `~/.config/opencode/plugins/` |

Turning an agent off in copresence removes only copresence's own entries.

## Crew

Optionally share your live status with friends and see a daily leaderboard. Crew members see exactly the text on your Discord card and nothing more. It needs a small relay server, which you can host yourself: `node server/crew-server.js`. See [docs/node-cli.md](docs/node-cli.md#crew).

## Build from source

You need Rust (stable), Node.js 20+ (only for the Tauri CLI) and your system's [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/): the Visual Studio C++ Build Tools on Windows, the Xcode command line tools on macOS, and WebKitGTK plus `libayatana-appindicator3-dev` on Linux.

```sh
git clone https://github.com/Dawn-Of-Justice/copresence
cd copresence/app
npm install
npx tauri dev       # run it
npx tauri build     # make the installer
```

Run the tests with `cargo test` in `app/src-tauri` and `npm test` in the repository root. [CONTRIBUTING.md](CONTRIBUTING.md) explains the project layout and how releases work.

A command-line version that runs on Node.js is also included; see [docs/node-cli.md](docs/node-cli.md).

## License

[MIT](LICENSE)

Claude, Codex, Cursor, Gemini and OpenCode are trademarks of their respective owners (Anthropic, OpenAI, Anysphere, Google and the OpenCode project), and Discord is a trademark of Discord Inc. Their logos are shown only to tell you which tool is running. copresence is an independent project, not affiliated with or endorsed by any of them. Agent logos come from [Simple Icons](https://simpleicons.org) (CC0).
