import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { changesBetween, gitState } from '../src/git-state.js'

test('report shell-created files without relisting unchanged pre-existing files', t => {
  const root = mkdtempSync(join(tmpdir(), 'codex-git-results-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  execFileSync('git', ['init', '--quiet', root])
  writeFileSync(join(root, 'existing.txt'), 'previous work')
  const before = gitState(root)
  assert(before?.has('existing.txt'))
  writeFileSync(join(root, 'created.txt'), 'new file')
  assert.deepEqual(changesBetween(before, gitState(root)), ['created.txt'])
})
