import { mkdirSync, mkdtempSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { canonicalWorkspace, workspaceList } from './config.js'

function includes(roots, workspace) {
  return roots.some(root => relative(root, workspace) === '')
}

export async function projectRoots(server, extra) {
  if (!server.getClientCapabilities()?.roots) return []
  try {
    const response = await server.listRoots({}, {
      relatedRequestId: extra.requestId, signal: extra.signal, timeout: 4000,
    })
    const paths = []
    for (const root of response.roots) {
      try {
        paths.push(canonicalWorkspace(fileURLToPath(root.uri)))
      } catch {
        // The client can advertise files or remote resources alongside directories.
      }
    }
    return workspaceList(paths)
  } catch {
    return []
  }
}

export async function startScope(server, extra, config, project, args) {
  const workspace = args.workspace ?? project[0] ?? (config.roots.length === 1 ? config.roots[0] : undefined)
  const additional_workspaces = args.additional_workspaces ?? project
  if (workspace) {
    const scope = await authorizeScope(server, extra, {
      fixed: config.roots, project, requested: [workspace, ...additional_workspaces],
    })
    return { workspace, additional_workspaces, scope }
  }
  if (additional_workspaces.length) {
    throw new Error('Specify a primary workspace directory, or omit all directories to run without a project.')
  }
  if (args.images?.length) throw new Error('Workspace-relative images require a project workspace.')

  const parent = join(config.dataDir, 'standalone-workspaces')
  mkdirSync(parent, { recursive: true, mode: 0o700 })
  const temporary = canonicalWorkspace(mkdtempSync(join(parent, 'task-')))
  return { workspace: temporary, additional_workspaces: [], temporary: true,
    scope: { roots: [temporary], approved: [temporary] } }
}

export async function authorizeScope(server, extra, { fixed, project, requested, previouslyApproved = [] }) {
  const workspaces = workspaceList(requested)
  const prior = previouslyApproved.filter(path => {
    try { return relative(path, canonicalWorkspace(path)) === '' } catch { return false }
  })
  const roots = workspaceList([...fixed, ...project, ...prior])
  const outside = workspaces.filter(path => !includes(roots, path))
  if (!outside.length) return { roots, approved: prior }
  const capability = server.getClientCapabilities()?.elicitation
  if (!capability || (!capability.form && Object.keys(capability).length)) {
    throw new Error('Add the directories to the Antigravity project or register them in the local configuration. This MCP client cannot request directory approval.')
  }
  const reply = await server.elicitInput({
    mode: 'form',
    message: [
      'Allow Codex to write to these additional local directories for this task?',
      ...outside.map(path => '• ' + path),
      'The authorization is limited to this task.',
    ].join('\n'),
    requestedSchema: {
      type: 'object',
      properties: {
        allow: { type: 'boolean', title: 'Allow these directories for this task', default: false },
      },
      required: ['allow'],
    },
  }, { relatedRequestId: extra.requestId, signal: extra.signal, timeout: 90_000 })
  if (reply.action !== 'accept' || reply.content?.allow !== true) {
    throw new Error('The requested directories were not approved. To start without a project, omit both workspace and additional_workspaces.')
  }
  if (outside.some(path => relative(path, canonicalWorkspace(path)) !== '')) {
    throw new Error('An approved directory changed while waiting for confirmation. Request scope again.')
  }
  return { roots: workspaceList([...roots, ...outside]), approved: workspaceList([...prior, ...outside]) }
}
