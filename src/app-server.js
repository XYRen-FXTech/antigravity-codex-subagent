import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { StringDecoder } from 'node:string_decoder'

export class AppServer extends EventEmitter {
  #child
  #pending = new Map()
  #sequence = 0
  #buffer = ''
  #decoder = new StringDecoder('utf8')
  #closed = false

  constructor(executable) {
    super()
    const env = { ...process.env }
    for (const name of Object.keys(env)) {
      if (/^(OPENAI_API_KEY|CODEX_API_KEY)$/i.test(name)) delete env[name]
    }
    this.#child = spawn(executable, ['app-server', '--listen', 'stdio://'], {
      env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    })
    this.#child.stdout.on('data', chunk => this.#read(chunk))
    this.#child.once('error', () => this.close('Could not start Codex App Server.'))
    this.#child.once('close', code => this.close('Codex App Server exited (' + code + ').'))
    this.#child.stdin.on('error', () => this.close('Lost the Codex App Server connection.'))
  }

  async initialize() {
    await this.request('initialize', {
      clientInfo: { name: 'antigravity_codex_subagent', title: 'Antigravity Codex Subagent', version: '0.2.0' },
    })
    this.#write({ method: 'initialized' })
    const result = await this.request('account/read', { refreshToken: false })
    if (result?.account?.type !== 'chatgpt') throw new Error('Codex must be signed in with ChatGPT. Run codex login in your terminal.')
  }

  request(method, params) {
    if (this.#closed) return Promise.reject(new Error('Codex App Server is disconnected.'))
    const id = ++this.#sequence
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.close('Codex App Server request timed out.'), 30_000)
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
    this.#buffer += this.#decoder.write(chunk)
    let end
    while ((end = this.#buffer.indexOf('\n')) >= 0) {
      const line = this.#buffer.slice(0, end).trim()
      this.#buffer = this.#buffer.slice(end + 1)
      if (!line) continue
      try {
        if (line.length > 4 * 1024 * 1024) throw new Error('Oversized event')
        const message = JSON.parse(line)
        if (typeof message.method === 'string') {
          this.emit(Object.hasOwn(message, 'id') ? 'request' : 'event', message)
        } else {
          const pending = this.#pending.get(message.id)
          if (!pending) continue
          this.#pending.delete(message.id)
          clearTimeout(pending.timer)
          if (message.error) pending.reject(new Error('Codex rejected an App Server request (' + message.error.code + ').'))
          else pending.resolve(message.result)
        }
      } catch {
        this.close('Invalid Codex App Server response.')
        return
      }
    }
    if (this.#buffer.length > 4 * 1024 * 1024) this.close('Oversized Codex App Server response.')
  }
}
