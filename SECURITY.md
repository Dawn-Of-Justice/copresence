# Security

## Reporting a problem

Please don't open a public issue for security problems. Use GitHub's private reporting instead: **Security → Report a vulnerability** on this repository. Include what you found, how to reproduce it, and what someone could do with it. You'll get a reply within a few days.

## How copresence protects you

- **Local only by default.** The hook server listens on `127.0.0.1` and rejects requests from web pages (any request with an `Origin` header or an unexpected `Host`), so a website can't fake your status.
- **Nothing private on your card** unless you allow it per project. Full shell commands are never shown.
- **Agent configs are edited carefully.** Every file is backed up to `~/.copresence/backups/` before it's changed, and copresence only adds or removes its own entries. It never registers hooks that can block an agent or approve actions.
- **Signed updates.** Updates are downloaded from GitHub Releases and installed only when you click Install. Each one must carry a signature from the project's private key; the public key is built into the app, and anything else is rejected.
- **Crew is opt-in** and shares only the text already on your Discord card. Your crew slot is protected by a private token stored only on your computer; the relay keeps only its hash.

## Supported versions

Only the latest release gets security fixes. The app offers updates automatically.
