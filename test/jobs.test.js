import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Jobs } from '../src/jobs.js'

class FakeCodex extends EventEmitter {
  requests = []
  replies = []
  turn = 0
  config = {}
  catalog = [{ model: 'gpt-6.2-sol', displayName: 'GPT-6.2 Sol', isDefault: true,
    defaultReasoningEffort: 'low', supportedReasoningEfforts: ['low', 'xhigh'].map(reasoningEffort => ({ reasoningEffort })) }]

  async initialize() {}

  async request(method, params) {
    this.requests.push({ method, params })
    if (method === 'config/read') return { config: this.config }
    if (method === 'model/list') return { data: this.catalog, nextCursor: null }
    if (method === 'thread/start' || method === 'thread/resume') return {
      thread: { id: 'thread-a', ephemeral: Boolean(params.ephemeral) }, modelProvider: 'openai', approvalsReviewer: params.approvalsReviewer ?? 'user',
      model: params.model ?? this.catalog[0].model, reasoningEffort: params.config?.model_reasoning_effort ?? 'xhigh',
    }
    if (method === 'turn/start') {
      this.turn += 1
      const turn = { id: 'turn-' + this.turn, status: 'inProgress' }
      this.emit('event', { method: 'turn/started', params: { threadId: 'thread-a', turn } })
      return { turn }
    }
    if (method === 'turn/interrupt') this.complete('interrupted')
    return {}
  }

  complete(status = 'completed') {
    this.emit('event', { method: 'turn/completed', params: {
      threadId: 'thread-a', turn: { id: 'turn-' + this.turn, status },
    } })
  }

  item(item) {
    this.emit('event', { method: 'item/completed', params: {
      threadId: 'thread-a', turnId: 'turn-' + this.turn, item,
    } })
  }

  reply(id, result, unsupported) { this.replies.push({ id, result, unsupported }) }
  close() { this.emit('closed', 'Test disconnected.') }
}

function fixture(t, resources) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'antigravity-codex-test-')))
  const config = { roots: [root], dataDir: join(root, 'state'), executable: () => 'fixture' }
  const peer = new FakeCodex()
  const jobs = new Jobs(config, () => peer, resources)
  t.after(() => {
    jobs.close()
    rmSync(root, { recursive: true, force: true })
  })
  return { root, config, peer, jobs }
}

test('delivery is opt-in, holds cleanup until verification and passes saved paths to the next turn', async t => {
  let calls = 0
  let releaseTransfer
  const gate = new Promise(resolve => { releaseTransfer = resolve })
  const { root, jobs, peer, config } = fixture(t, () => [{
    link: { uri: 'sediment://test-resource', name: 'sample.txt', size: 5, mimeType: 'text/plain' },
    extension: '.txt',
    async save(link, directory) {
      calls++
      await gate
      const path = join(directory, link.name)
      writeFileSync(path, 'hello')
      return path
    },
  }])
  const item = { type: 'mcpToolCall', server: 'codex_apps', status: 'completed' }
  const first = await running(jobs, false)
  const params = { task_id: first.id }
  peer.item(item)
  peer.complete()
  assert.equal(calls, 0)
  await jobs.send({ ...params, message: 'Return this file.', artifact_dir: '.cache/audio' })
  await new Promise(resolve => setImmediate(resolve))
  peer.item(item)
  peer.item(item)
  peer.item({ type: 'agentMessage', text: 'https://sdmnttest.oaiusercontent.com/secret-link sediment://private-file' })
  peer.complete()
  const waiting = await jobs.wait(params)
  const watching = jobs.watch(params)
  assert.equal(waiting.artifactStatus, 'saving')
  assert.equal(waiting.status, 'running')
  await assert.rejects(jobs.delete(params), /still active/)
  await assert.rejects(jobs.send({ ...params, message: 'Steer' }), /starting or stopping/)
  releaseTransfer()
  await new Promise(resolve => setImmediate(resolve))
  const saved = await jobs.wait(params)
  assert.equal(JSON.stringify(await watching), JSON.stringify(saved))
  assert.equal(saved.artifactStatus, 'saved')
  assert.equal(saved.status, 'completed')
  assert.equal(calls, 1)
  assert.equal(readFileSync(join(root, saved.artifacts[0].path), 'utf8'), 'hello')
  assert.doesNotMatch(readFileSync(join(config.dataDir, first.id + '.json'), 'utf8'), /secret-link|private-file|sediment:|oaiusercontent/)
  await jobs.send({ ...params, message: 'Use the file.' })
  await new Promise(resolve => setImmediate(resolve))
  const next = peer.requests.findLast(req => req.method === 'turn/start')
  assert(next.params.input.some(item => item.text?.includes(saved.artifacts[0].path)))
  peer.item(item)
  peer.complete()
  assert.equal(calls, 1)
  assert.equal((await jobs.wait(params)).artifactStatus, undefined)
})

