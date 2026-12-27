import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { withFileLockSync } from '../lib/file-lock.js'

test('withFileLockSync creates an exclusive lock, releases it after the callback, and times out when held', () => {
  const workspace = mkdtempSync(join(tmpdir(), 'team-workflow-lock-test-'))
  try {
    const target = join(workspace, 'store.json')
    writeFileSync(target, '{}\n', 'utf8')
    const lockPath = `${target}.lock`
    let inside = false
    const result = withFileLockSync(target, () => {
      inside = existsSync(lockPath)
      return 42
    })
    assert.equal(result, 42)
    assert.equal(inside, true)
    assert.equal(existsSync(lockPath), false)

    writeFileSync(lockPath, 'held by another writer', 'utf8')
    assert.throws(() => withFileLockSync(target, () => 'never', { timeoutMs: 60, retryMs: 5, staleMs: 10_000 }), /timed out waiting for file lock/)
    assert.equal(existsSync(lockPath), true)
  } finally {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
