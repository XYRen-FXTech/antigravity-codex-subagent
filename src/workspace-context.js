import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, relative } from 'node:path'
import { canonicalWorkspace } from './config.js'

const directory = join(homedir(), '.gemini', 'codex-subagent-data', 'workspace-context')
const lifetime = 120_000
const tokenPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/

// Only the host hook writes grants. The MCP call carries a short-lived reference.
export function issueWorkspaceContext(tool, paths, store = directory) {
  const roots = []
  for (const path of paths) {
    try {
      const root = canonicalWorkspace(path)
      if (!roots.some(known => relative(known, root) === '')) roots.push(root)
    } catch {
      // Ignore unavailable mounted directories.
    }
  }
  if (!roots.length) return
  const token = randomUUID()
  mkdirSync(store, { recursive: true, mode: 0o700 })
  writeFileSync(join(store, token + '.json'), JSON.stringify({ tool, roots, expires: Date.now() + lifetime }), {
    flag: 'wx', mode: 0o600,
  })
  return token
}

export function takeWorkspaceContext(tool, token, store = directory) {
  if (typeof token !== 'string' || !tokenPattern.test(token)) return []
  const file = join(store, token + '.json')
  try {
    const { tool: issuedFor, roots, expires } = JSON.parse(readFileSync(file, 'utf8'))
    if (issuedFor !== tool || !Array.isArray(roots) || !Number.isFinite(expires)) return []
    unlinkSync(file) // A competing call must successfully consume the file as well.
    if (Date.now() > expires) return []
    return roots.filter(root => {
      try { return relative(root, canonicalWorkspace(root)) === '' } catch { return false }
    })
  } catch {
    return []
  }
}