test('an empty resource result cannot report success or leave its workspace locked', async t => {
  const { jobs, peer } = fixture(t, () => [])
  const task = jobs.start({ task: 'Retrieve a generated file.', artifact_dir: 'audio' })
  await new Promise(resolve => setImmediate(resolve))
  peer.item({ type: 'mcpToolCall', server: 'unknown', status: 'completed' })
  peer.complete()
  await new Promise(resolve => setImmediate(resolve))
  const state = await jobs.wait({ task_id: task.id })
  assert.equal(state.status, 'failed')
  assert.equal(state.artifactStatus, 'missing')
  assert.equal((await jobs.delete({ task_id: task.id })).deleted, true)
})

async function running(jobs, persist = true) {
  const started = jobs.start({ task: 'Add the requested text.', persist })
  assert.equal(started.status, 'starting')
  let update = started
  while (update.status === 'starting') {
    update = await jobs.wait({ task_id: started.id, after: update.cursor, wait_ms: 100 })
  }
  assert.equal(update.status, 'running')
  return update
}

test('watch delivers the full natural reply once per turn, including a persisted Unicode tail', async t => {
  const { jobs, config, peer } = fixture(t)
  const params = { task_id: jobs.start({ task: 'Test' }).id }
  const watch = jobs.watch(params)
  await new Promise(resolve => setImmediate(resolve))
  peer.item({ type: 'agentMessage', text: 'Progress.' })
  await jobs.send({ ...params, message: 'One more detail' })
  await assert.rejects(jobs.watch(params), /already/)
  const summary = '中文🪐\n'.repeat(17000) + '最后一段。'
  peer.item({ type: 'agentMessage', text: summary })
  peer.complete()
  const result = await watch
  assert.equal(result.summary, summary)
  assert.equal(result.status, 'completed')
  assert.equal((await jobs.watch(params)).summary === summary, true)
  const reader = new Jobs(config)
  assert.equal((await reader.wait(params)).summary, summary)
  let nextOffset = 0
  let recovered = ''
  while (nextOffset !== null) {
    const page = await reader.wait({ ...params, summary_offset: nextOffset, summary_length: 6003 })
    assert.equal(page.summary.isWellFormed(), true)
    recovered += page.summary
    nextOffset = page.nextOffset
  }
  assert.equal(recovered, summary)
  await jobs.send({ ...params, message: 'Again' })
  const next = jobs.watch(params)
  await new Promise(resolve => setImmediate(resolve))
  peer.item({ type: 'agentMessage', text: 'Second turn' })
  peer.complete()
  assert.equal((await next).summary, 'Second turn')
})

test('a cancelled watch is renewable and never interrupts execution', async t => {
  const { jobs, peer } = fixture(t)
  const params = { task_id: (await running(jobs, false)).id }
  const controller = new AbortController()
  const pending = jobs.watch(params, controller.signal)
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal((await jobs.wait(params)).status, 'running')
  const disconnected = jobs.watch(params)
  peer.close()
  assert.equal((await disconnected).status, 'interrupted')
})

test('a watch reports approval, cancellation and startup failure without waiting for more messages', async t => {
  const { jobs, peer } = fixture(t)
  const fail = jobs.start({ task: 'Test', model: 'invalid-model' })
  assert.equal((await jobs.watch({ task_id: fail.id })).status, 'failed')
  const task = await running(jobs, false)
  const blocked = jobs.watch({ task_id: task.id })
  peer.emit('request', { id: 9, method: 'item/fileChange/requestApproval',
    params: { threadId: task.threadId, turnId: task.turnId, reason: 'Confirm edit' } })
  assert.equal((await blocked).reason, 'Confirm edit')
  peer.complete('interrupted')
  const params = { task_id: (await running(jobs, false)).id }
  const suspended = jobs.watch(params)
  await jobs.cancel(params)
  assert.equal((await suspended).status, 'cancelled')
})

