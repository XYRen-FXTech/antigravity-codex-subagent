import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ArtifactDelivery, artifactDirectory } from '../src/artifacts.js'
import { soundResources } from '../src/sound.js'

function workspace(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'delivery-test-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

const resource = (name, mimeType) => ({ type: 'resource_link', name, mimeType, size: 4,
  uri: 'sediment://fixture-' + name, _meta: { 'openai/downloadUrl': 'https://sdmnttest.oaiusercontent.com/fixture' } })
const item = { type: 'mcpToolCall', status: 'completed', server: 'codex_apps',
  appContext: { connectorId: 'connector_openai_audiogen' },
  result: { content: [resource('sample.wav', 'audio/wav'), resource('sample.dat', 'application/octet-stream')] } }

test('Sound links require a trusted app context, matching provider host and complete pair', () => {
  assert.equal(soundResources(item).length, 2)
  assert.deepEqual(soundResources({ ...item, appContext: { connectorId: 'other' } }), [])
  assert.throws(() => soundResources({ ...item, result: { content: [item.result.content[0]] } }))
  for (const change of [{ name: '../other.wav' }, { size: 300_000_000 }, { uri: 'file:///tmp/other' },
    { _meta: { 'openai/downloadUrl': 'https://sdmnttest.oaiusercontent.com.example.org/fixture' } }]) {
    const bad = structuredClone(item)
    Object.assign(bad.result.content[0], change)
    assert.throws(() => soundResources(bad))
  }
})

test('artifact directories cannot escape, follow links, or write to protected directories', t => {
  const root = workspace(t)
  const outside = workspace(t)
  symlinkSync(outside, join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
  for (const path of ['../outside', 'linked/child', '.git/objects', 'foo/../../bar', outside, 'C:relative', '/tmp/path']) {
    assert.throws(() => artifactDirectory(root, path))
  }
  assert.equal(artifactDirectory(root, '.cache/test', true), join(root, '.cache', 'test'))
})

test('verified recordings survive a failed companion transfer and partial files are never reported', async t => {
  const root = workspace(t)
  let saved
  const delivery = new ArtifactDelivery(root, 'output', result => { saved = result }, event => soundResources(event).map(file => ({
    ...file,
    async save(link, directory) {
      const path = join(directory, link.name)
      writeFileSync(path, file.private ? 'x' : 'okay')
      return path
    },
  })))
  delivery.capture(item)
  assert.equal(await delivery.finish(), 'partial')
  assert.equal(saved.length, 1)
  assert.equal(readFileSync(join(root, saved[0].path), 'utf8'), 'okay')
  assert.doesNotMatch(JSON.stringify(saved), /\.dat|sediment|oaiusercontent/)
})

test('cancel stops queued transfers and rejects unfinished delivery', async t => {
  const root = workspace(t)
  let attempts = 0
  const delivery = new ArtifactDelivery(root, 'output', () => {}, event => soundResources(event).map(file => ({
    ...file, async save() { attempts++ },
  })))
  delivery.capture(item)
  delivery.cancel()
  assert.equal(await delivery.finish(), 'cancelled')
  assert.equal(attempts, 0)
})
