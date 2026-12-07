import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import lockfile from 'proper-lockfile'
import { AppServer } from './app-server.js'
import { inside, taskInput, workspaceFor, workspaceList } from './config.js'
import { changesBetween, gitState } from './git-state.js'
import { WorkspaceLeases } from './leases.js'

const active = new Set(['starting', 'running'])
const checkCommand = /\b(?:npm (?:run )?(?:test|lint|build)|node --test|pnpm (?:run )?(?:test|lint|build)|pytest|cargo test|go test|dotnet test|vitest|jest|tsc|ruff check)\b/i

function text(value, limit) {
  return typeof value === 'string' ? value.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').slice(0, limit) : ''
}

async function modelCatalog(peer) {
  const models = []
  let cursor
  do {
    const page = await peer.request('model/list', { modelProvider: 'openai', includeHidden: false, limit: 100, cursor })
    models.push(...page.data)
    if (page.nextCursor === cursor) break
    cursor = page.nextCursor
  } while (cursor)
  return models
}

function reasoningOptions(model) {
  return model?.supportedReasoningEfforts?.map(option => option.reasoningEffort) ?? []
}

function validateEffort(model, effort) {
  const options = reasoningOptions(model)
  if (effort && options.length && !options.includes(effort)) {
    throw new Error(`Codex model ${model.model} does not support ${effort}. Available reasoning levels: ${options.join(', ')}.`)
  }
}

export class Jobs {
  #local = new Map()
  #threads = new Map()
  #events = new EventEmitter().setMaxListeners(0)
  #peer
  #ready

  constructor(config, connect = executable => new AppServer(executable)) {
    this.config = config
    this.connect = connect
    mkdirSync(config.dataDir, { recursive: true, mode: 0o700 })
    this.leases = new WorkspaceLeases(config.dataDir)
  }

