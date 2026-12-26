# Contributing

## What goes where

Paths are from `plugins/discord-sentinel`.

| Path | What it holds |
|---|---|
| `src/` | The daemon's sources. Each file starts with a comment that says what it is responsible for. |
| `src/claude/` | What knows Claude Code's command line, files or screen. |
| `sentinel/sentinel.ts` | The daemon that ships. It is built from `src/`: do not edit it. |
| `sentinel/winhost.ts` | The Windows session host and service that ship. Built from `src/winhost.ts`: do not edit it. |
| `sentinel/runtime-files.txt` | The files an install is made of. |
| `scripts/` | Install, uninstall, doctor, bot commands, and the hooks a session runs (`bot-hook.sh`, `discord-approve.sh`). |
| `commands/` | The plugin's slash commands. |
| `tools/` | For contributors only: the test runner and `deploy:test`. |
| `sentinel/*.test.ts`, `scripts/*.test.ts`, `manifest.test.ts` | Tests, one file per area. Shared helpers are in the `*-helpers.ts` files. |

## Setup

You need the bun version in [`.bun-version`](.bun-version), plus `screen` and `jq`. Lint scripts with `shellcheck`.

```bash
curl -fsSL https://bun.sh/install | bash -s "bun-v$(cat .bun-version)"
cd plugins/discord-sentinel
bun install --frozen-lockfile
```

## Build

```bash
bun run build
```

Commit `sentinel/sentinel.ts` and `sentinel/winhost.ts` together with the change in `src/` that produced them. They are committed because installing the plugin runs no build, and installed daemons update from those files. The same bun version gives the same bytes; CI fails if the committed `sentinel.ts` differs.

## Tests

```bash
bun run test              # build, then every test file, a few at once
bun run test doctor       # only the files with "doctor" in their name
bun run test --jobs 2
```

Without `screen` or `jq` some tests are skipped, and a file that runs no test fails.

To run one test: `bun run build && SENTINEL_DIR=$(mktemp -d) bun test ./sentinel/tick.test.ts -t 'some name'`. The daemon tests run the built file, so build first. Always give `SENTINEL_DIR` a scratch folder when you run anything by hand: without it the daemon code uses your live install.

Each test file must pass alone and in any order. Start invented bot names with `test-`. A screen session name must be different in every process (add `process.pid`).

On Windows only `bun test ./sentinel/winscreen.test.ts` is known to pass, with Bun 1.5 or later; run the full suite on macOS or Linux (WSL2 will do).

macOS checks every new executable the first time it runs. Run a copied script as `/bin/bash <script>`, and write stand-in tools with `standIn` from `scripts/test-helpers.ts`.

## Try your change on a test bot

Use a second install and a second Discord bot. The rules are in [A second install](docs/updating.md#a-second-install). Register a bot in only one install.

```bash
cd plugins/discord-sentinel
export SENTINEL_DIR="$HOME/.claude/discord-sentinel-test"
SENTINEL_SKIP_SERVICE=1 bash scripts/install-daemon.sh "$PWD"
# set _config.owner_id in $SENTINEL_DIR/bots.json, then:
"$SENTINEL_DIR/add-bot" test-mybot --token-file <file with the token>
SENTINEL_DISABLE_AUTOSYNC=1 bun "$SENTINEL_DIR/sentinel.ts"
```

After a change, copy it there and restart that daemon:

```bash
bun run deploy:test ~/.claude/discord-sentinel-test
```

## Branches and versions

- `main` holds releases only.
- Pull requests go to `dev`.
- A beta is a version like `2.5.0-beta.1`, built from `dev` and tried on a test bot before it goes to `main`.

## A pull request needs

One approving review, and:

- A test written first, that fails without your change.
- A line in [CHANGELOG.md](CHANGELOG.md), under the version in progress. Its heading must match the version in `package.json` and `.claude-plugin/plugin.json`.
- Its documentation in `docs/`, if users will notice it. The README stays short: what the plugin is, the quickstart, and links.
- A built `sentinel/sentinel.ts`.
- No tokens, real ids, names or home paths, in code, tests, logs or screenshots. The repository is public.

## Rules a change must respect

- A session keeps the hooks it started with. After an update, the new daemon must still work with sessions that run the old hooks.
- The hooks and scripts run on macOS bash 3.2 as well as Linux.
- Nothing may log a token.
- An update must work from the previous release.
