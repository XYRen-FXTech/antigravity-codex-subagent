import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { AppServer } from '../src/app-server.js'

const MiB = 1024 * 1024

function fixture(t) {
  const child = new EventEmitter()
  child.stdin = new PassThrough()
  child.stdout = new PassThrough()
  child.kill = t.mock.fn()
  const peer = new AppServer('test-codex', () => child)
  t.after(() => peer.close())
  return { peer, child }
}

test('opt in to read receipts and surface revision conflicts without forwarding thread data', async t => {
  const { peer, child } = fixture(t)
  const requests = []
  child.stdin.on('data', data => {
    const msg = JSON.parse(data)
    requests.push(msg)
    if (msg.method === 'initialize' || msg.method === 'account/read') {
      const result = msg.method === 'initialize' ? {} : { account: { type: 'chatgpt' } }
      child.stdout.write(JSON.stringify({ id: msg.id, result }) + '\n')
    } else if (msg.method === 'thread/readState/update') {
      const error = { code: -32600, data: { reason: 'readStateConflict', readState: { revision: 'private' } } }
      child.stdout.write(JSON.stringify({ id: msg.id, error }) + '\n')
    }
  })
  await peer.initialize()
  assert.equal(requests[0].params.capabilities.experimentalApi, true)
  await assert.rejects(peer.request('thread/readState/update', {}), error => {
    assert.equal(error.reason, 'readStateConflict')
    assert.equal(error.data, undefined)
    assert.doesNotMatch(error.message, /private/)
    return true
  })
})

test('a late optional usage reply cannot disrupt other requests', async t => {
  const { peer, child } = fixture(t)
  const usage = peer.request('account/rateLimits/read', {}, { optional: true, timeoutMs: 10 })
  const catalog = peer.request('model/list', {})
  await assert.rejects(usage, /timed out/)
  child.stdout.write('{"id":1,"result":{"late":true}}\n{"id":2,"result":{"data":[]}}\n')
  assert.deepEqual(await catalog, { data: [] })
  assert.equal(child.kill.mock.callCount(), 0)
})

test('large image events can span reads and do not interrupt following responses', async t => {
  const { peer, child } = fixture(t)
  const image = Buffer.alloc(10 * MiB, 0xa5).toString('base64')
  const received = []
  peer.on('event', event => received.push(event.params))
  const pending = peer.request('turn/start', {})
  const event = Buffer.from(JSON.stringify({
    method: 'item/completed', params: { label: '原图', image },
  }) + '\r\n')
  const split = event.indexOf(Buffer.from('原')) + 1
  child.stdout.write(event.subarray(0, split))
  let offset = split
  for (; offset + 64 * 1024 < event.length; offset += 64 * 1024) {
    child.stdout.write(event.subarray(offset, offset + 64 * 1024))
  }
  child.stdout.write(Buffer.concat([event.subarray(offset), Buffer.from('\n{"id":1,"result":{"ok":true}}\n')]))
  assert.deepEqual(await pending, { ok: true })
  assert.equal(received.length, 1)
  assert.equal(received[0].label, '原图')
  assert.equal(received[0].image === image, true)
  assert.equal(child.kill.mock.callCount(), 0)
})

test('an oversized unterminated message is rejected at the byte limit', async t => {
  const { peer, child } = fixture(t)
  const pending = peer.request('turn/start', {})
  const rejection = assert.rejects(pending, /exceeded the 32 MiB limit/)
  const multibyte = Buffer.from('窗'.repeat(64 * 1024))
  for (let sent = 0; sent <= 32 * MiB; sent += multibyte.length) child.stdout.write(multibyte)
  await rejection
  assert.equal(child.kill.mock.callCount(), 1)
})
