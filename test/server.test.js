import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

test('MCP delivers full saved replies and exposes the opt-in monitor independently of background watches', async t => {
  const data = mkdtempSync(join(tmpdir(), 'subagent-mcp-'))
  const client = new Client({ name: 'test-client', version: '1' })
  t.after(async () => {
    await client.close()
    rmSync(data, { recursive: true, force: true })
  })
  const id = randomUUID()
  const summary = '中文🪐\n'.repeat(20000) + '最后一段。'
  writeFileSync(join(data, id + '.json'), JSON.stringify({ id, status: 'completed', workspace: data, summary }))
  const config = JSON.parse(readFileSync(new URL('../mcp_config.json', import.meta.url), 'utf8')).mcpServers.worker
  assert.equal(config.tools.codex_watch.background, 'always')
  assert.equal(config.tools.codex_start.background, undefined)
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../src/server.js', import.meta.url))],
    env: { PLUGIN_DATA: data },
  }))
  const { tools } = await client.listTools()
  const panel = tools.find(tool => tool.name === 'codex_monitor')
  assert.equal(panel._meta['com.google.antigravity/ui'].entrypoints[0].type, 'aux_pane')
  const page = await client.readResource({ uri: panel._meta.ui.resourceUri })
  assert.equal(page.contents[0].mimeType, 'text/html;profile=mcp-app')
  assert.match(page.contents[0].text, /ui\/initialize/)
  for (const name of ['codex_watch', 'codex_wait']) {
    const result = await client.callTool({ name, arguments: { task_id: id } })
    assert.ok(!result.isError)
    assert.ok(JSON.parse(result.content[0].text).summary === summary)
  }
  const tail = await client.callTool({ name: 'codex_wait', arguments: { task_id: id, summary_offset: 80000 } })
  assert.equal(JSON.parse(tail.content[0].text).summary, '最后一段。')
})
