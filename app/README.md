# copresence desktop app

A native tray app (Tauri 2 + Rust) that replaces the Node daemon. It has no Node.js requirement, runs as a single small process, and has a settings window.

- **Tray icon:** shows the current status, with *Pause sharing*, *Settings…* and *Quit*. On Windows, left-click opens settings and right-click the menu. On macOS it's a menu-bar icon (a template image, so it follows light and dark menu bars) that opens the menu, and the app has no Dock icon. On Linux it's an AppIndicator icon that opens the menu.
- **Settings window:** a live preview of your Discord card, per-project privacy (Public / Private / Hidden), display options, agent on/off switches, crew and start at login. The window is created when you open it and destroyed when you close it, so it costs nothing while closed.
- **Engine:** the same logic as the Node version, ported to Rust: hook server on `127.0.0.1:47873`, session tracking, status text, stats, privacy, token counting, Discord IPC and crew. It reads and writes the same `~/.copresence/config.json` and `stats.json`, so settings and streaks carry over.
- **Hooks without Node:** Claude Code uses native HTTP hooks, and Codex, Cursor and Gemini use a `curl`-only launcher. On startup the app rewrites any hooks installed by the Node CLI into this form, and replaces a running Node daemon on the same port.

## Build

Requires Rust (stable, MSVC toolchain on Windows), the platform's [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/), and Node only for the Tauri CLI at build time. On Debian/Ubuntu:

```sh
sudo apt install libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev patchelf build-essential curl wget file libssl-dev libxdo-dev
```

```sh
cd app
npm install
npx tauri dev                 # run with live reload of the UI
npx tauri build               # release build + installers for this OS
npx tauri build --target universal-apple-darwin   # macOS: one app for Intel + Apple silicon
cd src-tauri && cargo test    # unit tests for the Rust core
```

Installers end up in `src-tauri/target/release/bundle/` (`target/universal-apple-darwin/release/bundle/` for the universal macOS build):

| System | Installer | Update package | Config |
|---|---|---|---|
| Windows | `nsis/copresence_<v>_x64-setup.exe` | the same installer | `tauri.conf.json` |
| macOS | `dmg/copresence_<v>_universal.dmg` | `macos/copresence.app.tar.gz` | `tauri.macos.conf.json` |
| Linux | `appimage/*.AppImage`, `deb/*.deb` | the AppImage or the `.deb` | `tauri.linux.conf.json` |

Each system can only build its own installers; CI builds all three (see below).

### macOS and Linux notes

- **macOS:** the app is ad-hoc signed (`signingIdentity: "-"`) but not signed with a Developer ID or notarized, so Gatekeeper asks once (right-click → Open, or System Settings → Privacy & Security → Open Anyway). Start at login uses a LaunchAgent in `~/Library/LaunchAgents`.
- **Linux:** the tray uses libayatana-appindicator. KDE Plasma and Ubuntu show it; stock GNOME needs the AppIndicator extension, and AppIndicator icons have no separate left-click action, so clicking opens the menu. Start at login writes `~/.config/autostart/copresence.desktop` (pointing at the AppImage itself when run from one). The `.deb` depends on `curl`, which the Codex, Cursor and Gemini hooks use.
- **Discord:** on macOS and Linux the app connects to Discord's Unix socket in `$XDG_RUNTIME_DIR` (or `/run/user/<uid>`), `$TMPDIR` or `/tmp`, including the Flatpak (Discord, Canary, Vesktop) and Snap locations. Set `COPRESENCE_DISCORD_IPC_PATH` to point it somewhere else.
- **Hooks:** the launcher is a POSIX shell script, `~/.copresence/bin/copresence-hook`, that calls `curl`. Codex's config follows `CODEX_HOME` and OpenCode's follows `XDG_CONFIG_HOME`, the same as the agents themselves.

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

`.github/workflows/release.yml` sets the app version from the tag, creates a draft GitHub Release with the notes from `CHANGELOG.md`, then builds and signs the Windows, macOS (universal) and Linux installers in parallel and uploads them to the draft. Once all three have built, it writes `latest.json` from every platform's `.sig` (`.github/scripts/latest-json.mjs`) and publishes the release. Installed apps show "Update to 0.2.0" in the tray and in Settings.

**Build only:** Actions → Release → Run workflow, on any branch, runs the same builds and tests without creating a release and keeps the installers as workflow artifacts.

**Local signed build** (to check the key works), with the 1Password CLI:

```powershell
$ref = "op://<vault-id>/<item-id>"   # from: op item get "copresence update signing key" --vault "Dev & Projects" --format json
$env:TAURI_SIGNING_PRIVATE_KEY = op read "$ref/private_key"
$env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = op read "$ref/password"
npx tauri build --config src-tauri/tauri.release.conf.json
```

Never commit the private key; `.gitignore` excludes `*.key`.
