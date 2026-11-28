# Contributing to copresence

Thanks for helping out. Bug reports, agent integrations, translations of the status text and UI polish are all welcome.

## Before you start

- For a bug, open an issue with the **Bug report** template. Include your OS, the agent and its version, and what your card showed versus what you expected.
- For anything bigger than a small fix, open an issue first so we can agree on the approach before you spend time on it.
- Keep the two promises copresence makes: **nothing private leaves the computer unless the person allows it**, and **it stays light** (no polling, no heavy dependencies, nothing running when it isn't needed). Changes that weaken either won't be merged.

## Project layout

```
app/                      the desktop app (what most people install)
  src-tauri/src/
    engine.rs             hook server on 127.0.0.1:47873, event loop, crew sync
    normalize.rs          each agent's hook payload → one common event format
    sessions.rs           per-session state machine (thinking, editing, waiting…)
    presence.rs           builds the Discord card text, including the status-line items
    privacy.rs            Public / Private / Hidden rules, project folders
    discord.rs            Discord IPC client (named pipe / Unix socket)
    hooks.rs              installs and removes copresence's hooks in each agent's config
    stats.rs, tokens.rs   daily stats, streaks, token counting from transcripts
    updates.rs            signed updates from GitHub Releases
    lib.rs                tray icon, settings window, commands the UI calls
  ui/index.html           the settings window (plain HTML/CSS/JS, no framework)
  ui/dev/mock.js          sample data so the UI can be previewed in a normal browser
src/, bin/                the Node.js command-line version (same behavior, older)
server/crew-server.js     the optional crew relay
test/                     tests for the Node version
docs/                     screenshots and the Node CLI guide
```

## Setting up

You need Rust (stable), Node.js 20+ and your system's [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/): on Windows the Visual Studio C++ Build Tools (the "Desktop development with C++" workload), on macOS the Xcode command line tools, on Linux WebKitGTK 4.1 and `libayatana-appindicator3-dev`.

```sh
cd app
npm install
npx tauri dev
```

To work on the settings window without building the app, serve `app/ui` with any static server (for example `python -m http.server` inside `app/ui`) and open `index.html`. It loads `dev/mock.js` with sample data when it isn't running inside the app. Add `#card`, `#privacy` and so on to the address to open a tab directly.

## Tests

```sh
cd app/src-tauri && cargo test     # Rust core
npm test                           # Node version (from the repository root)
```

Please add a test with any change to how payloads are read (`normalize.rs`), how sessions change state (`sessions.rs`), what the card says (`presence.rs`), or how agent config files are edited (`hooks.rs`). Config editing must stay reversible: installing and then uninstalling must leave the person's file exactly as it was.

## Adding an agent

1. Find out how the agent exposes hooks or plugins, and which events and payload fields it sends.
2. In `normalize.rs`, map its payloads to `Kind` events (prompt, tool start/end, waiting, turn end, session start/end). Unknown events should map to nothing, not to an error.
3. In `hooks.rs`, add its config location and an install plan. Prefer observe-only events; never register a hook that can block the agent or change its permissions.
4. Add its name to `AGENTS` in `normalize.rs`, and an icon key in `config.rs` if there's a logo for it.
5. Add tests for the payload mapping and for install/uninstall round-trips.

## Style

- Rust: `cargo fmt` and no new warnings from `cargo clippy`.
- UI text: plain, sentence case, no emoji in anything shown on Discord. Say what a control does ("Install update"), not how it works.
- Keep dependencies to a minimum and explain any new one in the pull request.

## Pull requests

- One topic per pull request, with a short description of what changed and why.
- Include screenshots for UI changes (light and dark).
- Make sure `cargo test` and `npm test` pass.

## Releases (maintainers)

Releases come from version tags. Pushing `v0.2.0` runs `.github/workflows/release.yml`, which sets the version, builds and signs the Windows, macOS and Linux installers, and publishes a GitHub Release with `latest.json`. To check that all three still build without releasing anything, run the workflow by hand from the Actions tab (Release → Run workflow) on your branch. Installed apps then offer the update. The signing key lives in the maintainer's password manager and in the repository secrets `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`; it is never committed. See [app/README.md](app/README.md#releasing-and-updates).

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
