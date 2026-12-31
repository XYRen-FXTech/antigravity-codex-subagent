import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { settings } from './config.js'
import { Jobs } from './jobs.js'
import { authorizeScope, projectRoots, startScope } from './scope.js'
import { takeWorkspaceContext } from './workspace-context.js'

const config = settings()
const jobs = new Jobs(config)
const server = new McpServer({ name: 'antigravity-codex-subagent', version: '0.5.2' })
const taskId = z.string().uuid().describe('Task ID returned by codex_start.')
const images = z.array(z.string().min(1).max(320)).max(4).optional()
  .describe('Optional workspace-relative image paths for this instruction.')
const prompt = z.string().trim().min(1).max(48_000)
const directories = z.array(z.string().min(1).max(768)).max(32)
const model = z.string().trim().regex(/^[a-z0-9][a-z0-9._-]{0,119}$/i).optional()
  .describe('Exact model ID from codex_list_models. Omit to use the task or local default.')
const reasoning_effort = z.string().trim().regex(/^[a-z][a-z0-9_-]{0,31}$/).optional()
  .describe('Choose a supported effort explicitly. For medium tasks, consider Astra at medium or low. See codex_list_models.')
const workspace_context = z.string().uuid().optional().describe('Internal Antigravity hook data. Leave unset.')
const artifact_dir = z.string().trim().min(1).max(768).optional()
  .describe('For user-requested Sound files, save this turn’s generated results in a relative directory in the primary workspace. Check codex_wait.artifacts. Omit for ordinary tasks.')

function currentProject(name, args, extra) {
  const roots = takeWorkspaceContext(name, args.workspace_context)
  return roots.length ? roots : projectRoots(server.server, extra)
}

function approve(extra, project, requested, previouslyApproved) {
  return authorizeScope(server.server, extra, { fixed: config.roots, project, requested, previouslyApproved })
}

function tool(name, description, inputSchema, handler, readOnly = false, _meta) {
  const annotations = { readOnlyHint: readOnly }
  if (name === 'codex_delete') annotations.destructiveHint = true
  server.registerTool(name, { description, inputSchema, annotations, _meta },
    async (args, extra) => {
      try {
        const result = await handler(args, extra)
        if (result.status === 'starting' && (name === 'codex_start' || name === 'codex_send')) {
          result.next = 'Call codex_watch once with this id as task_id for background completion.'
        }
        return { content: [{ type: 'text', text: JSON.stringify(result) }] }
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: error?.message ?? 'Codex task failed.' }] }
      }
    })
}

tool('codex_list_models', 'List available models and reasoning levels with the current plan and quota when available. Consider Astra at moderate effort for medium tasks.', {}, () => jobs.listModels(), true)
tool('codex_usage', 'Refresh the Codex subscription tier and remaining account quota by window. For task context usage see codex_wait or codex_watch.', {}, () => jobs.usage(), true)
tool('codex_start', 'Start an in-memory Codex task in the active project or a temporary directory. Call codex_watch once with the task ID. Use codex_delete after final acceptance.',
  { workspace: z.string().min(1).max(768).optional().describe('Primary absolute directory. Omit to use the active project or start without a project.'),
    additional_workspaces: directories.optional().describe('Additional absolute directories. Defaults to the other active project roots. Pass [] for only the primary root.'),
    persist: z.boolean().optional().describe('Choose true only when the chat must survive an MCP restart or be archived. A saved chat may appear in Codex.'),
    task: prompt.describe('Goal, relevant context, scope, and acceptance criteria.'), images, model, reasoning_effort, workspace_context, artifact_dir },
  async (args, extra) => {
    const project = await currentProject('codex_start', args, extra)
    const { scope, ...selection } = await startScope(server.server, extra, config, project, args)
    return jobs.start({ ...args, ...selection }, scope)
  })
tool('codex_send', 'Steer an active turn or start a new turn on this thread. Call codex_watch once for a new turn only. Change model or effort between turns.',
  { task_id: taskId, message: prompt, images, model, reasoning_effort, workspace_context, artifact_dir },
  async (args, extra) => {
    const { workspaces, approved } = jobs.workspacePlan(args.task_id)
    const project = await currentProject('codex_send', args, extra)
    return jobs.send(args, await approve(extra, project, workspaces, approved))
  })
tool('codex_expand_workspace', 'Add directories to an existing task for its next turn. Project roots are already available. Directories outside the project require user confirmation.',
  { task_id: taskId, directories: directories.min(1).describe('Additional absolute directories to include in the next turn.'), workspace_context },
  async (args, extra) => {
    const { workspaces, approved } = jobs.workspacePlan(args.task_id)
    const project = await currentProject('codex_expand_workspace', args, extra)
    const scope = await approve(extra, project, [...workspaces, ...args.directories], approved)
    return jobs.expand(args, scope)
  })
tool('codex_watch', 'Wait in the background for completion, an error or required approval. Call once after starting a turn, then yield or do independent work. No polling needed.',
  { task_id: taskId }, (args, extra) => jobs.watch(args, extra.signal), true)
tool('codex_wait', 'Inspect progress, usage and artifacts on demand. Returns the full latest message by default. Use summary_offset only if the host clipped the reply.',
  { task_id: taskId, after: z.number().int().nonnegative().optional(),
    summary_offset: z.number().int().nonnegative().optional().describe('Start at this Unicode character. Follow nextOffset until null.'),
    summary_length: z.number().int().positive().optional().describe('Optional page size in Unicode characters. Defaults to 4000 when paging.'),
    wait_ms: z.number().int().min(0).max(20000).optional().describe('0 polls immediately; up to 20000 waits for progress.') },
  (args, extra) => jobs.wait(args, extra.signal), true)
tool('codex_cancel', 'Interrupt the current Codex turn while keeping its thread and edits for inspection.',
  { task_id: taskId }, args => jobs.cancel(args))
tool('codex_delete', 'After final acceptance, permanently delete this idle task’s Codex chat and its spawned descendants, or release its in-memory chat. Clears the saved task result. Workspace files stay in place.',
  { task_id: taskId }, args => jobs.delete(args))
tool('codex_close', 'Keep an idle task’s result. Archives a persisted chat or releases an in-memory chat. Prefer codex_delete for finished tasks that need no retention.',
  { task_id: taskId }, args => jobs.archive(args))

const resourceUri = 'ui://codex-subagent/monitor.html'
const mimeType = 'text/html;profile=mcp-app'
server.registerResource('Codex Monitor', resourceUri, { mimeType }, async () => ({
  contents: [{ uri: resourceUri, mimeType, text: readFileSync(new URL('./monitor.html', import.meta.url), 'utf8') }],
}))
tool('codex_monitor', 'Open the read-only task panel only when the user requests it. Use codex_watch for automatic completion.',
  { task_id: taskId.optional() }, async ({ task_id }) => ({ task_id }), true, {
    ui: { resourceUri },
    'com.google.antigravity/ui': { entrypoints: [{ type: 'aux_pane', title: 'Codex', tabKey: 'resourceUri' }] },
  })

const transport = new StdioServerTransport()
server.server.onclose = () => jobs.close()
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    jobs.close()
    void server.close()
  })
}
await server.connect(transport)
