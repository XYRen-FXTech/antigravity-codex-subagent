import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import lockfile from 'proper-lockfile'
import { AppServer, originator } from './app-server.js'
import { ArtifactDelivery, artifactDirectory } from './artifacts.js'
import { inside, taskInput, workspaceFor, workspaceList } from './config.js'
import { changesBetween, gitState } from './git-state.js'
import { WorkspaceLeases } from './leases.js'

const active = new Set(['starting', 'running'])
const checkCommand = /\b(?:npm (?:run )?(?:test|lint|build)|node --test|pnpm (?:run )?(?:test|lint|build)|pytest|cargo test|go test|dotnet test|vitest|jest|tsc|ruff check)\b/i

function text(value, limit) {
  if (typeof value !== 'string') return ''
  const clean = value.replace(/(?:sediment:\/\/|https:\/\/[^/\s]+\.oaiusercontent\.com\/)[^\s]+/gi, '[private resource]')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
  return limit === undefined ? clean : clean.slice(0, limit)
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

// Keep the original account code alongside the display label for newer plans.
const planNames = new Map([
  ['prolite', 'Pro 100'], ['pro', 'Pro 200'], ['promax', 'Pro 500'],
  ['free', 'Free'], ['go', 'Go'], ['plus', 'Plus'],
])

function limitWindow(window) {
  if (!Number.isFinite(window?.usedPercent)) return
  const { usedPercent, windowDurationMins, resetsAt } = window
  return { usedPercent, remainingPercent: Math.min(100, Math.max(0, 100 - usedPercent)), windowDurationMins, resetsAt }
}

export class Jobs {
  #local = new Map()
  #threads = new Map()
  #events = new EventEmitter().setMaxListeners(0)
  #watching = new Set()
  #peer
  #ready

  constructor(config, connect = executable => new AppServer(executable), resources) {
    this.config = config
    this.connect = connect
    this.resources = resources
    mkdirSync(config.dataDir, { recursive: true, mode: 0o700 })
    this.leases = new WorkspaceLeases(config.dataDir)
  }

  async listModels() {
    const peer = await this.#connection()
    // Only interactive discovery needs quota context. Starting or steering a
    // task still uses modelCatalog directly and never waits for a quota read.
    const [models, usage] = await Promise.all([
      modelCatalog(peer),
      this.usage({ timeoutMs: 2500 }).catch(() => null),
    ])
    return { usage, models: models.map(item => ({
      model: item.model, displayName: item.displayName, isDefault: item.isDefault,
      defaultReasoningEffort: item.defaultReasoningEffort, supportedReasoningEfforts: reasoningOptions(item),
    })) }
  }

  async usage({ timeoutMs } = {}) {
    const peer = await this.#connection()
    const data = await peer.request('account/rateLimits/read', { excludeResetCreditDetails: true }, { optional: true, timeoutMs })
    const groups = Object.entries(data.rateLimitsByLimitId ?? {})
    if (!groups.length && data.rateLimits) groups.push([data.rateLimits.limitId ?? 'codex', data.rateLimits])
    const planType = data.rateLimitsByLimitId?.codex?.planType ?? data.rateLimits?.planType
      ?? groups.find(([, group]) => group.planType)?.[1].planType ?? null
    return {
      planType, planName: planNames.get(planType) ?? planType,
      ordinaryUsageAllowed: data.ordinaryUsageAllowed ?? undefined,
      limits: groups.map(([id, group]) => ({
        id, name: group.limitName ?? undefined,
        primary: limitWindow(group.primary), secondary: limitWindow(group.secondary),
      })).filter(group => group.primary || group.secondary),
    }
  }

  start({ workspace, task, images, model, reasoning_effort: effort, additional_workspaces = [], temporary = false,
    persist = false, artifact_dir }, scope = { roots: this.config.roots }) {
    const root = workspaceFor(scope.roots, workspace)
    const workspaces = this.#validatePlan([root, ...additional_workspaces], scope)
    const input = taskInput(root, task, images)
    if (artifact_dir) artifactDirectory(root, artifact_dir)
    const job = {
      state: {
        id: randomUUID(), workspace: root, status: 'starting', cursor: 0,
        ephemeral: !persist, ownerPid: persist ? undefined : process.pid,
        requestedModel: model, requestedReasoningEffort: effort,
        workspaces, approvedWorkspaces: scope.approved ?? [], temporaryWorkspace: temporary, changedFiles: [], checks: [],
      },
    }
    this.#acquire(job)
    this.#local.set(job.state.id, job)
    this.#update(job)
    void this.#open(job, input, false, { model, effort, artifact_dir })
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

  async send({ task_id, message, images, model, reasoning_effort: effort, artifact_dir }, scope = { roots: this.config.roots }) {
    const result = this.#changeTask(task_id, () => this.#prepareSend(task_id, message, images, scope, { model, effort, artifact_dir }))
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
      artifact_dir,
      model: model ?? job.state.requestedModel,
      effort: effort ?? (changedModel ? undefined : job.state.requestedReasoningEffort),
    })
    return { ...result.job.state }
  }

  #prepareSend(task_id, message, images, scope, { model, effort, artifact_dir }) {
    const job = this.#unarchivedTask(task_id)
    const workspaces = this.#validatePlan(job.state.workspaces, scope)
    const input = taskInput(job.state.workspace, message, images)
    if (job.release && job.state.status === 'approval_required') {
      throw new Error('The previous turn still needs to stop. Cancel it or wait before sending a new instruction.')
    }
    if (job.state.status === 'starting' || job.cancelRequested || job.finalizing) {
      throw new Error('A turn is starting or stopping. Check codex_wait before sending more input.')
    }
    if (job.state.status === 'running') {
      if (artifact_dir) throw new Error('Set artifact_dir only at the start of a new turn.')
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
    if (artifact_dir) artifactDirectory(job.state.workspace, artifact_dir)
    if (job.state.artifacts?.length) {
      const paths = job.state.artifacts.map(file => file.path)
      input.push({ type: 'text', text: 'Verified outputs from the previous turn (workspace-relative paths): ' + JSON.stringify(paths) })
    }
    if (this.leases.active(job.state.leaseId)) throw new Error('This task is active on another MCP connection.')
    job.state.workspaces = workspaces
    job.state.approvedWorkspaces = scope.approved ?? job.state.approvedWorkspaces
    this.#acquire(job)
    this.#local.set(task_id, job)
    job.cancelRequested = false
    this.#update(job, {
      status: 'starting', turnId: undefined, message: undefined, reason: undefined,
      summary: undefined, usage: undefined, changedFiles: [], checks: [],
      artifacts: undefined, artifactStatus: undefined,
    })
    return { job, input }
  }

  async wait({ task_id, after, wait_ms = 0, summary_offset, summary_length }, signal) {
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
    if (state.summary && (summary_offset !== undefined || summary_length !== undefined)) {
      // Explicit recovery for hosts with small tool output budgets. Never page by default.
      const chars = Array.from(state.summary)
      const start = summary_offset ?? 0
      const end = Math.min(chars.length, start + (summary_length ?? 4000))
      return { ...state, summary: chars.slice(start, end).join(''), summaryLength: chars.length,
        nextOffset: end < chars.length ? end : null }
    }
    return { ...state }
  }

  async watch({ task_id }, signal) {
    let job = this.#get(task_id)
    if (!active.has(job.state.status)) return { ...job.state }
    const lease = job.state.leaseId
    if (this.#watching.has(lease)) throw new Error('This turn already has a completion watch.')
    this.#watching.add(lease)
    // Leave time for Antigravity to deliver the result before its MCP timeout.
    const timeout = AbortSignal.timeout(21_540_000)
    const stop = signal ? AbortSignal.any([timeout, signal]) : timeout
    try {
      while (active.has(job.state.status)) {
        if (job.release) {
          await once(this.#events, task_id, { signal: stop })
        } else {
          // Only the owner gets live events. Another connection can observe the saved receipt.
          await delay(2000, undefined, { signal: stop })
          job = this.#get(task_id)
          if (job.state.leaseId !== lease) throw new Error('The watched turn was superseded. Check codex_wait.')
        }
      }
      return { ...job.state }
    } catch (error) {
      if (!timeout.aborted || signal?.aborted) throw error
      return { ...job.state, message: 'Watch expired. Call codex_watch again for this task. Do not restart it.' }
    } finally {
      this.#watching.delete(lease)
    }
  }

  async cancel({ task_id }) {
    const job = this.#get(task_id)
    if (!job.release && !active.has(job.state.status)) return { ...job.state }
    if (!this.#local.has(task_id)) throw new Error('The task is owned by another MCP connection.')
    if (job.cancelRequested) return { ...job.state }
    job.cancelRequested = true
    this.#update(job, { message: 'Cancellation requested.' })
    job.delivery?.cancel()
    if (!job.finalizing && job.peer && job.state.turnId) await this.#interrupt(job)
    return { ...job.state }
  }

  async archive({ task_id }) {
    return this.#finalize(task_id, false)
  }

  async delete({ task_id }) {
    return this.#finalize(task_id, true)
  }

  async #finalize(taskId, remove) {
    const unlock = this.#lockTask(taskId)
    try {
      const job = this.#get(taskId)
      const { threadId, ephemeral, archived, closed, deleted } = job.state
      if (job.state.deletePending && !remove) throw new Error('Cleanup is pending. Retry codex_delete.')
      if (deleted || (!remove && (archived || closed))) return { ...job.state }
      if (job.release || this.leases.active(job.state.leaseId) || active.has(job.state.status)) {
        throw new Error('This Codex task is still active. Wait or cancel it before cleanup.')
      }
      if (ephemeral && !closed && threadId) {
        const owner = this.#local.get(taskId)
        if (owner?.peer && owner.state.threadId === threadId) {
          await owner.peer.request('thread/unsubscribe', { threadId })
          owner.peer = undefined
        } else if (!owner && job.state.ownerPid) {
          try {
            process.kill(job.state.ownerPid, 0)
            throw new Error('Close the in-memory task on its original MCP connection.')
          } catch (error) {
            if (error.code !== 'ESRCH') throw error
          }
        }
      } else if (!ephemeral && threadId) {
        if (remove) await this.#deleteSaved(job)
        else await this.#archiveSaved(threadId)
      } else if (!remove && !threadId) {
        throw new Error('This task did not create a Codex conversation.')
      }
      if (remove) {
        // Keep only an idempotency receipt. A stale task must never be replayed.
        job.state = { id: taskId, cursor: job.state.cursor, status: 'deleted', deleted: true }
      } else {
        job.state.closed = true
        job.state.archived = !ephemeral
      }
      this.#update(job, {}, true)
      this.#local.delete(taskId)
      return { ...job.state }
    } finally {
      unlock()
    }
  }

  async #deleteSaved(job) {
    const { threadId, workspace } = job.state
    const peer = await this.#connection()
    let snapshot
    try {
      snapshot = await peer.request('thread/read', { threadId })
    } catch (error) {
      // A previous delete can succeed even if its response or the receipt was lost.
      if (!job.state.deletePending) throw error
      for (const archived of [false, true]) {
        const page = await peer.request('thread/list', { includedThreadIds: [threadId], archived })
        if (page.data.length || page.nextCursor) throw error
      }
      return
    }
    const { thread, readState } = snapshot
    if (thread?.id !== threadId || thread.ephemeral !== false || thread.originator !== originator
      || thread.parentThreadId || thread.forkedFromId || typeof thread.cwd !== 'string'
      || relative(thread.cwd, workspace) !== '') {
      throw new Error('Could not verify this chat was created by Codex Subagent for this workspace.')
    }
    if (!['idle', 'notLoaded', 'systemError'].includes(thread.status?.type)) {
      throw new Error('Codex has not confirmed that the chat is idle.')
    }
    // Older servers and ineligible threads provide no receipt. A deleted thread
    // can no longer be marked read, so acknowledge the verified root first.
    if (readState?.firstUnread != null) {
      if (typeof readState.revision !== 'string' || !readState.revision) {
        throw new Error('Codex did not return a usable read-state revision. The chat was not deleted.')
      }
      try {
        const reply = await peer.request('thread/readState/update', {
          threadId, expectedRevision: readState.revision, operation: { type: 'read' },
        }, { optional: true })
        if (reply?.readState?.firstUnread !== null) {
          throw new Error('Codex did not confirm the read state. The chat was not deleted.')
        }
      } catch (error) {
        if (error.reason === 'readStateConflict') {
          throw new Error('This chat changed before cleanup. Review it again before requesting deletion. Do not retry automatically.')
        }
        if (error.code !== -32601) throw error
      }
    }
    this.#update(job, { deletePending: true }, true)
    try {
      await peer.request('thread/delete', { threadId })
    } catch (error) {
      if (error.code === -32601) {
        this.#update(job, { deletePending: undefined }, true)
        throw new Error('This Codex version does not support thread/delete. Update Codex or use codex_close to retain the result.')
      }
      throw error
    }
  }

  async #archiveSaved(threadId) {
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
    if (job.state.deletePending) throw new Error('Cleanup is pending. Retry codex_delete.')
    if (job.state.archived) throw new Error('This Codex task has been archived. Start a new task to continue working.')
    if (job.state.closed || job.state.deleted) throw new Error('This Codex task is closed. Start a new task.')
    if (job.state.ephemeral && !job.release && !this.#local.get(id)?.peer) {
      throw new Error('This in-memory chat requires its original live MCP connection. Start a new task if the connection ended.')
    }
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
    if (state.id !== id) throw new Error('Invalid task record.')
    if (state.deleted) return { state }
    state.workspaces ??= [state.workspace]
    state.approvedWorkspaces ??= []
    if (active.has(state.status) && !this.leases.active(state.leaseId)) {
      state.status = 'interrupted'
      state.message = state.ephemeral ? 'The in-memory chat ended. Start a new task.'
        : 'The original connection ended. Send a new instruction to resume its thread.'
    }
    return { state, peer: state.ephemeral ? local?.peer : undefined }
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
      if (requirePersistence) throw new Error('Could not save the cleanup result. Retry the same cleanup operation.')
    }
    this.#events.emit(job.state.id)
  }

  #finish(job, status, reason) {
    if (!job.release) return
    if (job.delivery) {
      job.delivery.cancel()
      job.delivery = undefined
      job.state.artifactStatus = 'cancelled'
    }
    job.finalizing = false
    if (job.state.threadId) this.#threads.delete(job.state.threadId)
    const release = job.release
    job.release = undefined
    if (!job.state.ephemeral) job.peer = undefined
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
        if (job.peer === peer) {
          job.peer = undefined
          this.#finish(job, 'interrupted', reason)
        }
      }
    })
    this.#ready = peer.initialize().then(() => peer, error => {
      peer.close()
      throw error
    })
    return this.#ready
  }

  async #open(job, input, resume, { model, effort, artifact_dir }) {
    try {
      const inMemoryTurn = resume && job.state.ephemeral
      const peer = inMemoryTurn ? job.peer : await this.#connection()
      if (!peer) throw new Error('This in-memory chat ended. Start a new task.')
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
      let threadId = job.state.threadId
      let settings
      if (inMemoryTurn) {
        // In-memory chats stay loaded. Send subsequent turns on the original connection.
        if (!selected) validateEffort(catalog.find(item => item.model === job.state.model), effort)
        settings = { model: model ?? job.state.model, reasoningEffort: selectedEffort ?? job.state.reasoningEffort,
          approvalsReviewer: config.approvalsReviewer ?? job.state.approvalsReviewer }
      } else {
        const opened = resume
          ? await peer.request('thread/resume', { ...config, threadId, excludeTurns: true })
          : await peer.request('thread/start', { ...config, ephemeral: job.state.ephemeral })
        if (typeof opened?.thread?.id !== 'string' || (resume && opened.thread.id !== threadId)) {
          throw new Error('Codex did not confirm the expected conversation.')
        }
        threadId = opened.thread.id
        if (job.state.ephemeral && opened.thread.ephemeral !== true) {
          throw new Error('Codex did not confirm an in-memory chat. Update Codex or explicitly choose persist: true.')
        }
        if (opened.modelProvider !== 'openai') throw new Error('Codex did not select its OpenAI provider.')
        if (model && opened.model !== model) throw new Error(`Codex did not select the requested model ${model}.`)
        if (!selected) validateEffort(catalog.find(item => item.model === opened.model), effort)
        if (effort && opened.reasoningEffort !== effort) throw new Error(`Codex did not select the requested reasoning level ${effort}.`)
        settings = { model: opened.model, reasoningEffort: opened.reasoningEffort, approvalsReviewer: opened.approvalsReviewer }
      }
      if (!job.release) return
      this.#threads.set(threadId, job)
      this.#update(job, { threadId, requestedModel: model, requestedReasoningEffort: effort, ...settings })
      if (job.cancelRequested) return this.#finish(job, 'cancelled')
      if (artifact_dir) {
        job.delivery = new ArtifactDelivery(cwd, artifact_dir, artifacts => this.#update(job, { artifacts }), this.resources)
        this.#update(job, { artifactStatus: 'waiting', artifacts: [] })
        input.push({ type: 'text', text: [
          'This turn has host-managed Sound delivery enabled. Use the native Sound tools for the requested clips.',
          'The host saves completed Sound resources, including private continuation files, and reports verified paths to the caller.',
          'Leave downloads to the host. Keep signed links, private IDs and continuation data out of your replies.',
          'Finish this turn after generation or retrieval. The caller can request processing in a follow-up turn.',
        ].join(' ') })
      }
      const turnWorkspaces = job.state.turnWorkspaces
      job.gitBefore = new Map(turnWorkspaces.map(path => [path, gitState(path)]))
      const sandboxPolicy = turnWorkspaces.length > 1
        ? { type: 'workspaceWrite', writableRoots: turnWorkspaces, networkAccess: false }
        : undefined
      const overrides = inMemoryTurn ? { model, effort: selectedEffort, approvalPolicy: config.approvalPolicy,
        approvalsReviewer: config.approvalsReviewer } : {}
      const started = await peer.request('turn/start', { threadId, input, sandboxPolicy, ...overrides })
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
    if (!job?.release || job.finalizing) return
    if (method === 'thread/tokenUsage/updated' && params.turnId === job.state.turnId) {
      const usage = params.tokenUsage
      if (Number.isSafeInteger(usage?.last?.totalTokens)) {
        this.#update(job, { usage: { lastTokens: usage.last.totalTokens,
          contextWindow: usage.modelContextWindow ?? null, totalTokens: usage.total?.totalTokens } })
      }
      return
    }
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
      if (job.delivery && params.turn.status === 'completed' && !job.cancelRequested && job.state.status !== 'approval_required') {
        job.finalizing = true
        this.#update(job, { artifactStatus: 'saving' })
        const delivery = job.delivery
        void delivery.finish().then(result => {
          if (!job.release || job.delivery !== delivery) return
          job.delivery = undefined
          job.state.artifactStatus = job.cancelRequested ? 'cancelled' : result
          const saved = job.state.artifactStatus === 'saved'
          const status = job.cancelRequested ? 'cancelled' : saved ? 'completed' : 'failed'
          const reason = saved || job.cancelRequested ? undefined
            : 'Delivery incomplete. Check artifacts and Sound history. Do not regenerate or retry the transfer automatically.'
          this.#completeTurn(job, status, reason)
        })
        return
      }
      const status = job.state.status === 'approval_required' ? 'approval_required'
        : ({ completed: 'completed', interrupted: 'cancelled', failed: 'failed' })[params.turn.status] ?? 'failed'
      this.#completeTurn(job, status, job.state.reason || text(params.turn.error?.message, 400))
      return
    }
    if (method !== 'item/completed' || params.turnId !== job.state.turnId) return
    const item = params.item
    if (item.type === 'mcpToolCall' && !job.cancelRequested && job.state.status === 'running') job.delivery?.capture(item)
    if (item.type === 'agentMessage') this.#update(job, { summary: text(item.text) })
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

  #completeTurn(job, status, reason) {
    const files = new Set(job.state.changedFiles)
    for (const [root, before] of job.gitBefore ?? []) {
      for (const file of changesBetween(before, gitState(root))) {
        const displayed = this.#displayPath(job, resolve(root, file))
        if (displayed && !(job.state.artifactStatus && displayed.endsWith('/original.dat'))) files.add(displayed)
      }
    }
    job.state.changedFiles = [...files].slice(0, 80)
    job.gitBefore = undefined
    this.#finish(job, status, reason)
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