  async listModels() {
    const models = await modelCatalog(await this.#connection())
    return { models: models.map(item => ({
      model: item.model, displayName: item.displayName, isDefault: item.isDefault,
      defaultReasoningEffort: item.defaultReasoningEffort, supportedReasoningEfforts: reasoningOptions(item),
    })) }
  }

  start({ workspace, task, images, model, reasoning_effort: effort, additional_workspaces = [], temporary = false }, scope = { roots: this.config.roots }) {
    const root = workspaceFor(scope.roots, workspace)
    const workspaces = this.#validatePlan([root, ...additional_workspaces], scope)
    const input = taskInput(root, task, images)
    const job = {
      state: {
        id: randomUUID(), workspace: root, status: 'starting', cursor: 0,
        requestedModel: model, requestedReasoningEffort: effort,
        workspaces, approvedWorkspaces: scope.approved ?? [], temporaryWorkspace: temporary, changedFiles: [], checks: [],
      },
    }
    this.#acquire(job)
    this.#local.set(job.state.id, job)
    this.#update(job)
    void this.#open(job, input, false, { model, effort })
    return { ...job.state }
  }

  workspacePlan(task_id) {
    const job = this.#unarchivedTask(task_id)
    return { workspace: job.state.workspace, workspaces: job.state.workspaces, approved: job.state.approvedWorkspaces }
  }

  expand({ task_id, directories }, scope = { roots: this.config.roots }) {
    return this.#changeTask(task_id, () => {
      const job = this.#unarchivedTask(task_id)
      if (!job.release && this.leases.active(job.state.leaseId)) {
        throw new Error('This task is active on another MCP connection.')
      }
      const workspaces = this.#validatePlan([...job.state.workspaces, ...directories], scope)
      this.#update(job, { workspaces, approvedWorkspaces: scope.approved ?? job.state.approvedWorkspaces })
      return { ...job.state, scopeApplies: 'next_turn' }
    })
  }

  async send({ task_id, message, images, model, reasoning_effort: effort }, scope = { roots: this.config.roots }) {
    const result = this.#changeTask(task_id, () => this.#prepareSend(task_id, message, images, scope, { model, effort }))
    if (result.steer) {
      const { job, input } = result
      try {
        await job.peer.request('turn/steer', {
          threadId: job.state.threadId, expectedTurnId: job.state.turnId, input,
        })
      } finally {
        job.sending = false
      }
      return { ...job.state }
    }
    const { job, input } = result
    const changedModel = model && model !== (job.state.requestedModel ?? job.state.model)
    void this.#open(job, input, true, {
      model: model ?? job.state.requestedModel,
      effort: effort ?? (changedModel ? undefined : job.state.requestedReasoningEffort),
    })
    return { ...result.job.state }
  }

  #prepareSend(task_id, message, images, scope, { model, effort }) {
    const job = this.#unarchivedTask(task_id)
    const workspaces = this.#validatePlan(job.state.workspaces, scope)
    const input = taskInput(job.state.workspace, message, images)
    if (job.release && job.state.status === 'approval_required') {
      throw new Error('The previous turn still needs to stop. Cancel it or wait before sending a new instruction.')
    }
    if (job.state.status === 'starting' || job.cancelRequested) {
      throw new Error('A turn is starting or stopping. Check codex_wait before sending more input.')
    }
    if (job.state.status === 'running') {
      if (model && job.state.model !== model || effort && job.state.reasoningEffort !== effort) {
        throw new Error('Wait for the current turn to end before changing its model or reasoning level.')
      }
      if (!job.peer || !job.state.turnId || job.sending) {
        throw new Error('The active turn is not ready on this connection. Check codex_wait.')
      }
      job.sending = true
      return { steer: true, job, input }
    }
    if (!job.state.threadId) throw new Error('No Codex conversation was created. Start a new task.')
    if (this.leases.active(job.state.leaseId)) throw new Error('This task is active on another MCP connection.')
    job.state.workspaces = workspaces
    job.state.approvedWorkspaces = scope.approved ?? job.state.approvedWorkspaces
    this.#acquire(job)
    this.#local.set(task_id, job)
    job.cancelRequested = false
    this.#update(job, {
      status: 'starting', turnId: undefined, message: undefined, reason: undefined,
      summary: undefined, changedFiles: [], checks: [],
    })
    return { job, input }
  }

  async wait({ task_id, after, wait_ms = 0 }, signal) {
    let state = this.#get(task_id).state
    // Other MCP connections can read a stored task, but only its owner observes
    // live events. Those readers get a snapshot and may check it again.
    if (wait_ms && this.#local.has(task_id) && active.has(state.status)
      && (after === undefined || state.cursor <= after)) {
      try {
        const timer = AbortSignal.timeout(wait_ms)
        await once(this.#events, task_id, { signal: signal ? AbortSignal.any([timer, signal]) : timer })
      } catch (error) {
        if (error.name !== 'AbortError' || signal?.aborted) throw error
      }
      state = this.#get(task_id).state
    }
    return { ...state }
  }

  async cancel({ task_id }) {
    const job = this.#get(task_id)
    if (!job.release && !active.has(job.state.status)) return { ...job.state }
    if (!this.#local.has(task_id)) throw new Error('The task is owned by another MCP connection.')
    if (job.cancelRequested) return { ...job.state }
    job.cancelRequested = true
    this.#update(job, { message: 'Cancellation requested.' })
    if (job.peer && job.state.turnId) await this.#interrupt(job)
    return { ...job.state }
  }

  async archive({ task_id }) {
    const unlock = this.#lockTask(task_id)
    try {
      const job = this.#get(task_id)
      if (job.state.archived) return { ...job.state }
      if (job.release || this.leases.active(job.state.leaseId)) {
        throw new Error('This Codex task is still active. Wait or cancel it before archiving.')
      }
      const { threadId } = job.state
      if (!threadId) throw new Error('This task did not create a Codex conversation.')
      const peer = await this.#connection()
      try {
        await peer.request('thread/archive', { threadId })
      } catch (error) {
        // Codex can reject a retry if a previous call already moved the rollout.
        const stored = await this.#connection().then(connection => connection.request('thread/read', { threadId })).catch(() => undefined)
        const thread = stored?.thread
        if (thread?.id !== threadId || typeof thread.path !== 'string'
          || basename(dirname(thread.path)) !== 'archived_sessions') throw error
      }
      this.#update(job, { archived: true }, true)
      return { ...job.state }
    } finally {
      unlock()
    }
  }

  close() {
    this.#peer?.close()
  }

  #file(id) {
    return join(this.config.dataDir, id + '.json')
  }

  #validatePlan(workspaces, scope) {
    return workspaceList(workspaces).map(path => workspaceFor(scope.roots, path))
  }

  #acquire(job) {
    const lease = this.leases.acquire(job.state.workspaces, () => this.#peer?.close('Workspace lock was lost.'))
    job.release = lease.release
    job.state.leaseId = lease.id
    job.state.turnWorkspaces = [...job.state.workspaces]
  }

  #lockTask(id) {
    if (!/^[a-f0-9-]{36}$/i.test(id)) throw new Error('Invalid task ID.')
    return lockfile.lockSync(this.#file(id), { realpath: false, stale: 30_000 })
  }

  #changeTask(id, operation) {
    const unlock = this.#lockTask(id)
    try { return operation() } finally { unlock() }
  }

  #unarchivedTask(id) {
    const job = this.#get(id)
    if (job.state.archived) throw new Error('This Codex task has been archived. Start a new task to continue working.')
    return job
  }

  #get(id) {
    if (!/^[a-f0-9-]{36}$/i.test(id)) throw new Error('Invalid task ID.')
    const local = this.#local.get(id)
    if (local?.release) return local
    let state
    try {
      state = JSON.parse(readFileSync(this.#file(id), 'utf8'))
    } catch {
      if (local) return local
      throw new Error('Task ID was not found.')
    }
    state.workspaces ??= [state.workspace]
    state.approvedWorkspaces ??= []
    if (active.has(state.status) && !this.leases.active(state.leaseId)) {
      state.status = 'interrupted'
      state.message = 'The original connection ended. Send a new instruction to resume its thread.'
    }
    return { state }
  }

  #update(job, changes = {}, requirePersistence = false) {
    Object.assign(job.state, changes)
    job.state.cursor += 1
    const file = this.#file(job.state.id)
    const temp = file + '.tmp'
    try {
      writeFileSync(temp, JSON.stringify(job.state) + '\n', { mode: 0o600 })
      renameSync(temp, file)
    } catch {
      job.state.message = 'Could not persist the current task status.'
      try { rmSync(temp, { force: true }) } catch {}
      if (requirePersistence) throw new Error('Codex archived the conversation, but the plugin could not save the new task status. Retry codex_close.')
    }
    this.#events.emit(job.state.id)
  }

  #finish(job, status, reason) {
    if (!job.release) return
    if (job.state.threadId) this.#threads.delete(job.state.threadId)
    const release = job.release
    job.release = undefined
    job.peer = undefined
    job.cancelRequested = false
    this.#update(job, { status, reason, message: undefined })
    try { release() } catch {}
  }

  #connection() {
    if (this.#ready) return this.#ready
    const peer = this.connect(this.config.executable())
    this.#peer = peer
    peer.on('event', message => this.#event(message))
    peer.on('request', message => this.#request(peer, message))
    peer.once('closed', reason => {
      if (this.#peer !== peer) return
      this.#peer = undefined
      this.#ready = undefined
      for (const job of this.#local.values()) {
        if (job.peer === peer) this.#finish(job, 'interrupted', reason)
      }
    })
    this.#ready = peer.initialize().then(() => peer, error => {
      peer.close()
      throw error
    })
    return this.#ready
  }

  async #open(job, input, resume, { model, effort }) {
    try {
      const peer = await this.#connection()
      job.peer = peer
      if (job.cancelRequested) return this.#finish(job, 'cancelled')
      const cwd = job.state.workspace
      const { config: local } = await peer.request('config/read', { cwd, includeLayers: false }).catch(() => ({}))
      const catalog = model || effort ? await modelCatalog(peer) : []
      const selected = model ? catalog.find(item => item.model === model) : undefined
      if (model && !selected) {
        throw new Error(`Codex model ${model} is unavailable. Use codex_list_models to see the current choices.`)
      }
      validateEffort(selected, effort)
      if (!job.release || job.cancelRequested) return this.#finish(job, 'cancelled')
      const configuredEffort = local?.model_reasoning_effort
      const selectedEffort = effort ?? (selected && (reasoningOptions(selected).includes(configuredEffort)
        ? configuredEffort : selected.defaultReasoningEffort))
      const config = {
        cwd, model, modelProvider: 'openai', sandbox: 'workspace-write', approvalPolicy: local?.approval_policy ?? 'on-request',
        config: selectedEffort ? { model_reasoning_effort: selectedEffort } : undefined,
        // If settings could not be read, keep the server's existing reviewer selection.
        approvalsReviewer: local ? local.approvals_reviewer ?? 'auto_review' : undefined,
      }
      const opened = resume
        ? await peer.request('thread/resume', { ...config, threadId: job.state.threadId, excludeTurns: true })
        : await peer.request('thread/start', config)
      const threadId = opened?.thread?.id
      if (typeof threadId !== 'string' || (resume && threadId !== job.state.threadId)) {
        throw new Error('Codex did not confirm the expected conversation.')
      }
      if (opened.modelProvider !== 'openai') throw new Error('Codex did not select its OpenAI provider.')
      if (model && opened.model !== model) throw new Error(`Codex did not select the requested model ${model}.`)
      if (!selected) validateEffort(catalog.find(item => item.model === opened.model), effort)
      if (effort && opened.reasoningEffort !== effort) throw new Error(`Codex did not select the requested reasoning level ${effort}.`)
      if (!job.release) return
      this.#threads.set(threadId, job)
      this.#update(job, {
        threadId, requestedModel: model, requestedReasoningEffort: effort, model: opened.model, reasoningEffort: opened.reasoningEffort,
        approvalsReviewer: opened.approvalsReviewer,
      })
      if (job.cancelRequested) return this.#finish(job, 'cancelled')
      const turnWorkspaces = job.state.turnWorkspaces
      job.gitBefore = new Map(turnWorkspaces.map(path => [path, gitState(path)]))
      const sandboxPolicy = turnWorkspaces.length > 1
        ? { type: 'workspaceWrite', writableRoots: turnWorkspaces, networkAccess: false }
        : undefined
      const started = await peer.request('turn/start', { threadId, input, sandboxPolicy })
      if (job.release && !job.state.turnId && started?.turn?.status === 'inProgress') {
        this.#update(job, { turnId: started.turn.id, status: 'running' })
        if (job.cancelRequested) void this.#interrupt(job)
      }
    } catch (error) {
      this.#finish(job, 'failed', text(error?.message, 400) || 'Could not start Codex.')
    }
  }

  async #interrupt(job) {
    try {
      await job.peer.request('turn/interrupt', { threadId: job.state.threadId, turnId: job.state.turnId })
    } catch {
      if (!job.release) return
      job.cancelRequested = false
      this.#update(job, { message: 'Codex did not accept the interrupt. Check the task before trying again.' })
    }
  }

  #event({ method, params }) {
    const job = this.#threads.get(params?.threadId)
    if (!job?.release) return
    if (method === 'model/rerouted' && typeof params.toModel === 'string') {
      this.#update(job, { model: params.toModel })
      return
    }
    if (method === 'turn/started') {
      this.#update(job, { turnId: params.turn.id, status: 'running' })
      if (job.cancelRequested) void this.#interrupt(job)
      return
    }
    if (method === 'turn/completed' && params.turn.id === job.state.turnId) {
      const files = new Set(job.state.changedFiles)
      for (const [root, before] of job.gitBefore ?? []) {
        for (const file of changesBetween(before, gitState(root))) {
          const displayed = this.#displayPath(job, resolve(root, file))
          if (displayed) files.add(displayed)
        }
      }
      job.state.changedFiles = [...files].slice(0, 80)
      job.gitBefore = undefined
      const status = job.state.status === 'approval_required' ? 'approval_required'
        : ({ completed: 'completed', interrupted: 'cancelled', failed: 'failed' })[params.turn.status] ?? 'failed'
      this.#finish(job, status, job.state.reason || text(params.turn.error?.message, 400))
      return
    }
    if (method !== 'item/completed' || params.turnId !== job.state.turnId) return
    const item = params.item
    if (item.type === 'agentMessage') this.#update(job, { summary: text(item.text, 3500) })
    if (item.type === 'fileChange' && item.status === 'completed') {
      const files = new Set(job.state.changedFiles)
      for (const change of item.changes ?? []) {
        if (typeof change.path !== 'string') continue
        const displayed = this.#displayPath(job, resolve(job.state.workspace, change.path))
        if (displayed) files.add(displayed)
      }
      this.#update(job, { changedFiles: [...files].slice(0, 80) })
    }
    if (item.type === 'commandExecution' && item.status !== 'declined') {
      const command = checkCommand.exec(item.command ?? '')?.[0]
      if (command) this.#update(job, {
        checks: [...job.state.checks, { command, status: item.status, exitCode: item.exitCode }].slice(-8),
      })
    }
  }

  #displayPath(job, path) {
    if (inside(job.state.workspace, path)) return relative(job.state.workspace, path).replaceAll('\\', '/')
    if (job.state.turnWorkspaces.some(root => inside(root, path))) return path.replaceAll('\\', '/')
  }

  #request(peer, { id, method, params }) {
    const job = this.#threads.get(params?.threadId)
    const approval = method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval'
    if (job?.release) {
      this.#update(job, {
        status: 'approval_required',
        reason: text(params.reason, 250) || 'Codex needs human input or approval. This bridge does not answer on the user’s behalf.',
      })
    }
    peer.reply(id, { decision: 'cancel' }, !approval)
    if (!approval && job?.state.turnId) void this.#interrupt(job)
  }
}
