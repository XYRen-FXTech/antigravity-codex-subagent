import { spawn } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { onPath } from './config.js'

// Sound owns the receipt format, endpoint checks and transfer implementation.
// Resolve the bundled helper at runtime so upgrades do not pin a package version.
function installedHelper() {
  const home = process.env.CODEX_HOME || join(homedir(), '.codex')
  const base = join(home, 'plugins', 'cache', 'openai-curated-remote', 'audiogen')
  if (!existsSync(base)) return
  const versions = readdirSync(base, { withFileTypes: true })
    .filter(entry => entry.isDirectory()).map(entry => entry.name)
    .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
  return versions.map(version => join(base, version, 'skills', 'generate-audio', 'scripts', 'save_track.py'))
    .find(path => existsSync(path))
}

export function soundRuntime() {
  const helper = installedHelper()
  const python = process.platform === 'win32' ? onPath('python.exe') : onPath('python3')
  if (!helper || !python) throw new Error('Sound delivery requires Python 3 and the installed Sound skill.')
  return { helper, python }
}

export function soundResources(item) {
  if (item.appContext?.connectorId !== 'connector_openai_audiogen') return []
  const resources = []
  for (const link of item.result?.content ?? []) {
    if (link?.type !== 'resource_link') continue
    const audio = link.mimeType === 'audio/wav'
    const extension = audio ? '.wav' : '.dat'
    const url = link._meta?.['openai/downloadUrl']
    if (!audio && link.mimeType !== 'application/octet-stream'
      || typeof link.uri !== 'string' || !link.uri.startsWith('sediment://')
      || typeof url !== 'string' || !/^https:\/\/sdmnt[a-z0-9]+\.oaiusercontent\.com\//.test(url)
      || !Number.isSafeInteger(link.size) || link.size <= 0 || link.size > (audio ? 116_000_000 : 10 * 1024 * 1024)
      || typeof link.name !== 'string' || !/^[a-zA-Z0-9_.-]+$/.test(link.name)
      || !(audio ? link.name.endsWith('.wav') : /\.(dat|latents)$/.test(link.name))) {
      throw new Error('Unsupported Sound resource.')
    }
    resources.push({ link, extension, private: !audio, save: saveSound })
  }
  if (resources.length && (resources.length !== 2 || resources.filter(file => file.private).length !== 1)) {
    throw new Error('The Sound result is incomplete.')
  }
  return resources.sort((a, b) => Number(a.private) - Number(b.private))
}

function saveSound(link, directory, signal) {
  const { helper, python } = soundRuntime()
  const payload = JSON.stringify(link)
  if (Buffer.byteLength(payload) >= 65536) throw new Error('Invalid Sound resource.')
  return new Promise((resolve, reject) => {
    const child = spawn(python, ['-I', helper], {
      cwd: directory, windowsHide: true, timeout: 75000, signal, stdio: ['pipe', 'ignore', 'ignore'],
    })
    // Never put the provider's signed URLs in shell arguments, output or task state.
    child.stdin.on('error', () => child.kill())
    child.once('error', () => reject(new Error('Sound transfer unavailable.')))
    child.once('close', code => {
      if (code === 0) resolve(join(directory, link.name))
      else reject(new Error('Sound transfer failed.'))
    })
    child.stdin.end(payload + '\n')
  })
}
