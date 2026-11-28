# Changelog

Each version's section becomes its GitHub release notes, and the app shows it when it offers the update. Add a section here before tagging a release.

## v0.2.0

copresence now runs on macOS and Linux too.

**macOS and Linux**
- copresence now runs on macOS (one app for Apple silicon and Intel, as a `.dmg`) and Linux (`.AppImage` and `.deb` for x86_64), alongside Windows. Each release has all three, and installed apps update themselves the same way.
- On macOS it lives in the menu bar, with an icon that follows light and dark menu bars and no Dock icon.
- On Linux it finds Discord's regular, Flatpak and Snap versions.
- The settings window says "Start at login" and describes where copresence lives on your system.

**Updates**
- When an update is available, General → About shows what's new in it before you install.

**Known limits**
- The macOS app isn't notarized by Apple yet. The first time, right-click it in Applications and choose Open, or on macOS 15 and later use System Settings → Privacy & Security → Open Anyway.
- On Linux the tray icon needs AppIndicator support. KDE Plasma and Ubuntu have it; other GNOME desktops need the AppIndicator extension. Clicking the icon opens its menu, not the settings window.
- Linux builds are x86_64 only. The `.deb` asks for your password to install an update.

## v0.1.0

The first release of copresence: your AI coding agent's live status on Discord.

**What it does**
- Shows what Claude Code, Codex, Cursor, Gemini CLI or OpenCode is doing as your Discord status: thinking, editing code, running tests, building, waiting for approval, or idle.
- Build the second line of your card from 14 items, including plan progress, lines written, tokens today, agent time and your day streak.
- Several agents at once: the card shows how many are working and rotates between them, and an agent waiting for approval always goes first.

**Private by default**
- Your card never names a project, file or command unless you allow it. Set each project to Public, Private or Hidden, or pause sharing from the tray.
- Stats are counted on your computer and never sent anywhere.

**Light and quiet**
- One small tray app, about 3–5 MB of memory. Nothing polls; it wakes only when an agent does something.
- Agents report over native HTTP hooks or a tiny `curl` call, so most events start no process at all.

**Updates**
- copresence checks for new versions at start and every 6 hours and installs one only when you click Install. Every update is signed and verified.

**Known limits**
- Windows only for now. macOS and Linux are coming.
- The installer isn't code-signed yet, so Windows may show a SmartScreen warning the first time. Choose More info → Run anyway.
- Needs the Discord desktop app; Discord in a browser can't show activity.
