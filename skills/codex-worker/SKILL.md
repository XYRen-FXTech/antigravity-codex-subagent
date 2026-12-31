---
name: codex-worker
description: Delegate implementation, tests, algorithms and requested Sound output to local Codex. Use codex_watch for completion and artifact_dir for Sound. Gemini leads communication, design and acceptance.
---

Lead requirements, art direction, visual design, general-knowledge research,
and acceptance in Gemini. Delegate code implementation, debugging and testing
to Codex when useful, including implementation of an agreed UI design. When
delegating, call `codex_start` with a concise goal, relevant context, authorized
scope and acceptance criteria. Attach useful screenshots as `images` when they
are inside the task workspace.

Use the default in-memory chat for ordinary work. Follow up through the same
MCP connection. Set `persist: true` at startup only when the task needs to survive
a restart or the user asks to retain its chat. Persisted chats can appear in Codex.

Omit `workspace` and `additional_workspaces` by default. The plugin uses the
active Antigravity project, or starts in an empty task directory in a standalone
conversation. If `temporaryWorkspace` is true, use the returned directory for
scratch work and do not assume project write access. Specify `workspace` when
the task needs a particular project root and `additional_workspaces: []` when
the task only needs that directory. Leave `workspace_context` unset.

When the user wants Sound files saved, set `artifact_dir` on `codex_start` or
an idle `codex_send` for that turn, e.g. `.cache/sound` under the primary
workspace. Request the original Sound tool results. The host saves them while
the command sandbox stays restricted. Keep credentials, signed links and private
continuation data out of messages. For distinct named takes, request them in
order and check that the returned count matches the brief.

Wait for `artifactStatus: saved` and verify the paths in `artifacts` before
requesting processing or integration with `codex_send`. That follow-up receives
the saved paths automatically. Omit `artifact_dir` during processing. If delivery
fails or is partial, preserve completed files, report the gap and check the
original Sound history. Never regenerate to resolve a transfer failure.

Honor the user's model, effort and budget preferences. Prefer Sol for routine
work and Astra for hard problems. For medium tasks, consider Astra at `medium`
or `low` effort when stronger reasoning helps. Lower effort may suffice and
save quota. Reserve `xhigh` and above for work that warrants it.

Use `codex_list_models` to select the latest suitable model. Its `usage`
includes the plan, remaining percentages and reset times when available.
Weigh those alongside task difficulty. Missing usage means unknown.
Pass the exact `model` and a supported `reasoning_effort` explicitly and
check the actual settings in task status. Report unavailable user choices.
If an automatic choice is unavailable, disclose the alternative. To change
settings on the same task, use `codex_send` after the current turn ends.

Use `codex_expand_workspace` when an existing task needs another folder. The
host asks the user to confirm folders outside the current project. If expansion
is declined, continue within the original scope. Expanded write scope takes
effect on the next Codex turn. Wait for the current turn to end, then use
`codex_send` with the follow-up work.

Keep the returned task ID. Call `codex_watch` once after `codex_start` and
once after each new turn. Let Antigravity deliver the result in the background.
Do independent work or yield while waiting. Use `codex_send` to steer an
active turn (the existing watch stays active) or start another turn when idle.
If the watch expires or disconnects, check `codex_wait` and renew the watch
only for an active turn. Use `codex_wait` for progress or as a fallback on
hosts without background tools. Never restart a task to retrieve its result.

Let Codex summarize naturally. Explain the result in the user's language,
highlighting what changed, what was verified and anything still unresolved.
If the host clips a long reply, use `codex_wait` with `summary_offset: 0`
and follow `nextOffset` until null before continuing or deleting the task.
Use `codex_usage` for a fresh quota check when needed. Open `codex_monitor` with the
task ID only when the user asks for a panel.

If a task reports `approval_required`, explain the blocked action to the user.
Use `codex_cancel` when the user wants to stop ongoing work. Treat a completed
turn as a result to verify. Inspect the changed files, run appropriate checks,
and report exactly what passed or still needs work. Keep implementation changes
in the Codex workspace so two executors do not edit the same files.

After verifying the result and deciding that no further turns are needed,
save any useful conclusions in your response or work product, then call
`codex_delete` for that task ID. This releases an in-memory chat or permanently
deletes a saved chat and its Codex descendants, and clears the task result.
If cleanup reports a changed chat, review the new activity before trying again.
Keep the task open while follow-up is possible. If the user wants to retain
the result, use `codex_close` to keep the result and archive a saved chat.
Limit cleanup to tasks you were assigned to manage. Wait for active work to
end before cleanup. Use `codex_cancel` only if the user wants to stop the work.
