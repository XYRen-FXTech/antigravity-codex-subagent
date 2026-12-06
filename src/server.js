import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { settings } from './config.js'
import { Jobs } from './jobs.js'
import { authorizeScope, projectRoots } from './scope.js'

const config = settings()
const jobs = new Jobs(config)
const server = new McpServer({ name: 'antigravity-codex-subagent', version: '0.2.0' })
const taskId = z.string().uuid().describe('Task ID returned by codex_start.')
const images = z.array(z.string().min(1).max(320)).max(4).optional()
  .describe('Optional workspace-relative image paths for this instruction.')
const prompt = z.string().trim().min(1).max(18000)
const directories = z.array(z.string().min(1).max(768)).max(32)

function approve(extra, project, requested, previouslyApproved) {
  return authorizeScope(server.server, extra, { fixed: config.roots, project, requested, previouslyApproved })
}

function tool(name, description, inputSchema, handler, readOnly = false) {
  server.registerTool(name, { description, inputSchema, annotations: { readOnlyHint: readOnly } },
    async (args, extra) => {
      try {
        const result = await handler(args, extra)
        return { content: [{ type: 'text', text: JSON.stringify(result) }] }
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: error?.message ?? 'Codex task failed.' }] }
      }
    })
}

tool('codex_start', 'Start a local Codex task in the active Antigravity project. Returns a task ID without waiting for completion.',
  { workspace: z.string().max(768).optional().describe('Primary absolute directory. Defaults to the first active project root.'),
    additional_workspaces: directories.optional().describe('Additional absolute directories. Defaults to the other active project roots. Pass [] for only the primary root.'),
    task: prompt.describe('Goal, relevant context, scope, and acceptance criteria.'), images },
  async (args, extra) => {
    const project = await projectRoots(server.server, extra)
    const workspace = args.workspace ?? project[0] ?? (config.roots.length === 1 ? config.roots[0] : undefined)
    if (!workspace) throw new Error('Specify a primary workspace directory.')
    const additional = args.additional_workspaces ?? project
    const scope = await approve(extra, project, [workspace, ...additional])
    return jobs.start({ ...args, workspace, additional_workspaces: additional }, scope)
  })
tool('codex_send', 'Send an instruction to an existing task. Steers an active turn or starts another turn on its same Codex thread.',
  { task_id: taskId, message: prompt, images },
  async (args, extra) => {
    const { workspaces, approved } = jobs.workspacePlan(args.task_id)
    const project = await projectRoots(server.server, extra)
    return jobs.send(args, await approve(extra, project, workspaces, approved))
  })
tool('codex_expand_workspace', 'Add directories to an existing task for its next turn. Project roots are already available. Directories outside the project require user confirmation.',
  { task_id: taskId, directories: directories.min(1).describe('Additional absolute directories to include in the next turn.') },
  async (args, extra) => {
    const { workspaces, approved } = jobs.workspacePlan(args.task_id)
    const project = await projectRoots(server.server, extra)
    const scope = await approve(extra, project, [...workspaces, ...args.directories], approved)
    return jobs.expand(args, scope)
  })
tool('codex_wait', 'Get task status or briefly wait for an update. Use the returned cursor as after to wait for a newer update.',
  { task_id: taskId, after: z.number().int().nonnegative().optional(),
    wait_ms: z.number().int().min(0).max(20000).optional().describe('0 polls immediately; up to 20000 waits for progress.') },
  (args, extra) => jobs.wait(args, extra.signal), true)
tool('codex_cancel', 'Interrupt the current Codex turn while keeping its thread and edits for inspection.',
  { task_id: taskId }, args => jobs.cancel(args))

const transport = new StdioServerTransport()
server.server.onclose = () => jobs.close()
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    jobs.close()
    void server.close()
  })
}
await server.connect(transport)
