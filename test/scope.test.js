import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { authorizeScope, projectRoots, startScope } from '../src/scope.js'
import { issueWorkspaceContext, takeWorkspaceContext } from '../src/workspace-context.js'
import { readWorkspaceDecision, workspaceDecision } from '../src/workspace-hook.js'

test('use native MCP project directories and require explicit elicitation for external paths', async t => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'codex-scope-test-')))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  const paths = ['frontend', 'backend', 'external'].map(name => join(temp, name))
  for (const path of paths) mkdirSync(path)
  const [frontend, backend, external] = paths
  let answer = false
  let asked = 0
  const extra = { requestId: 32 }
  const server = {
    getClientCapabilities: () => ({ roots: {}, elicitation: { form: {} } }),
    async listRoots(_, options) {
      assert.equal(options.relatedRequestId, 32)
      return { roots: [{ uri: pathToFileURL(frontend).href }, { uri: pathToFileURL(backend).href }] }
    },
    async elicitInput(params, options) {
      asked += 1
      assert(params.message.includes(external))
      assert.equal(options.relatedRequestId, 32)
      return { action: 'accept', content: { allow: answer } }
    },
  }
  const project = await projectRoots(server, extra)
  assert.deepEqual(project, [frontend, backend])
  const options = { fixed: [], project, requested: [frontend, backend] }
  assert.deepEqual(await authorizeScope(server, extra, options), { roots: [frontend, backend], approved: [] })
  assert.equal(asked, 0)
  const request = { ...options, requested: paths }
  await assert.rejects(authorizeScope(server, extra, request), /not approved/)
  answer = true
  assert.deepEqual(await authorizeScope(server, extra, request), { roots: paths, approved: [external] })
  assert.equal(asked, 2)
  const prior = { ...request, previouslyApproved: [external] }
  assert.deepEqual(await authorizeScope(server, extra, prior), { roots: paths, approved: [external] })
  assert.equal(asked, 2)
})

test('a client without roots can start in a new isolated task directory, while explicit paths still need approval', async t => {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'codex-standalone-test-')))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const config = { dataDir, roots: [] }
  const server = { getClientCapabilities: () => ({}) }
  const first = await startScope(server, {}, config, [], {})
  const second = await startScope(server, {}, config, [], {})
  assert.equal(first.temporary, true)
  assert.notEqual(first.workspace, second.workspace)
  assert.deepEqual(first.scope, { roots: [first.workspace], approved: [first.workspace] })
  await assert.rejects(startScope(server, {}, config, [], { workspace: dataDir }), /cannot request directory approval/)
})

test('Antigravity host metadata supplies all mounted roots through a one-use reference', async t => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'codex-hook-test-')))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  const roots = ['frontend', 'backend'].map(name => join(temp, name))
  for (const path of roots) mkdirSync(path)
  const store = join(temp, 'private-context')
  const issue = (tool, paths) => issueWorkspaceContext(tool, paths, store)
  const event = {
    hookEventName: 'PreToolUse', workspacePaths: [roots[0], roots[0], roots[1]],
    toolCall: { name: 'mcp_codex-subagent_worker_codex_start', args: { workspace: temp } },
  }
  const { overwrite } = workspaceDecision(event, issue)
  assert.deepEqual(takeWorkspaceContext('codex_send', overwrite.workspace_context, store), [])
  const project = takeWorkspaceContext('codex_start', overwrite.workspace_context, store)
  assert.deepEqual(project, roots)
  assert.deepEqual(takeWorkspaceContext('codex_start', overwrite.workspace_context, store), [])
  const server = { getClientCapabilities: () => ({}) }
  const config = { dataDir: temp, roots: [] }
  const start = await startScope(server, {}, config, project, {})
  assert.equal(start.workspace, roots[0])
  assert.deepEqual(start.scope.roots, roots)
  await assert.rejects(startScope(server, {}, config, project, event.toolCall.args), /cannot request directory approval/)

  const lazy = workspaceDecision({ ...event, toolCall: { name: 'call_mcp_tool', args: {
    ServerName: 'codex-subagent_worker', ToolName: 'codex_send', Arguments: { message: 'Follow up' },
  } } }, issue).overwrite.Arguments
  assert.equal(lazy.message, 'Follow up')
  assert.deepEqual(takeWorkspaceContext('codex_send', lazy.workspace_context, store), roots)
})

test('the Antigravity hook keeps the project scope when a long instruction appears twice', async () => {
  const message = '测'.repeat(48_000)
  const roots = [tmpdir()]
  const payload = Buffer.from(JSON.stringify({
    hookEventName: 'PreToolUse', workspacePaths: roots, lastUserInput: message,
    toolCall: { name: 'mcp_codex-subagent_worker_codex_send', args: { message } },
  }))
  assert(payload.length > 256 * 1024)
  const input = Readable.from([payload.subarray(0, 65000), payload.subarray(65000)])
  const decision = await readWorkspaceDecision(input, (tool, paths) => {
    assert.equal(tool, 'codex_send')
    assert.deepEqual(paths, roots)
    return 'test-context'
  })
  assert.deepEqual(decision, { decision: 'allow', overwrite: { workspace_context: 'test-context' } })
})
