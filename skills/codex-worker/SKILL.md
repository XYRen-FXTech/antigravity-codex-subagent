---
name: codex-worker
description: Delegate backend implementation, testing, and hard systems, math or algorithm work to local Codex. Gemini leads the conversation, visual design, research and acceptance.
---

Lead requirements, art direction, visual design, general-knowledge research,
and acceptance in Gemini. Delegate code implementation, debugging and testing
to Codex when useful, including implementation of an agreed UI design. When
delegating, call `codex_start` with a concise goal, relevant context, authorized
scope and acceptance criteria. Attach useful screenshots as `images` when they
are inside the task workspace.
Omit `workspace` and `additional_workspaces` by default. The plugin uses the
active Antigravity project, or starts in an empty task directory in a standalone
conversation. If `temporaryWorkspace` is true, use the returned directory for
scratch work and do not assume project write access. Specify `workspace` when
the task needs a particular project root and `additional_workspaces: []` when
the task only needs that directory. Leave `workspace_context` unset.

Honor the user's model and reasoning-level choices. Otherwise, prefer Sol for
routine backend implementation and tests, and Astra for difficult system design,
backend debugging, mathematics and algorithms. Use `codex_list_models` to find
the latest available version in the preferred family and pass its exact ID as
`model`. For a user-requested choice that is unavailable, report it. If an
automatic preference is unavailable, use a suitable available model and make
the choice clear. Select `reasoning_effort` from that model's supported levels
and verify the actual model and effort in task status. To change either setting
on the same task, wait for the active turn to end and use `codex_send`.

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

Once you have accepted a task's result and decided it needs no further turns,
explicitly call `codex_close` with its task ID to archive the Codex conversation.
Leave it open while you may need follow-up. For an active task, wait for it to
end or use `codex_cancel` if the user wants to stop it first.
