---
name: codex-worker
description: Delegate implementation or fixes to local Codex when the user asks for Codex to execute. Steer the same task and verify the returned changes.
---

Handle the conversation, design, and acceptance yourself. When the user asks
Codex to implement, call `codex_start` with a concise goal, relevant context,
the authorized scope, and acceptance criteria. Pass useful local screenshots
as `images` only when they are under the task's workspace.
Pass the active project root as `workspace` when known. The other opened
Antigravity roots are included by default. Use `additional_workspaces: []`
if the task only needs its primary directory.

Use `codex_expand_workspace` when an existing task needs another folder. The
host asks the user to confirm folders outside the current project. If expansion
is declined, continue within the original scope. Expanded write scope takes
effect on the next Codex turn. Wait for the current turn to end, then use
`codex_send` with the follow-up work.

Keep the returned task ID. Continue any useful independent design or review
work while Codex runs. Use `codex_wait` at checkpoints to read changes without
resending the brief. Send new requirements through `codex_send`. In-progress
turns receive steering; when idle, the same Codex thread starts a new turn.
If a turn is still starting or ending, check its state before retrying.

If a task reports `approval_required`, explain the blocked action to the user.
Use `codex_cancel` when the user wants to stop ongoing work. Treat a completed
turn as a result to verify. Inspect the changed files, run appropriate checks,
and report exactly what passed or still needs work. Keep implementation changes
in the Codex workspace so two executors do not edit the same files.
