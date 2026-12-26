import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  GIT_DIFF_TOOL_NAME,
  MAX_DIFF_BYTES,
  apply,
  createGitDiffTool,
  executeGitDiff,
  normalizeGitDiffArgs,
} from '../lib/git-diff.js'

const GIT_IDENTITY = [
  '-c', 'commit.gpgsign=false',
  '-c', 'user.name=Team Workflow Test',
  '-c', 'user.email=team-workflow-test@example.invalid',
]

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

async function withRepository(fn) {
  const cwd = mkdtempSync(join(tmpdir(), 'team-workflow-diff-test-'))
  try {
    git(cwd, ['init', '-q'])
    writeFileSync(join(cwd, 'app.txt'), 'before\n')
    writeFileSync(join(cwd, 'other.txt'), 'other before\n')
    git(cwd, ['add', 'app.txt', 'other.txt'])
    git(cwd, [...GIT_IDENTITY, 'commit', '-q', '-m', 'initial'])
    writeFileSync(join(cwd, 'app.txt'), 'before\nafter\n')
    writeFileSync(join(cwd, 'other.txt'), 'other after\n')
    return await fn(cwd)
  } finally {
    const resolved = join(cwd)
    assert.ok(resolved.includes('team-workflow-diff-test-'))
    rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

test('normalizes optional raw tool arguments', () => {
  assert.deepEqual(normalizeGitDiffArgs(undefined), { mode: 'head', context: 3 })
  assert.deepEqual(normalizeGitDiffArgs({ mode: 'working', path: 'src/a.ts', context: 0 }), {
    mode: 'working',
    path: 'src/a.ts',
    context: 0,
  })
  for (const args of [
    7,
    [],
    { mode: 'index' },
    { context: 16 },
    { context: 1.5 },
    { path: '' },
    { path: 'bad\0path' },
  ]) {
    assert.throws(() => normalizeGitDiffArgs(args), TypeError)
  }
})

test('reads working, staged and HEAD-relative diffs without mutating the repository', async () => {
  await withRepository(async cwd => {
    const signal = AbortSignal.timeout(15_000)

    const working = await executeGitDiff({ mode: 'working' }, cwd, signal)
    assert.equal(working.exitCode, 0)
    assert.equal(working.truncated, false)
    assert.ok(working.diff.includes('diff --git a/app.txt b/app.txt'))
    assert.ok(working.diff.includes('+after'))
    assert.ok(working.diff.includes('other after'))
    assert.equal(working.totalBytes, Buffer.byteLength(working.diff, 'utf8'))

    const filtered = await executeGitDiff({ mode: 'working', path: 'app.txt', context: 0 }, cwd, signal)
    assert.ok(filtered.diff.includes('diff --git a/app.txt b/app.txt'))
    assert.ok(!filtered.diff.includes('other.txt'))

    git(cwd, ['add', 'app.txt'])
    const afterStaging = git(cwd, ['status', '--porcelain'])
    assert.match(afterStaging, /^M {2}app\.txt/m)
    const staged = await executeGitDiff({ mode: 'staged' }, cwd, signal)
    assert.ok(staged.diff.includes('diff --git a/app.txt b/app.txt'))
    assert.ok(!staged.diff.includes('other.txt'))

    const stagedOrWorking = await executeGitDiff({ mode: 'head' }, cwd, signal)
    assert.ok(stagedOrWorking.diff.includes('app.txt'))
    assert.ok(stagedOrWorking.diff.includes('other.txt'))
    assert.equal(git(cwd, ['status', '--porcelain']), afterStaging)
  })
})

test('returns an empty diff for a clean working tree and rejects non-repositories', async () => {
  const empty = mkdtempSync(join(tmpdir(), 'team-workflow-diff-test-'))
  try {
    await assert.rejects(
      executeGitDiff({}, empty, AbortSignal.timeout(15_000)),
      /git_diff failed/,
    )
    git(empty, ['init', '-q'])
    writeFileSync(join(empty, 'one.txt'), 'one\n')
    git(empty, ['add', 'one.txt'])
    git(empty, [...GIT_IDENTITY, 'commit', '-q', '-m', 'initial'])
    const clean = await executeGitDiff({}, empty, AbortSignal.timeout(15_000))
    assert.equal(clean.diff, '')
    assert.equal(clean.totalBytes, 0)
    assert.equal(clean.mode, 'head')
  } finally {
    assert.ok(empty.includes('team-workflow-diff-test-'))
    rmSync(empty, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('registers one scoped git_diff tool with bounded output and a canonical result', async () => {
  const registered = []
  let effectUsed = false
  const ctx = {
    tools: {
      register(tool) {
        registered.push(tool)
        return () => {}
      },
    },
    workingDirectory: { get: () => 'unused-in-this-test' },
    effect(callback) {
      effectUsed = true
      callback()
    },
  }
  apply(ctx)
  assert.equal(effectUsed, true)
  assert.equal(registered.length, 1)
  const tool = registered[0]
  assert.equal(tool.name, GIT_DIFF_TOOL_NAME)
  assert.equal(tool.name, 'git_diff')
  assert.equal(tool.output.schema.type, 'object')
  assert.ok(tool.output.schema.required.includes('diff'))
  assert.ok(MAX_DIFF_BYTES > 0)

  const renderedEmpty = tool.output.render({}, {
    mode: 'head',
    diff: '',
    truncated: false,
    totalBytes: 0,
    exitCode: 0,
  })
  assert.match(renderedEmpty[0].text, /no changes/)

  const renderedTruncated = tool.output.render({}, {
    mode: 'head',
    diff: 'a'.repeat(MAX_DIFF_BYTES),
    truncated: true,
    totalBytes: MAX_DIFF_BYTES * 2,
    exitCode: 0,
  })
  assert.match(renderedTruncated[0].text, /diff truncated/)
})

test('the tool resolves cwd from the active Agent session', async () => {
  await withRepository(async cwd => {
    const tool = createGitDiffTool({ get: session => {
      assert.deepEqual(session, { id: 'session-from-exec' })
      return cwd
    } })
    const result = await tool.execute(
      { mode: 'working', path: 'app.txt' },
      { agent: { session: { id: 'session-from-exec' } }, signal: AbortSignal.timeout(15_000) },
    )
    assert.ok(result.diff.includes('+after'))
    await assert.rejects(
      tool.execute({}, { signal: AbortSignal.timeout(15_000) }),
      /requires an active Agent session/,
    )
  })
})
