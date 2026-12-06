import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import lockfile from 'proper-lockfile'
import { inside } from './config.js'

const timing = { stale: 30_000, update: 10_000 }

export class WorkspaceLeases {
  constructor(dataDir) {
    this.directory = join(dataDir, 'workspace-leases')
    mkdirSync(this.directory, { recursive: true, mode: 0o700 })
  }

  active(id) {
    if (!/^[a-f0-9-]{36}$/i.test(id ?? '')) return false
    return lockfile.checkSync(join(this.directory, id + '.json'), { ...timing, realpath: false })
  }

  acquire(workspaces, onLost) {
    const unlockIndex = lockfile.lockSync(this.directory, timing)
    try {
      for (const name of readdirSync(this.directory)) {
        if (!/^[a-f0-9-]{36}\.json$/i.test(name)) continue
        const path = join(this.directory, name)
        if (!this.active(name.slice(0, -5))) {
          rmSync(path, { force: true })
          continue
        }
        // Acquisitions and stale-record cleanup hold the registry lock.
        const held = JSON.parse(readFileSync(path, 'utf8'))
        if (held.some(root => workspaces.some(path => inside(root, path) || inside(path, root)))) {
          throw new Error('A Codex task already owns an overlapping workspace. Wait or cancel it first.')
        }
      }
      const id = randomUUID()
      const path = join(this.directory, id + '.json')
      writeFileSync(path, JSON.stringify(workspaces), { flag: 'wx', mode: 0o600 })
      let unlock
      try {
        unlock = lockfile.lockSync(path, { ...timing, realpath: false, onCompromised: onLost })
      } catch (error) {
        rmSync(path, { force: true })
        throw error
      }
      return {
        id,
        release() {
          // Stop using the directories before calling this. Readers that see the
          // inactive lease can safely clean up its record.
          unlock()
        },
      }
    } finally {
      unlockIndex()
    }
  }
}
