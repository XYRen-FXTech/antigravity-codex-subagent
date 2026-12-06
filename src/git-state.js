import { spawnSync } from 'node:child_process'
import { lstatSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { inside, onPath } from './config.js'

export function gitState(workspace) {
  const git = onPath(process.platform === 'win32' ? 'git.exe' : 'git')
  if (!git) return
  const env = { ...process.env }
  for (const name of Object.keys(env)) {
    if (/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|CONFIG_COUNT|CONFIG_PARAMETERS)$/i.test(name)) delete env[name]
  }
  const options = { cwd: workspace, env, windowsHide: true, encoding: 'utf8', timeout: 3500, maxBuffer: 2 * 1024 * 1024 }
  const args = ['--no-optional-locks', '-c', 'safe.directory=' + workspace.replaceAll('\\', '/'),
    '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false']
  const prefix = spawnSync(git, [...args, 'rev-parse', '--show-prefix'], options)
  if (prefix.status !== 0) return
  const offset = prefix.stdout.replace(/\r?\n$/, '')
  const run = spawnSync(git, [
    ...args, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=all', '--no-renames', '--', '.',
  ], options)
  if (run.status !== 0) return
  const files = new Map()
  for (const entry of run.stdout.split('\0')) {
    const fullName = entry.slice(3)
    if (!fullName.startsWith(offset)) continue
    const name = fullName.slice(offset.length)
    if (!name || !inside(workspace, resolve(workspace, name))) continue
    try {
      const info = lstatSync(join(workspace, name))
      files.set(name, [entry.slice(0, 2), info.size, info.mtimeMs, info.ctimeMs].join(':'))
    } catch {
      files.set(name, entry.slice(0, 2))
    }
  }
  return files
}

export function changesBetween(before, after) {
  if (!before || !after) return []
  const paths = new Set([...before.keys(), ...after.keys()])
  return [...paths].filter(path => before.get(path) !== after.get(path))
}
