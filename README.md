# Pi Claude

> Delegate tasks, plans, and read-only code reviews from [Pi](https://pi.dev) to Anthropic's [Claude Code CLI](https://docs.anthropic.com/en/docs/claude-code/overview) (`claude`) over its stream-json control protocol — live streaming, interactive approvals and questions, plan review, mid-turn steering, and shared conversation context.

[![CI](https://github.com/pi-contrib/pi-claude/actions/workflows/ci.yml/badge.svg)](https://github.com/pi-contrib/pi-claude/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/pi-contrib/pi-claude)](https://github.com/pi-contrib/pi-claude/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

## How it works

Pi Claude connects Pi to your signed-in `claude` CLI over its built-in bidirectional NDJSON stdio protocol (`claude -p --input-format stream-json --output-format stream-json --permission-prompt-tool stdio`):

- **`/claude <task>`** — Runs Claude directly from Pi inside a cancellable (`Esc`) and steerable (`Enter` → mid-turn user message) live panel showing phase, model & reasoning effort, `@agent`, permission mode, elapsed time, the live `TodoWrite` / `TaskCreate` checklist, thinking headlines, subagent progress, recent tool steps, and a live response tail. Completed results are saved silently as a Pi `CustomMessage` (`triggerTurn: false`) with diff stats (`+added -removed`), a token badge, and `Ctrl+O` expansion for full steps, the estimated API-equivalent cost, and unified diffs.
- **`/claude` menu & `Commands...`** — Running `/claude` with no arguments opens a compact action menu (`Delegate task...`, `Commands...`, `Settings...`, and `Reset session`) whose title shows the current configuration. **`Commands...`** opens a searchable picker covering isolated read-only `/review`, one-shot native `/plan`, and Claude Code's dynamically discovered slash commands, skills, and MCP prompts (`initialize.commands`), all of which also autocomplete and dispatch inline (`/claude /review`, `/claude /plan ...`, `/claude /<cmd> ...`). **Settings** opens a `@pi-contrib/pi-tui` form where you can choose the live **Model**, **Reasoning effort** (`low` … `max`), **Permission mode** (`Ask`, `Accept edits`, `Plan`, `Read-only`), **Agent** persona, and **Share Pi conversation** (`On` / `Off`) together (`Tab`/`Shift+Tab` to move, `Ctrl+Enter`/`Ctrl+S` to save, `Esc` to discard) and return to the action menu to delegate in one go.
- **`claude` tool** — Lets Pi's active model delegate tasks, plans, or reviews to Claude sequentially when you explicitly ask it to (e.g., *"Ask Claude to plan the caching layer"*), with optional single-turn `model`, `effort`, `agent`, `mode` / `readOnly`, `review`, `context`, and `newSession` parameters.
- **Warm ephemeral session** — Reuses a lazy, Pi-session-scoped `claude` process started with `--no-session-persistence` (keeping `claude --resume` uncluttered) across follow-up turns, and resets automatically on `/new`, `/fork`, `/resume`, `/reload`, `/tree` branch switches, or exit. Your Claude login, `CLAUDE.md`, skills, and MCP servers apply as usual.

> **Scope note:** Pi Claude is an explicit co-agent delegation extension, not a native `/model` provider. Claude keeps its own agent loop, tools, and permission system.

## Requirements

- Pi 1.6.1 or newer; Node.js 22+
- The official [Claude Code CLI (`claude`)](https://docs.anthropic.com/en/docs/claude-code/overview) on `PATH`, signed in outside Pi:

```sh
claude --version
claude auth login
```

The extension never installs `claude`, asks for an API key, reads CLI credential files, passes `--dangerously-skip-permissions`, or exposes `bypassPermissions`. "Allow for session" rules are always sent with `destination: "session"`, and effort and read-only deny rules are applied as in-memory flag settings, so Pi never writes to `~/.claude/settings.json` or `.claude/settings.local.json`. (Claude itself still records plan files under `~/.claude/plans` in plan mode, and Pi mirrors them into `.agents/plans/` — auto-excluded in `.git/info/exclude` — so other agents can read them.)

## Installation

Install the latest code from GitHub without a registry login:

```sh
pi install git:github.com/pi-contrib/pi-claude
```

Or, after configuring npm authentication for `npm.pkg.github.com` and the `@pi-contrib` scope, install the latest release from GitHub Packages:

```sh
pi install npm:@pi-contrib/pi-claude
```

For a reproducible install, append a release tag (for GitHub) or a version (for npm). Restart Pi or run `/reload`.

## Usage

```text
/claude Review the current project and report the three most important issues.
/claude
```

Permission modes (sticky per Pi session, overridable per `claude` tool call):

| Mode | Claude mode | Behaviour |
| --- | --- | --- |
| `Ask` (default) | `default` | Pi prompts before any tool Claude wants approval for. |
| `Accept edits` | `acceptEdits` | File edits are auto-accepted; other tools still prompt. |
| `Plan` | `plan` | Claude explores and drafts a plan, then asks via `ExitPlanMode`. |
| `Read-only` | `default` + deny rules | `Edit`, `Write`, `MultiEdit`, `NotebookEdit`, `Bash`, and `WebFetch` are hard-denied, and every other permission prompt is declined. |

- **Sharing Pi context** — By default Claude receives only your task (plus whatever it reads from the repo itself). Turn on **Share Pi conversation** in `/claude` → `Settings...`, or pass `context: true` to the `claude` tool, to prepend a `<pi_conversation>` transcript of the current Pi branch: user and assistant messages, tool calls, trimmed tool and `!` shell output, and compaction summaries. Newest messages win within a ~24k-character budget, secrets are redacted, thinking and earlier Claude delegations are left out, and a warm session only receives messages it hasn't seen yet. Reviews never include it. Without the toggle, just reference files by path — Claude reads them itself.
- **Tool permissions** pause the 5-minute turn deadline and show the command or file with `Allow once`, `Allow for session`, `Decline`, and `Cancel turn`. Pressing `Esc` declines that single call so Claude can adapt without aborting the turn. Prompts close automatically if Claude cancels the request.
- **`AskUserQuestion`** opens the [pi-tui](https://github.com/pi-contrib/pi-tui#question-panel) question panel, docked at the bottom of the TUI. It asks one question at a time, with multi-select, *Type something.* and *Skip* (let Claude decide) on every question, `←` to go back, and recommended options preselected. `Esc` cancels. Other UIs (e.g. RPC) get plain select/input dialogs. Multi-select answers are joined with `; `.
- **`ExitPlanMode`** shows the plan with `Finish & return plan to Pi` (the plan becomes the result in Pi's context), `Approve & execute in Claude`, `Revise plan...`, and `Cancel turn`. `Esc` keeps the plan without executing it.
- **Agents** are fixed when `claude` starts, so switching agent in the menu starts a fresh warm session. A single-turn `agent` in the `claude` tool runs in a separate short-lived process so the warm session stays untouched.
- **Code reviews** run in a separate short-lived `claude` process with `--disallowedTools Edit,Write,MultiEdit,NotebookEdit,AskUserQuestion,ExitPlanMode`, `WebFetch` denied, and a permission filter that only approves single read-only `git` inspection commands (`diff`, `log`, `show`, `status`, `merge-base`, `ls-files`, `rev-parse`, `blame`) plus `Read` / `Glob` / `Grep`. Reviews never prompt and never touch the warm session.
- In non-interactive modes (`print`, `json`, RPC without UI), turns run in `Read-only` (or `Plan`, which returns the plan automatically) and every prompt is declined.

Tools already allowed by your own Claude settings (`permissions.allow`) run without a Pi prompt, exactly as they do in Claude Code. In `Read-only` mode the deny rules still take precedence over those allow rules.

## Development

Use Node.js 22 locally or enter the Nix dev shell with `nix develop`:

```sh
npm ci --ignore-scripts
npm run check
npm run lint
npm test
npm pack --dry-run
nix flake check
pi -e ./src/index.ts
```

Run `npm run format` to apply Biome formatting, import sorting, and safe lint fixes. Automated tests use a mock stdio `claude` (`test/mock-claude-cli.mjs`) and never require a signed-in `claude`.

Optional real smoke test in a disposable workspace with a signed-in `claude`:

```text
/claude Reply with exactly: Claude stream-json smoke test passed.
```

Release Please opens release PRs from conventional commits on `main`. Merging one updates the manifest and changelog, tags `vX.Y.Z`, creates a GitHub Release, and publishes `@pi-contrib/pi-claude` to GitHub Packages after CI passes. Configure Actions to create pull requests and allow `GITHUB_TOKEN` package publication in the organization.

## License

MIT.
