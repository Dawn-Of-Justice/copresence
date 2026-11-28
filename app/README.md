# copresence desktop app

A native tray app (Tauri 2 + Rust) that replaces the Node daemon. It has no Node.js requirement, runs as a single small process, and has a settings window.

- **Tray icon:** shows the current status, with *Pause sharing*, *Settings…* and *Quit*. Left-click opens settings.
- **Settings window:** a live preview of your Discord card, per-project privacy (Public / Private / Hidden), display options, agent on/off switches, crew and start at login. The window is created when you open it and destroyed when you close it, so it costs nothing while closed.
- **Engine:** the same logic as the Node version, ported to Rust: hook server on `127.0.0.1:47873`, session tracking, status text, stats, privacy, token counting, Discord IPC and crew. It reads and writes the same `~/.copresence/config.json` and `stats.json`, so settings and streaks carry over.
- **Hooks without Node:** Claude Code uses native HTTP hooks, and Codex, Cursor and Gemini use a `curl`-only launcher. On startup the app rewrites any hooks installed by the Node CLI into this form, and replaces a running Node daemon on the same port.

## Build

Requires Rust (stable, MSVC toolchain on Windows), the platform's Tauri prerequisites, and Node only for the Tauri CLI at build time.

```sh
cd app
npm install
npx tauri dev                 # run with live reload of the UI
npx tauri build               # release build + installer (NSIS on Windows)
cd src-tauri && cargo test    # unit tests for the Rust core
```

The Windows installer ends up in `src-tauri/target/release/bundle/nsis/`. macOS (.dmg) and Linux (.AppImage/.deb) builds have to be made on those systems, for example in GitHub Actions with `tauri-apps/tauri-action`.

## Releasing and updates

Installed copies update themselves from GitHub Releases, but only when the person clicks **Install**. The app checks `latest.json` on the latest release at startup and every 6 hours. Every update must be signed with the project's private key; the public key is built into the app (`src-tauri/updater.pub`, also in `tauri.conf.json`), and updates with any other signature are rejected.

**One-time setup** (repository → Settings → Secrets and variables → Actions):

| Secret | Value, from 1Password "copresence update signing key" (vault "Dev & Projects") |
|---|---|
| `TAURI_SIGNING_PRIVATE_KEY` | the **private key** field |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | the **password** field |

**Each release:**

```sh
git tag v0.2.0
git push origin v0.2.0
```

`.github/workflows/release.yml` sets the app version from the tag, builds the Windows installer, signs it, and publishes a GitHub Release with the installer, its `.sig` and `latest.json`. Installed apps show "Update to 0.2.0" in the tray and in Settings.

**Local signed build** (to check the key works), with the 1Password CLI:

```powershell
$ref = "op://<vault-id>/<item-id>"   # from: op item get "copresence update signing key" --vault "Dev & Projects" --format json
$env:TAURI_SIGNING_PRIVATE_KEY = op read "$ref/private_key"
$env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = op read "$ref/password"
npx tauri build --config src-tauri/tauri.release.conf.json
```

Never commit the private key; `.gitignore` excludes `*.key`.
