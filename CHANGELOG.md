# Changelog

## [0.1.0]

- Add `/claude` slash command and sequential `claude` delegation tool backed by Claude Code's bidirectional stream-json stdio control protocol (`claude -p --input-format stream-json --output-format stream-json --permission-prompt-tool stdio`).
- Keep a lazy warm `claude` process per Pi session (`--no-session-persistence`) with sticky model, reasoning effort (`low` … `max`), agent persona, and permission mode (`Ask`, `Accept edits`, `Plan`, `Read-only`), reset on session/branch changes and shutdown.
- Bridge Claude tool permissions, `AskUserQuestion`, and `ExitPlanMode` into Pi's TUI with paused turn deadlines and session-only permission rules.
- Add isolated, unattended read-only code reviews (uncommitted changes, base branch, commit, custom instructions) on a separate ephemeral `claude` process.
- Add a cancellable (`Esc`), steerable (`Enter`) live panel with checklist, subagent progress, tool steps, and a live response tail, plus a single-box result card with diff stats, token badge, and `Ctrl+O` estimated cost and diff preview.
