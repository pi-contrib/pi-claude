# Changelog

## [0.8.0](https://github.com/pi-contrib/pi-claude/compare/v0.7.0...v0.8.0) (2026-12-04)


### Features

* adopt persistent agent settings ([44cadd5](https://github.com/pi-contrib/pi-claude/commit/44cadd504302b9224d838166a03c8f6b8b1f2091))

## [0.7.0](https://github.com/pi-contrib/pi-claude/compare/v0.6.0...v0.7.0) (2026-12-03)


### Features

* mirror Claude plans into .agents/plans/ ([#8](https://github.com/pi-contrib/pi-claude/issues/8)) ([f199d92](https://github.com/pi-contrib/pi-claude/commit/f199d927443f599ecba2c3c6f77e05c4269f51f4))

## [0.6.0](https://github.com/pi-contrib/pi-claude/compare/v0.5.0...v0.6.0) (2026-12-03)


### Features

* expose Claude Code commands in /claude Commands..., completions, and inline dispatch ([b676aa6](https://github.com/pi-contrib/pi-claude/commit/b676aa63b60786e4aaad3df0f887d78cc682bbba))

## [0.5.0](https://github.com/pi-contrib/pi-claude/compare/v0.4.0...v0.5.0) (2026-12-03)


### Features

* migrate to @pi-contrib/pi-agent and pi-tui 0.2.1 ([#5](https://github.com/pi-contrib/pi-claude/issues/5)) ([8daaa35](https://github.com/pi-contrib/pi-claude/commit/8daaa35c0be6f9a93839b44a0bd2858e393eac45))

## [0.4.0](https://github.com/pi-contrib/pi-claude/compare/v0.3.0...v0.4.0) (2026-11-28)


### Features

* answer Claude AskUserQuestion prompts with the pi-tui question panel ([#3](https://github.com/pi-contrib/pi-claude/issues/3)) ([ca47069](https://github.com/pi-contrib/pi-claude/commit/ca470694a23d29a420d1d8901f85e597aea33d5b))

## [0.3.0](https://github.com/pi-contrib/pi-claude/compare/v0.2.0...v0.3.0) (2026-11-28)


### Features

* rework /claude menu around a persistent settings screen ([de6677e](https://github.com/pi-contrib/pi-claude/commit/de6677ea0a8969f833499a006f948096d12a8fc0))
* share Pi conversation context with Claude ([7079a9d](https://github.com/pi-contrib/pi-claude/commit/7079a9de7199962c58a0fff97140e70d7937938c))

## [0.2.0](https://github.com/pi-contrib/pi-claude/compare/v0.1.0...v0.2.0) (2026-11-28)


### Features

* add Claude Code stream-json delegation extension ([fa6f992](https://github.com/pi-contrib/pi-claude/commit/fa6f992927441ecbd2d611c268ab417ae8e7d2a3))

## [0.1.0]

- Add `/claude` slash command and sequential `claude` delegation tool backed by Claude Code's bidirectional stream-json stdio control protocol (`claude -p --input-format stream-json --output-format stream-json --permission-prompt-tool stdio`).
- Keep a lazy warm `claude` process per Pi session (`--no-session-persistence`) with sticky model, reasoning effort (`low` … `max`), agent persona, and permission mode (`Ask`, `Accept edits`, `Plan`, `Read-only`), reset on session/branch changes and shutdown.
- Bridge Claude tool permissions, `AskUserQuestion`, and `ExitPlanMode` into Pi's TUI with paused turn deadlines and session-only permission rules.
- Add isolated, unattended read-only code reviews (uncommitted changes, base branch, commit, custom instructions) on a separate ephemeral `claude` process.
- Add a cancellable (`Esc`), steerable (`Enter`) live panel with checklist, subagent progress, tool steps, and a live response tail, plus a single-box result card with diff stats, token badge, and `Ctrl+O` estimated cost and diff preview.
