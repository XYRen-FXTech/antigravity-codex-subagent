import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join, relative, sep } from 'node:path'

export function codexBinary(env = process.env) {
  if (env.ANTIGRAVITY_CODEX_BIN) {
    const path = env.ANTIGRAVITY_CODEX_BIN
    if (!isAbsolute(path) || !statSync(path).isFile() || /\.(cmd|bat)$/i.test(path)) {
      throw new Error('ANTIGRAVITY_CODEX_BIN must point to an executable by absolute path.')
    }
    return path
  }
  const name = process.platform === 'win32' ? 'codex.exe' : 'codex'
  const executable = onPath(name, env)
  if (executable) return executable
  const installed = env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin')
  if (process.platform === 'win32' && installed && existsSync(installed)) {
    const candidates = readdirSync(installed, { withFileTypes: true })
    const binaries = candidates.filter(item => item.isDirectory())
      .map(item => join(installed, item.name, name)).filter(existsSync)
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
    if (binaries[0]) return binaries[0]
  }
  throw new Error('Codex executable not found. Set ANTIGRAVITY_CODEX_BIN to its absolute path.')
}

export function onPath(name, env = process.env) {
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    const entry = dir.replace(/^"|"$/g, '')
    if (isAbsolute(entry) && existsSync(join(entry, name))) return join(entry, name)
  }
}

export function settings(env = process.env) {
  const paths = JSON.parse(env.ANTIGRAVITY_CODEX_WORKSPACES ?? '[]')
  if (!Array.isArray(paths) || paths.some(path => typeof path !== 'string' || !isAbsolute(path))) {
    throw new Error('ANTIGRAVITY_CODEX_WORKSPACES must be a JSON array of absolute directory paths.')
  }
  const roots = workspaceList(paths)
  return {
    roots,
    dataDir: env.PLUGIN_DATA || join(homedir(), '.gemini', 'codex-subagent-data'),
    executable: () => codexBinary(env),
  }
}

export function inside(root, child) {
  const tail = relative(root, child)
  return !isAbsolute(tail) && tail !== '..' && !tail.startsWith('..' + sep)
}

export function canonicalWorkspace(path) {
  if (typeof path !== 'string' || path.includes('\0') || !isAbsolute(path)
    || /^[\\/]{2}/.test(path)
    || (process.platform === 'win32' && (!/^[a-z]:[\\/]/i.test(path) || path.slice(2).includes(':')))) {
    throw new Error('Workspace must be an absolute local directory path.')
  }
  const root = realpathSync(path)
  if (!statSync(root).isDirectory()) throw new Error('Workspace is not a directory.')
  return root
}

export function workspaceList(paths) {
  const roots = []
  for (const path of paths) {
    const root = canonicalWorkspace(path)
    if (!roots.some(other => relative(other, root) === '')) roots.push(root)
  }
  return roots
}

export function workspaceFor(roots, requested) {
  if (!requested && roots.length === 1) return roots[0]
  if (requested) {
    const actual = canonicalWorkspace(requested)
    const root = roots.find(item => relative(item, actual) === '')
    if (root) return root
  }
  throw new Error('Choose a workspace registered in ANTIGRAVITY_CODEX_WORKSPACES.')
}

export function taskInput(workspace, text, images = []) {
  const input = [{ type: 'text', text }]
  for (const reference of images) {
    const candidate = join(workspace, reference)
    if (isAbsolute(reference) || /^[\\/]|[:\0]/.test(reference) || !inside(workspace, candidate)) {
      throw new Error('Image paths must be workspace-relative.')
    }
    const path = realpathSync(candidate)
    const file = statSync(path)
    if (!inside(workspace, path) || !file.isFile() || file.size > 10 * 1024 * 1024 || !/\.(?:png|jpeg|jpg|webp)$/i.test(path)) {
      throw new Error('An image must be a PNG, JPEG, or WebP inside the workspace, up to 10 MiB.')
    }
    input.push({ type: 'localImage', path })
  }
  return input
}
