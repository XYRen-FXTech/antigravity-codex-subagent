import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'

// App Server notifications may embed an entire image as Base64.
const maxFrameBytes = 32 * 1024 * 1024
export const originator = 'antigravity_codex_subagent'

export class AppServer extends EventEmitter {
  #child
  #pending = new Map()
  #sequence = 0
  #fragments = []
  #frameBytes = 0
  #closed = false

  constructor(executable, launch = spawn) {
    super()
    const env = { ...process.env }
    for (const name of Object.keys(env)) {
      if (/^(OPENAI_API_KEY|CODEX_API_KEY|CODEX_INTERNAL_ORIGINATOR_OVERRIDE|CODEX_THREAD_ID)$/i.test(name)) delete env[name]
    }
    this.#child = launch(executable, ['app-server', '--listen', 'stdio://'], {
      env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    })
    this.#child.stdout.on('data', chunk => this.#read(chunk))
    this.#child.once('error', () => this.close('Could not start Codex App Server.'))
    this.#child.once('close', code => this.close('Codex App Server exited (' + code + ').'))
    this.#child.stdin.on('error', () => this.close('Lost the Codex App Server connection.'))
  }

  async initialize() {
    await this.request('initialize', {
      clientInfo: { name: originator, title: 'Antigravity Codex Subagent', version: '0.5.2' },
      // thread/read returns a versioned readState only to opted-in clients.
      capabilities: { experimentalApi: true },
    })
    this.#write({ method: 'initialized' })
    const result = await this.request('account/read', { refreshToken: false })
    if (result?.account?.type !== 'chatgpt') throw new Error('Codex must be signed in with ChatGPT. Run codex login in your terminal.')
  }

  request(method, params, { optional = false, timeoutMs = 30_000 } = {}) {
    if (this.#closed) return Promise.reject(new Error('Codex App Server is disconnected.'))
    const id = ++this.#sequence
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        // A slow optional request must not interrupt unrelated running turns.
        if (!optional) return this.close('Codex App Server request timed out.')
        this.#pending.delete(id)
        reject(new Error('Codex App Server request timed out: ' + method))
      }, timeoutMs)
      this.#pending.set(id, { resolve, reject, timer })
      this.#write({ id, method, params })
    })
  }

  reply(id, result, unsupported = false) {
    if (!this.#closed) this.#write(unsupported
      ? { id, error: { code: -32601, message: 'This bridge does not handle this interaction.' } }
      : { id, result })
  }

  close(reason = 'Codex App Server was stopped.') {
    if (this.#closed) return
    this.#closed = true
    this.#fragments = []
    this.#frameBytes = 0
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error(reason))
    }
    this.#pending.clear()
    this.#child.kill()
    this.emit('closed', reason)
  }

  #write(message) {
    try {
      this.#child.stdin.write(JSON.stringify(message) + '\n')
    } catch {
      this.close('Could not write to Codex App Server.')
    }
  }

  #read(chunk) {
    let start = 0
    while (!this.#closed && start < chunk.length) {
      const end = chunk.indexOf(0x0a, start)
      const fragment = chunk.subarray(start, end < 0 ? chunk.length : end)
      this.#frameBytes += fragment.length
      if (this.#frameBytes > maxFrameBytes) {
        this.close('Codex App Server message exceeded the 32 MiB limit.')
        return
      }
      if (end < 0) {
        this.#fragments.push(fragment)
        return
      }

      // Decode only after finding the newline, so multibyte text may span reads.
      const frame = this.#fragments.length
        ? Buffer.concat([...this.#fragments, fragment], this.#frameBytes) : fragment
      this.#fragments = []
      this.#frameBytes = 0
      start = end + 1
      try {
        const line = frame.toString('utf8').trim()
        if (!line) continue
        const message = JSON.parse(line)
        if (typeof message.method === 'string') {
          this.emit(Object.hasOwn(message, 'id') ? 'request' : 'event', message)
        } else {
          const pending = this.#pending.get(message.id)
          if (!pending) continue
          this.#pending.delete(message.id)
          clearTimeout(pending.timer)
          if (message.error) {
            const error = new Error('Codex rejected an App Server request (' + message.error.code + ').')
            error.code = message.error.code
            if (message.error.data?.reason === 'readStateConflict') error.reason = 'readStateConflict'
            pending.reject(error)
          } else pending.resolve(message.result)
        }
      } catch {
        this.close('Invalid Codex App Server response.')
        return
      }
    }
  }
}
