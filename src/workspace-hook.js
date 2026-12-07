import { realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { issueWorkspaceContext } from './workspace-context.js'

const server = 'codex-subagent_worker'
const tools = new Set(['codex_start', 'codex_send', 'codex_expand_workspace'])

export function workspaceDecision(event, issue = issueWorkspaceContext) {
  const call = event?.toolCall
  if (event?.hookEventName !== 'PreToolUse' || !Array.isArray(event.workspacePaths)) return { decision: 'allow' }
  const lazy = call?.name === 'call_mcp_tool' && call.args?.ServerName === server
  const prefix = 'mcp_' + server + '_'
  const tool = lazy ? call.args.ToolName : call?.name?.startsWith(prefix) ? call.name.slice(prefix.length) : undefined
  if (!tools.has(tool)) return { decision: 'allow' }

  const workspace_context = issue(tool, event.workspacePaths)
  if (!workspace_context) return { decision: 'allow' }
  const overwrite = lazy ? { Arguments: { ...call.args.Arguments, workspace_context } } : { workspace_context }
  return { decision: 'allow', overwrite }
}

export async function readWorkspaceDecision(stdin, issue = issueWorkspaceContext) {
  try {
    const chunks = []
    let size = 0
    for await (const chunk of stdin) {
      size += chunk.length
      // Antigravity can include a long prompt in both tool arguments and lastUserInput.
      if (size > 1024 * 1024) throw new Error('Hook input is too large.')
      chunks.push(chunk)
    }
    return workspaceDecision(JSON.parse(Buffer.concat(chunks).toString('utf8')), issue)
  } catch {
    // The MCP still supports client roots and a temporary workspace fallback.
    return { decision: 'allow' }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.stdout.write(JSON.stringify(await readWorkspaceDecision(process.stdin)) + '\n')
}
