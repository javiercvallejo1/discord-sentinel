# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [2.0.0] - Unreleased

Upgrading from 1.x? Read [Upgrading from 1.x](README.md#upgrading-from-1x).

### Added

- The DM that wakes a bot is handed to the new session and answered; nothing needs retyping.
- Each bot resumes its own conversation instead of the newest one in the project folder.
- Per-bot `permission_mode`. Modes other than `bypass` send permission prompts to the owner's DM.
- Per-bot `idle_timeout_minutes`.
- DMs to the owner for a session stuck on the trust prompt, failed turns (usage limit, authentication, billing, unknown model), a session that never reports ready, and a failed dependency install during an update.
- `/doctor`, including `doctor --status`, which the commands use to read bot state.
- `status.json`, the daemon's published state.
- MIT `LICENSE`, and `shellcheck` in CI.

### Changed

- The daemon updates itself from the installed plugin by version, and deploys the files listed in `sentinel/runtime-files.txt`.
- On start, the daemon restores missing or changed companion files, which completes an upgrade done by an older daemon.
- `/update` refreshes the plugin first, waits for the daemon to sync, and reinstalls only if it does not.
- `/sleep` is now a request file the daemon acts on, instead of the session killing its own process.
- A session is treated as dead when its `screen` disappears, even if its process ID is in use.
- Notifications are in English.
- `/bots` and `/sentinel status` report sessions, settings and the daemon's state.

### Removed

- Global plugin hooks: nothing from this plugin runs in your other Claude Code sessions.
- `sentinel-lock.sh` and the SessionStart hook script. Starting a bot session by hand, outside the daemon, is no longer supported.

### Fixed

- Command frontmatter used `allowed_tools`, which Claude Code ignores.
- `/sentinel logs` shows the newest daily log, even on a day without one, and reads the log files on Linux.

### Security

- The approval hook blocks the tool call when Discord cannot be reached, and also covers file edits.
- Commands pre-approve only narrow, read-only tools, and no longer read `bots.json`.
- Tokens are redacted from daemon logs, log files are private, and daily daemon logs older than 30 days are deleted.
- Bot names are validated.

## [1.2.4] - 2026-12-01

### Added

- Per-bot `effort`.
- The install, uninstall, add-bot and remove-bot scripts honour `SENTINEL_DIR`.

## [1.2.3] - 2026-11-26

- Only the configured owner's DMs start a session; exact `screen` name matching; the spawn script writes the lock.
- Registry, restart and permission fixes; `/configure` added; tests run in CI.

## [1.2.2] - 2026-11-09

- Per-bot `model`; first-run install fixes; a bot with no saved conversation starts fresh instead of failing.
- First tests; the daemon logs how each session was launched.

## [1.2.1] - 2026-05-22

- Idle presence is restored after gateway reconnects.

## [1.2.0] - 2026-05-13

- Auto-sync picks the plugin version by SemVer and refuses to downgrade.

## [1.1.0] - 2026-05-12

- Auto-recovery from the usage-limit prompt; auto-sync from the plugin cache.
- Bounded gateway reclaim retries and more diagnostic logging.

## [1.0.0] - 2026-04-13

- Initial release. Linux (systemd) support, `/sleep`, personalities and the opt-in session timeout followed under the same version.
