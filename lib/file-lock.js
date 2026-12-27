/**
 * Small synchronous cross-process file lock for shared memory/approval stores.
 *
 * `.lock` is created atomically with O_EXCL. Waiters poll with Atomics.wait,
 * which does not burn CPU, and a lock older than `staleMs` is reclaimed so a
 * crashed writer cannot block the workspace forever. This is intentionally
 * dependency-free; the operations it protects are short synchronous
 * read-modify-write JSON updates.
 */

import { closeSync, mkdirSync, openSync, statSync, unlinkSync, writeSync } from 'node:fs'
import { dirname } from 'node:path'

const sleeper = new Int32Array(new SharedArrayBuffer(4))

function sleepSync(ms        )       {
  Atomics.wait(sleeper, 0, 0, ms)
}

                                  
                             
                           
                           
 

export function withFileLockSync   (targetPath        , fn         , options                  = {})    {
  const lockPath = `${targetPath}.lock`
  const timeoutMs = options.timeoutMs ?? 15_000
  const staleMs = options.staleMs ?? 30_000
  const retryMs = options.retryMs ?? 15
  mkdirSync(dirname(lockPath), { recursive: true })
  const deadline = Date.now() + timeoutMs
  let fd                    
  for (;;) {
    try {
      fd = openSync(lockPath, 'wx')
      try {
        writeSync(fd, `${process.pid} ${new Date().toISOString()}\n`)
      } catch {
        // The exclusive create is the lock; metadata is diagnostic only.
      }
      break
    } catch (error) {
      if ((error                         ).code !== 'EEXIST') throw error
      try {
        const stat = statSync(lockPath)
        if (Date.now() - stat.mtimeMs > staleMs) {
          unlinkSync(lockPath)
          continue
        }
      } catch (statError) {
        if ((statError                         ).code === 'ENOENT') continue
        throw statError
      }
      if (Date.now() >= deadline) {
        throw new Error(`team workflow: timed out waiting for file lock ${lockPath}`)
      }
      sleepSync(retryMs)
    }
  }
  try {
    return fn()
  } finally {
    try {
      if (fd !== undefined) closeSync(fd)
    } catch {
      // Best-effort close; the lock file cleanup below still runs.
    }
    try {
      unlinkSync(lockPath)
    } catch {
      // A stale-lock reclaimer may already have removed it.
    }
  }
}


//# sourceURL=file-lock.ts