test('context is per turn and account windows expose only usage data', async t => {
  const { jobs, peer } = fixture(t)
  const task = await running(jobs, false)
  const params = { task_id: task.id }
  const usage = { last: { totalTokens: 333 }, modelContextWindow: 1000, total: { totalTokens: 4100 } }
  function notify(turnId) {
    peer.emit('event', { method: 'thread/tokenUsage/updated',
      params: { threadId: task.threadId, turnId, tokenUsage: usage } })
  }
  notify('wrong')
  assert.equal((await jobs.wait(params)).usage, undefined)
  notify(task.turnId)
  peer.complete()
  assert.deepEqual((await jobs.watch(params)).usage, { lastTokens: 333, contextWindow: 1000, totalTokens: 4100 })
  await jobs.send({ ...params, message: 'Next turn.' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await jobs.wait(params)).usage, undefined)
  const quota = { primary: { usedPercent: 12, resetsAt: 42, windowDurationMins: 300 }, credits: 'private' }
  peer.request = async () => ({ accountId: 'private', rateLimits: quota, ordinaryUsageAllowed: false,
    rateLimitsByLimitId: { codex: quota, extra: { secondary: { usedPercent: 100 } } } })
  const report = await jobs.usage()
  assert.equal(report.limits.length, 2)
  assert.equal(report.limits[0].primary.remainingPercent, 88)
  assert.equal(report.limits[1].secondary.remainingPercent, 0)
  assert.equal(report.ordinaryUsageAllowed, false)
  assert.doesNotMatch(JSON.stringify(report), /private/)
  peer.request = async () => ({ rateLimits: quota })
  assert.equal((await jobs.usage()).limits[0].primary.resetsAt, 42)
})

test('discovery includes current subscription and windows without exposing account data', async t => {
  const { jobs, peer } = fixture(t)
  const request = peer.request.bind(peer)
  let usedPercent = 42
  const queries = []
  peer.request = async (method, params, options) => {
    if (method !== 'account/rateLimits/read') return request(method, params)
    queries.push(options)
    return {
      accountId: 'private', rateLimits: { planType: 'pro', primary: { usedPercent: 12 } },
      rateLimitsByLimitId: { codex: { planType: 'promax', credits: 'private',
        primary: { usedPercent, windowDurationMins: 10080, resetsAt: 12345 } } },
    }
  }
  const { models, usage } = await jobs.listModels()
  assert.equal(models[0].model, peer.catalog[0].model)
  assert.equal(usage.planType, 'promax')
  assert.equal(usage.planName, 'Pro 500')
  assert.deepEqual(usage.limits[0].primary,
    { usedPercent: 42, remainingPercent: 58, windowDurationMins: 10080, resetsAt: 12345 })
  assert.doesNotMatch(JSON.stringify(usage), /private/)
  assert.deepEqual(queries, [{ optional: true, timeoutMs: 2500 }])
  usedPercent = 49
  assert.equal((await jobs.usage()).limits[0].primary.remainingPercent, 51)
  assert.equal(queries.length, 2)
})

test('unknown and missing plan or window values stay distinguishable from zero quota', async t => {
  const { jobs, peer } = fixture(t)
  for (const [planType, planName] of [['prolite', 'Pro 100'], ['pro', 'Pro 200'], ['future', 'future'], [null, null]]) {
    peer.request = async () => ({ rateLimits: { planType, primary: { usedPercent: null } } })
    const report = await jobs.usage()
    assert.equal(report.planName, planName)
    assert.equal(report.planType, planType)
    assert.deepEqual(report.limits, [])
  }
  peer.request = async () => ({ rateLimitsByLimitId: { other: {
    planType: 'plus', primary: { usedPercent: -1 }, secondary: { usedPercent: 102 },
  } } })
  const report = await jobs.usage()
  assert.equal(report.planName, 'Plus')
  assert.equal(report.limits[0].primary.remainingPercent, 100)
  assert.equal(report.limits[0].secondary.remainingPercent, 0)
})

