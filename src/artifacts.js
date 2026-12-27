import { constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { inside } from './config.js'
import { soundResources, soundRuntime } from './sound.js'

export function artifactDirectory(workspace, directory, create = false) {
  if (typeof directory !== 'string' || !directory.trim() || isAbsolute(directory) || /^[\\/]|[:\x00-\x1f]/.test(directory)) {
    throw new Error('artifact_dir must be a relative directory in the primary workspace.')
  }
  let path = workspace
  if (relative(workspace, realpathSync(workspace)) !== '') throw new Error('The workspace moved.')
  for (const part of directory.split(/[\\/]/)) {
    if (!part || part === '.') continue
    if (/[. ]$/.test(part) || /^(\.git|\.agents|\.codex)$/i.test(part)) throw new Error('Invalid artifact directory.')
    path = join(path, part)
    if (!inside(workspace, path)) throw new Error('The artifact directory escapes the workspace.')
    let info = lstatSync(path, { throwIfNoEntry: false })
    if (!info && create) {
      mkdirSync(path, { mode: 0o700 })
      info = lstatSync(path)
    }
    if (info && (!info.isDirectory() || info.isSymbolicLink() || relative(path, realpathSync(path)) !== '')) {
      throw new Error('Use a local directory without symbolic links for generated files.')
    }
  }
  return path
}

function verify(path, size) {
  const info = lstatSync(path)
  if (!info.isFile() || info.nlink !== 1 || info.size !== size) throw new Error('Invalid generated file.')
}

// The worker publishes only verified paths and sizes, never the resource links.
export class ArtifactDelivery {
  #seen = new Set()
  #controller = new AbortController()
  #queue = Promise.resolve()
  #saved = []
  #failed = false

  constructor(workspace, directory, report, resources) {
    if (!resources) soundRuntime()
    this.workspace = workspace
    this.directory = directory
    this.report = report
    this.resources = resources ?? soundResources
  }

  capture(item) {
    if (item.type !== 'mcpToolCall' || item.server !== 'codex_apps' || item.status !== 'completed' || item.error) return
    let files
    try {
      files = this.resources(item)
    } catch {
      this.#failed = true
      return
    }
    if (!files.length) return
    const key = files.find(file => !file.private)?.link.uri
    if (!key) { this.#failed = true; return }
    if (this.#seen.has(key)) return
    this.#seen.add(key)
    const number = this.#seen.size
    this.#queue = this.#queue.then(() => this.#save(files, number)).catch(() => {
      this.#failed = true
    })
  }

  async #save(files, number) {
    const signal = this.#controller.signal
    signal.throwIfAborted()
    const scratch = mkdtempSync(join(tmpdir(), 'codex-delivery-'))
    let output
    try {
      for (const file of files) {
        signal.throwIfAborted()
        const { link } = file
        const source = await file.save(link, scratch, signal)
        signal.throwIfAborted()
        if (!inside(scratch, source)) throw new Error('Invalid transfer path.')
        verify(source, link.size)
        const parent = artifactDirectory(this.workspace, this.directory, true)
        output ??= mkdtempSync(join(parent, 'take-' + number + '-'))
        if (relative(output, realpathSync(output)) !== '') throw new Error('Output directory changed.')
        const path = join(output, 'original' + file.extension)
        copyFileSync(source, path, constants.COPYFILE_EXCL)
        verify(path, link.size)
        if (!file.private) {
          this.#saved.push({ path: relative(this.workspace, path).replaceAll('\\', '/'), bytes: link.size, mimeType: link.mimeType })
        }
      }
    } finally {
      for (const { link } of files) {
        const path = resolve(scratch, link.name)
        if (inside(scratch, path)) {
          try { rmSync(path, { force: true }) } catch {}
        }
      }
      try { rmdirSync(scratch) } catch {}
      if (!signal.aborted) this.report(this.#saved.slice())
    }
  }

  cancel() {
    this.#controller.abort()
  }

  async finish() {
    await this.#queue
    if (this.#controller.signal.aborted) return 'cancelled'
    if (this.#failed) return this.#saved.length ? 'partial' : 'failed'
    return this.#saved.length ? 'saved' : 'missing'
  }
}
