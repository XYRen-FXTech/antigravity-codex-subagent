import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { authorizeScope, projectRoots } from '../src/scope.js'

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