test('quota failure does not block model selection or override an explicit moderate effort', async t => {
  const { jobs, peer } = fixture(t)
  const request = peer.request.bind(peer)
  let reads = 0
  peer.request = async (method, params) => {
    if (method === 'account/rateLimits/read') {
      reads++
      throw new Error('Quota unavailable')
    }
    return request(method, params)
  }
  peer.config.model_reasoning_effort = 'xhigh'
  peer.catalog.push({ model: 'test-astra', defaultReasoningEffort: 'xhigh',
    supportedReasoningEfforts: ['low', 'medium', 'xhigh'].map(reasoningEffort => ({ reasoningEffort })) })
  const list = await jobs.listModels()
  assert.equal(list.usage, null)
  assert.equal(list.models.length, 2)
  const { id } = jobs.start({ task: 'Review.', model: 'test-astra', reasoning_effort: 'medium' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await jobs.wait({ task_id: id })).reasoningEffort, 'medium')
  peer.complete()
  assert.equal(reads, 1)
})

test('return immediately, steer the active turn, and continue the same thread', async t => {
  const { jobs, peer } = fixture(t)
  const task = await running(jobs)
  assert.equal(task.approvalsReviewer, 'auto_review')
  const config = peer.requests.find(item => item.method === 'thread/start').params
  assert.equal(config.approvalsReviewer, 'auto_review')
  assert.equal(config.approvalPolicy, 'on-request')
  await jobs.send({ task_id: task.id, message: 'Use the revised design.' })
  assert.deepEqual(peer.requests.at(-1), {
    method: 'turn/steer', params: {
      threadId: 'thread-a', expectedTurnId: 'turn-1', input: [{ type: 'text', text: 'Use the revised design.' }],
    },
  })
  const waiter = jobs.wait({ task_id: task.id, after: task.cursor, wait_ms: 100 })
  peer.item({ type: 'fileChange', status: 'completed', changes: [{ path: 'ui.js' }, { path: '../outside.txt' }] })
  peer.item({ type: 'commandExecution', status: 'completed', command: 'node --test', exitCode: 0 })
  peer.item({ type: 'agentMessage', text: 'Ready for review.' })
  peer.complete()
  const result = await waiter
  assert.equal(result.status, 'completed')
  assert.deepEqual(result.changedFiles, ['ui.js'])
  assert.deepEqual(result.checks, [{ command: 'node --test', status: 'completed', exitCode: 0 }])
  assert.equal(result.summary, 'Ready for review.')
  await jobs.send({ task_id: task.id, message: 'Apply the next revision.' })
  await jobs.wait({ task_id: task.id, wait_ms: 100 })
  const resumed = peer.requests.find(item => item.method === 'thread/resume').params
  assert.equal(resumed.threadId, 'thread-a')
  assert.equal(resumed.approvalsReviewer, 'auto_review')
})

test('respect the configured reviewer at task startup and re-read it on resume', async t => {
  const { jobs, peer } = fixture(t)
  peer.config.approvals_reviewer = 'user'
  peer.config.approval_policy = 'never'
  const task = await running(jobs)
  assert.equal(task.approvalsReviewer, 'user')
  const request = peer.requests.find(item => item.method === 'thread/start').params
  assert.equal(request.approvalsReviewer, 'user')
  assert.equal(request.approvalPolicy, 'never')
  assert.equal(request.sandbox, 'workspace-write')
  peer.complete()

  peer.config.approvals_reviewer = 'auto_review'
  await jobs.send({ task_id: task.id, message: 'Continue the task.' })
  const resumed = await jobs.wait({ task_id: task.id, wait_ms: 100 })
  assert.equal(resumed.approvalsReviewer, 'auto_review')
  assert.equal(peer.requests.find(item => item.method === 'thread/resume').params.approvalsReviewer, 'auto_review')
})

test('model discovery refreshes from Codex and an explicit choice survives resume', async t => {
  const { jobs, peer } = fixture(t)
  assert.deepEqual((await jobs.listModels()).models.map(entry => entry.model), ['gpt-6.2-sol'])
  const future = 'gpt-future-model-fixture'
  peer.config.model_reasoning_effort = 'xhigh'
  peer.catalog.push({ model: future, displayName: 'Future model fixture', defaultReasoningEffort: 'medium',
    supportedReasoningEfforts: ['medium', 'high'].map(reasoningEffort => ({ reasoningEffort })) })
  const { models } = await jobs.listModels()
  assert.deepEqual(models.map(entry => entry.model), ['gpt-6.2-sol', future])
  assert.deepEqual(models[1].supportedReasoningEfforts, ['medium', 'high'])
  let task = jobs.start({ task: 'Use the selected model.', model: future, persist: true })
  while (task.status === 'starting') task = await jobs.wait({ task_id: task.id, after: task.cursor, wait_ms: 100 })
  assert.equal(task.status, 'running')
  assert.equal(task.model, future)
  assert.equal(task.reasoningEffort, 'medium')
  await assert.rejects(jobs.send({ task_id: task.id, message: 'Switch now.', model: 'gpt-6.2-sol' }), /turn to end/)
  await assert.rejects(jobs.send({ task_id: task.id, message: 'Switch effort now.', reasoning_effort: 'high' }), /turn to end/)

  peer.complete()
  await jobs.send({ task_id: task.id, message: 'Keep the model with higher effort.', reasoning_effort: 'high' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(peer.requests.findLast(entry => entry.method === 'thread/resume').params.model, future)
  assert.equal((await jobs.wait({ task_id: task.id })).reasoningEffort, 'high')
  peer.complete()
  await jobs.send({ task_id: task.id, message: 'Keep both choices.' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await jobs.wait({ task_id: task.id })).reasoningEffort, 'high')
  peer.complete()
  await jobs.send({ task_id: task.id, message: 'Switch now.', model: 'gpt-6.2-sol' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(peer.requests.findLast(entry => entry.method === 'thread/resume').params.model, 'gpt-6.2-sol')
  assert.equal((await jobs.wait({ task_id: task.id })).model, 'gpt-6.2-sol')
  assert.equal((await jobs.wait({ task_id: task.id })).reasoningEffort, 'xhigh')
})

test('an unavailable or changed model fails without starting a turn', async t => {
  const { jobs, peer } = fixture(t)
  const request = peer.request.bind(peer)
  peer.request = async (method, params) => {
    const result = await request(method, params)
    return method === 'thread/start' ? { ...result, model: 'different-model' } : result
  }
  for (const [model, reasoning_effort] of [['unavailable-model'], ['gpt-6.2-sol'], ['gpt-6.2-sol', 'unsupported']]) {
    let task = jobs.start({ task: 'Use only the selected model.', model, reasoning_effort })
    while (task.status === 'starting') task = await jobs.wait({ task_id: task.id, after: task.cursor, wait_ms: 100 })
    assert.equal(task.status, 'failed')
    assert.match(task.reason, /unavailable|did not select|does not support/)
  }
  assert.equal(peer.requests.some(entry => entry.method === 'turn/start'), false)
})

test('a second connection cannot start an overlapping write task', async t => {
  const { jobs, config } = fixture(t)
  const first = await running(jobs)
  const other = new Jobs(config, () => new FakeCodex())
  t.after(() => other.close())
  assert.throws(() => other.start({ task: 'Concurrent task' }), /owns an overlapping workspace/)
  assert.equal((await other.wait({ task_id: first.id })).status, 'running')
  assert.throws(() => other.start({ workspace: join(config.roots[0], '..'), task: 'Outside folder' }))
})

test('cancellation retains the thread and a disconnected worker does not replay writes', async t => {
  const { jobs, peer, config } = fixture(t)
  const first = await running(jobs)
  assert.equal((await jobs.cancel({ task_id: first.id })).status, 'cancelled')
  await jobs.send({ task_id: first.id, message: 'Continue with a different change.' })
  await jobs.wait({ task_id: first.id, wait_ms: 100 })
  peer.close()
  const restored = await new Jobs(config).wait({ task_id: first.id })
  assert.equal(restored.status, 'interrupted')
  assert.equal(restored.threadId, 'thread-a')
})

test('requests for human approval are surfaced and never accepted automatically', async t => {
  const { jobs, peer } = fixture(t)
  const first = await running(jobs)
  peer.emit('request', { id: 'req-1', method: 'item/commandExecution/requestApproval',
    params: { threadId: 'thread-a', turnId: 'turn-1', reason: 'Network access requested.' } })
  assert.deepEqual(peer.replies, [{ id: 'req-1', result: { decision: 'cancel' }, unsupported: false }])
  peer.complete('interrupted')
  const status = await jobs.wait({ task_id: first.id })
  assert.equal(status.status, 'approval_required')
  assert.equal(status.reason, 'Network access requested.')
})

test('default ephemeral turns use one live thread, then release it and erase the result', async t => {
  const { jobs, peer, config } = fixture(t)
  const start = jobs.start({ task: 'Use an in-memory chat.' })
  const task = { task_id: start.id }
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(peer.requests.find(request => request.method === 'thread/start').params.ephemeral, true)
  await assert.rejects(jobs.delete(task), /still active/)
  peer.complete()
  await jobs.send({ ...task, message: 'Continue.', reasoning_effort: 'low' })
  await new Promise(resolve => setImmediate(resolve))
  const turns = peer.requests.filter(request => request.method === 'turn/start')
  assert.equal(turns.length, 2)
  assert.equal(turns[1].params.threadId, turns[0].params.threadId)
  assert.equal(turns[1].params.effort, 'low')
  assert.equal(peer.requests.some(request => request.method === 'thread/resume'), false)
  peer.item({ type: 'agentMessage', text: 'Task result' })
  peer.complete()
  const deleted = await jobs.delete(task)
  assert.equal(deleted.deleted, true)
  assert.equal(deleted.summary, undefined)
  assert.equal(deleted.threadId, undefined)
  assert.equal(peer.requests.at(-1).method, 'thread/unsubscribe')
  assert.deepEqual(await jobs.delete(task), deleted)
  assert.deepEqual(await new Jobs(config).wait(task), deleted)
  await assert.rejects(jobs.send({ ...task, message: 'Continue.' }), /closed/)
})

test('a lost ephemeral session cannot be silently recreated or resumed on disk', async t => {
  const { jobs, peer, config } = fixture(t)
  const start = await running(jobs, false)
  const task = { task_id: start.id }
  peer.complete()
  const other = new Jobs(config, () => assert.fail('Never reopen an ephemeral chat.'))
  await assert.rejects(other.send({ ...task, message: 'Continue.' }), /original live MCP/)
  await assert.rejects(other.delete(task), /original MCP/)
  peer.close()
  await assert.rejects(jobs.send({ ...task, message: 'Continue.' }), /original live MCP/)
  assert.equal((await jobs.delete(task)).deleted, true)
})

test('legacy close keeps an ephemeral task summary without adding an archive', async t => {
  const { jobs, peer } = fixture(t)
  const task = await running(jobs, false)
  peer.item({ type: 'agentMessage', text: 'Save only this summary.' })
  peer.complete()
  const closed = await jobs.archive({ task_id: task.id })
  assert.equal(closed.closed, true)
  assert.equal(closed.archived, false)
  assert.equal(closed.summary, 'Save only this summary.')
  assert.equal(peer.requests.at(-1).method, 'thread/unsubscribe')
  assert.equal((await jobs.delete({ task_id: task.id })).deleted, true)
  assert(!peer.requests.some(item => ['thread/archive', 'thread/readState/update', 'thread/delete'].includes(item.method)))
})

test('legacy saved chats require matching Codex ownership and cannot be deleted while active', async t => {
  const { jobs, peer, config, root } = fixture(t)
  const start = await running(jobs)
  const task = { task_id: start.id }
  await assert.rejects(jobs.delete(task), /still active/)
  peer.complete()
  const file = join(config.dataDir, start.id + '.json')
  const legacy = JSON.parse(readFileSync(file, 'utf8'))
  delete legacy.ephemeral
  legacy.archived = true
  writeFileSync(file, JSON.stringify(legacy))
  const read = { id: 'thread-a', ephemeral: false, cwd: root, originator: 'desktop', status: { type: 'idle' } }
  const request = peer.request.bind(peer)
  peer.request = (method, params) => method === 'thread/read'
    ? { thread: read, readState: { firstUnread: null, revision: 'already-read' } } : request(method, params)
  await assert.rejects(jobs.delete(task), /verify/)
  read.originator = 'antigravity_codex_subagent'
  read.status.type = 'active'
  await assert.rejects(jobs.delete(task), /idle/)
  assert(!peer.requests.some(item => item.method === 'thread/delete'))
  read.status.type = 'notLoaded'
  assert.equal((await jobs.delete(task)).deleted, true)
  assert.deepEqual(peer.requests.at(-1), { method: 'thread/delete', params: { threadId: 'thread-a' } })
  assert(!peer.requests.some(item => item.method === 'thread/readState/update'))
  assert.equal(peer.requests.some(item => item.method === 'thread/archive'), false)
})

async function savedForCleanup(t, update) {
  const { jobs, peer, root } = fixture(t)
  const state = await running(jobs)
  peer.complete()
  const task = { task_id: state.id }
  const snapshot = {
    thread: { id: state.threadId, originator: 'antigravity_codex_subagent', cwd: root, ephemeral: false, status: { type: 'idle' } },
    readState: { revision: 'opaque-revision', firstUnread: { type: 'turn', turnId: state.turnId } },
  }
  const calls = []
  peer.request = async (method, params) => {
    calls.push({ method, params })
    if (method === 'thread/read') return snapshot
    if (method === 'thread/readState/update') return update()
    if (method === 'thread/delete') return {}
    throw new Error('Unexpected cleanup request: ' + method)
  }
  return { jobs, task, calls, snapshot }
}

test('mark only the verified saved root read before permanent deletion', async t => {
  const { jobs, task, calls, snapshot } = await savedForCleanup(t,
    () => ({ readState: { firstUnread: null, revision: 'after' } }))
  snapshot.thread.originator = 'desktop'
  await assert.rejects(jobs.delete(task), /verify/)
  snapshot.thread.originator = 'antigravity_codex_subagent'
  snapshot.thread.status.type = 'active'
  await assert.rejects(jobs.delete(task), /idle/)
  assert.deepEqual(calls.map(c => c.method), ['thread/read', 'thread/read'])
  snapshot.thread.status.type = 'idle'
  const result = await jobs.delete(task)
  assert.equal(result.deleted, true)
  assert.deepEqual(await jobs.delete(task), result)
  assert.deepEqual(calls.slice(2), [
    { method: 'thread/read', params: { threadId: 'thread-a' } },
    { method: 'thread/readState/update', params: {
      threadId: 'thread-a', expectedRevision: 'opaque-revision', operation: { type: 'read' },
    } },
    { method: 'thread/delete', params: { threadId: 'thread-a' } },
  ])
})

test('no delete or blind retry when an unread receipt changes or is not acknowledged', async t => {
  const { jobs, task, calls, snapshot } = await savedForCleanup(t, () => {
    if (snapshot.readState.revision === 'opaque-revision') {
      throw Object.assign(new Error('conflict'), { code: -32600, reason: 'readStateConflict' })
    }
    return {}
  })
  await assert.rejects(jobs.delete(task), /changed before cleanup/)
  assert.equal(calls.length, 2)
  assert.equal((await jobs.wait(task)).deletePending, undefined)
  snapshot.readState.revision = 'newer'
  await assert.rejects(jobs.delete(task), /did not confirm/)
  assert.equal(calls.length, 4)
  assert.equal(calls.at(-1).params.expectedRevision, 'newer')
  delete snapshot.readState.revision
  await assert.rejects(jobs.delete(task), /usable read-state revision/)
  assert.equal(calls.at(-1).method, 'thread/read')
  assert(!calls.some(c => c.method === 'thread/delete'))
})

test('older servers without read-state updates still support cleanup', async t => {
  const { jobs, task, calls } = await savedForCleanup(t, () => {
    throw Object.assign(new Error('not supported'), { code: -32601 })
  })
  assert.equal((await jobs.delete(task)).deleted, true)
  assert.equal(calls.at(-1).method, 'thread/delete')
})

test('a lost delete response is reconciled on retry without another delete', async t => {
  const { jobs, peer, root } = fixture(t)
  const state = await running(jobs)
  peer.complete()
  let deletions = 0
  peer.request = async (method, params) => {
    if (method === 'thread/read' && !deletions) return { thread: { id: state.threadId, cwd: root, ephemeral: false,
      originator: 'antigravity_codex_subagent', status: { type: 'idle' } } }
    if (method === 'thread/list') {
      assert.deepEqual(params.includedThreadIds, [state.threadId])
      return { data: [] }
    }
    if (method === 'thread/delete') deletions++
    throw new Error('Lost reply.')
  }
  const task = { task_id: state.id }
  await assert.rejects(jobs.delete(task), /Lost reply/)
  await assert.rejects(jobs.send({ ...task, message: 'Another turn' }), /pending/)
  assert.equal((await jobs.delete(task)).deleted, true)
  assert.equal(deletions, 1)
})

test('only an explicit close archives an idle task and leaves its result available across connections', async t => {
  const { jobs, peer, config, root } = fixture(t)
  const first = await running(jobs)
  await assert.rejects(jobs.archive({ task_id: first.id }), /still active/)
  peer.item({ type: 'agentMessage', text: 'Finished work.' })
  peer.complete()
  assert.equal(peer.requests.some(request => request.method === 'thread/archive'), false)

  const closed = await jobs.archive({ task_id: first.id })
  assert.equal(closed.archived, true)
  assert.equal(closed.status, 'completed')
  assert(!peer.requests.some(item => item.method === 'thread/readState/update'))
  assert.deepEqual(peer.requests.at(-1), { method: 'thread/archive', params: { threadId: 'thread-a' } })
  const another = new Jobs(config, () => assert.fail('An archived task must not reopen Codex.'))
  assert.equal((await another.wait({ task_id: first.id })).summary, 'Finished work.')
  assert.deepEqual(await another.archive({ task_id: first.id }), closed)
  await assert.rejects(another.send({ task_id: first.id, message: 'Continue.' }), /has been archived/)
  assert.throws(() => another.expand({ task_id: first.id, directories: [root] }), /has been archived/)
})

test('close holds the task lock and can be retried when Codex rejects the archive', async t => {
  const { jobs, peer, config } = fixture(t)
  const first = await running(jobs)
  peer.complete()
  const request = peer.request.bind(peer)
  let rejectArchive
  peer.request = (method, params) => method === 'thread/archive'
    ? new Promise((_, reject) => { rejectArchive = reject }) : request(method, params)
  const pending = jobs.archive({ task_id: first.id })
  await new Promise(resolve => setImmediate(resolve))
  const another = new Jobs(config, () => new FakeCodex())
  t.after(() => another.close())
  await assert.rejects(another.send({ task_id: first.id, message: 'Race.' }), { code: 'ELOCKED' })
  rejectArchive(new Error('Temporary archive error.'))
  await assert.rejects(pending, /Temporary archive error/)
  assert.equal((await jobs.wait({ task_id: first.id })).archived, undefined)
  peer.request = async (method, params) => {
    if (method === 'thread/archive') throw new Error('Archive already moved.')
    if (method === 'thread/read') return { thread: {
      id: params.threadId, path: join(config.dataDir, 'archived_sessions', 'fixture.jsonl'),
    } }
    return request(method, params)
  }
  assert.equal((await jobs.archive({ task_id: first.id })).archived, true)
})

test('several workspaces are locked together and expansion applies only to the next turn', async t => {
  const { jobs, peer, config, root } = fixture(t)
  const other = join(root, 'other')
  const next = join(root, 'next')
  mkdirSync(other)
  mkdirSync(next)
  const scope = { roots: [root, other, next] }
  const requested = jobs.start({ workspace: root, additional_workspaces: [other], task: 'First turn' }, scope)
  await jobs.wait({ task_id: requested.id, after: requested.cursor, wait_ms: 100 })
  const runningTask = await jobs.wait({ task_id: requested.id })
  assert.equal(runningTask.status, 'running')
  const firstTurn = peer.requests.find(request => request.method === 'turn/start')
  assert.deepEqual(firstTurn.params.sandboxPolicy.writableRoots, [root, other])
  assert.equal(firstTurn.params.sandboxPolicy.networkAccess, false)

  const second = new Jobs(config, () => new FakeCodex())
  t.after(() => second.close())
  assert.throws(() => second.start({ workspace: next, task: 'Conflicting write' }, scope), /overlapping/)
  const expanded = jobs.expand({ task_id: requested.id, directories: [next] }, scope)
  assert.deepEqual(expanded.workspaces, [root, other, next])
  assert.deepEqual(expanded.turnWorkspaces, [root, other])
  assert.equal(expanded.scopeApplies, 'next_turn')
  await jobs.send({ task_id: requested.id, message: 'A steer' }, scope)
  assert.equal(peer.requests.at(-1).method, 'turn/steer')
  assert.equal(peer.requests.at(-1).params.sandboxPolicy, undefined)
  peer.complete()
  await jobs.send({ task_id: requested.id, message: 'Second turn' }, scope)
  await new Promise(resolve => setImmediate(resolve))
  const turn = peer.requests.findLast(request => request.method === 'turn/start')
  assert.deepEqual(turn.params.sandboxPolicy.writableRoots, [root, other, next])
  assert.equal(turn.params.threadId, 'thread-a')
})
