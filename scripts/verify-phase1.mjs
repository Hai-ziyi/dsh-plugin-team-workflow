/**
 * Live Phase 1 verification against a throwaway base-only DSH profile.
 *
 * The profile name is required so this script can never boot or write into the
 * user's desktop profile. It boots the installed bundle in this process, creates
 * one real Agent per role without sending a model request, and checks:
 *   - all four presets compose without diagnostics;
 *   - each Agent's rendered persona prefix and visible tool names;
 *   - each Agent's first durable model selection and current route;
 *   - creating one role never affects the tools, persona or model of another.
 *
 * Run with the DSH Electron executable in Node mode:
 *   ELECTRON_RUN_AS_NODE=1 <dsh exe> scripts/verify-phase1.mjs <temp-profile>
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import yaml from 'js-yaml'

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const debug = process.env.TEAM_WF_VERIFY_DEBUG === '1'
const writeOut = text => writeSync(1, `${text}\n`)
const writeErr = text => writeSync(2, `${text}\n`)
const trace = text => {
  if (debug) writeErr(`[verify-phase1] ${text}`)
}
const profileName = process.argv[2]
if (typeof profileName !== 'string' || profileName.trim() === '') {
  writeErr('usage: verify-phase1.mjs <temporary-profile-name>')
  process.exit(2)
}
const installDir = process.env.DSH_INSTALL_DIR
if (typeof installDir !== 'string' || installDir === '') {
  writeErr('DSH_INSTALL_DIR is unavailable; run this script with the DSH profile environment')
  process.exit(2)
}

const roles = ['architect', 'guardian', 'coder', 'ops']
const jsTag = new yaml.Type('tag:yaml.org,2002:js', {
  kind: 'scalar',
  construct: data => ({ __js: data }),
})
const patch = yaml.load(readFileSync(join(packageRoot, 'cordis.patch.yml'), 'utf8'), {
  schema: yaml.DEFAULT_SCHEMA.extend([jsTag]),
})
const rows = patch.flatMap(entry => Array.isArray(entry.insert) ? entry.insert : [])
const declared = new Map(rows
  .filter(row => typeof row.id === 'string' && row.id.startsWith('preset-'))
  .map(row => [row.config.id, row.config]))

const personas = Object.fromEntries(roles.map(role => [
  role,
  declared.get(role).plugins.find(row => row.id === 'persona').config.prefix.trim(),
]))
const declaredRoutes = Object.fromEntries(roles.map(role => {
  const route = declared.get(role).plugins.find(row => row.id === 'role-model-route').config
  return [role, { provider: route.provider, model: route.model }]
}))
const markers = {
  architect: 'Architect（方案架构师）',
  guardian: 'Guardian（独立审查者）',
  coder: 'Coder（实施工程师）',
  ops: 'Ops（发布运维）',
}
const shell = process.platform === 'win32' ? 'pwsh' : 'bash'
const readTools = ['glob', 'grep', 'read']
const writeTools = ['apply_patch', 'edit', 'write']
const expectedTools = {
  architect: [...readTools, ...writeTools].sort(),
  guardian: [...readTools, 'git_diff'].sort(),
  coder: [...readTools, ...writeTools, shell].sort(),
  ops: [...readTools, ...writeTools, shell].sort(),
}
const expectedModels = {
  architect: { provider: 'deepseek-official', model: 'deepseek-v4-pro' },
  guardian: { provider: 'deepseek-official', model: 'deepseek-v4-pro' },
  coder: { provider: 'deepseek-official', model: 'deepseek-v4-pro' },
  ops: { provider: 'deepseek-official', model: 'deepseek-flash' },
}

let booted
let fixtureRepo
try {
  const { runProfile } = await import(pathToFileURL(join(installDir, 'lib', 'profile-boot.js')).href)
  const { loadLayeredEnv } = await import(pathToFileURL(join(installDir, '..', 'dsh-app-boot', 'lib', 'index.js')).href)
  const { scopeOf } = await import(pathToFileURL(join(installDir, '..', 'dsh-scope', 'lib', 'index.js')).href)
  assert.equal(profileName.toLowerCase() === 'desktop', false, 'refusing to run live verification in the desktop profile')

  trace(`booting profile ${profileName}`)
  booted = await runProfile({
    environment: loadLayeredEnv('dsh'),
    profile: profileName,
    patchFiles: [join(packageRoot, 'test', 'fixtures', 'base-host-tools-overlay.yml')],
    args: [],
  })
  const { ctx, shutdown } = booted
  trace('profile booted')

  const roster = await ctx.agentPresets.list()
  const rosterRows = new Map(roster.map(row => [row.id, row]))
  for (const role of roles) {
    trace(`creating ${role} agent`)
    const row = rosterRows.get(role)
    assert.ok(row, `missing preset ${role}`)
    assert.equal(row.broken, undefined, `preset ${role} is broken: ${row.broken}`)
    assert.equal(typeof row.name, 'string')
    assert.equal(typeof row.description, 'string')
  }

  fixtureRepo = mkdtempSync(join(tmpdir(), 'team-workflow-phase1-live-'))
  execFileSync('git', ['init', '-q'], { cwd: fixtureRepo, encoding: 'utf8' })
  writeFileSync(join(fixtureRepo, 'probe.txt'), 'before\n')
  execFileSync('git', ['add', 'probe.txt'], { cwd: fixtureRepo, encoding: 'utf8' })
  execFileSync('git', [
    '-c', 'commit.gpgsign=false',
    '-c', 'user.name=Team Workflow Verification',
    '-c', 'user.email=team-workflow-verify@example.invalid',
    'commit', '-q', '-m', 'initial',
  ], { cwd: fixtureRepo, encoding: 'utf8' })
  writeFileSync(join(fixtureRepo, 'probe.txt'), 'before\nafter-live-verification\n')

  const summary = []
  for (const role of roles) {
    const sessionId = `session-team-workflow-${role}-${randomUUID()}`
    const handle = await ctx.agents.create({
      sessionId,
      meta: { cwd: fixtureRepo, agentPreset: role },
      // Deliberately start every Agent on the cheaper model. The preset route
      // must be recorded by the router before the first prompt is consumed.
      agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
      setup: async agentCtx => {
        await ctx.agentPresets.mount(agentCtx, role)
      },
    })
    try {
      const agent = handle.agent
      const scope = scopeOf(agent.ctx)
      const tools = ctx.tools.getAll(scope).map(tool => tool.name).sort()
      const assembly = await ctx.systemPrompt.assemble({ session: agent.session, scope })
      const assemblyTools = assembly.tools.map(tool => tool.name).sort()
      const persona = assembly.sections.find(section => section.name === 'deployment:persona-prefix')
      assert.ok(persona, `${role}: persona prefix section missing`)
      assert.equal(persona.order, 0, `${role}: persona must render at prompt section 0`)
      assert.equal(persona.text.trim(), personas[role], `${role}: rendered persona differs from the preset declaration`)
      assert.ok(persona.text.includes(markers[role]), `${role}: persona marker missing`)
      assert.deepEqual(tools, expectedTools[role], `${role}: visible tool set`)
      assert.deepEqual(assemblyTools, expectedTools[role], `${role}: assembled tool declarations`)

      const selectionEvents = (await agent.session.readEvents())
        .filter(event => event.type === 'model/selection')
        .map(event => event.data)
      const expected = expectedModels[role]
      assert.deepEqual(declaredRoutes[role], expected, `${role}: declared route differs from verification expectation`)
      assert.deepEqual(agent.model.current(), expected, `${role}: current model route`)
      assert.ok(selectionEvents.length >= 1, `${role}: no durable model/selection event was recorded`)
      assert.deepEqual(selectionEvents.at(-1), expected, `${role}: last durable model/selection`)
      assert.equal(ctx.agentPresets.composedPreset(agent.ctx), role, `${role}: composed preset binding`)

      let liveGitDiff
      if (role === 'guardian') {
        const batch = await ctx.tools.execute({
          calls: [{
            type: 'tool-call',
            id: 'call-team-workflow-live-diff',
            name: 'git_diff',
            arguments: JSON.stringify({ mode: 'working', path: 'probe.txt' }),
          }],
          agent,
          signal: AbortSignal.timeout(15_000),
        })
        assert.equal(batch.results.length, 1, 'git_diff live call did not settle')
        const result = batch.results[0].result
        assert.equal(result.isError, false, JSON.stringify(result.error ?? result))
        assert.ok(result.value?.diff?.includes('+after-live-verification'), 'git_diff live output missed the fixture change')
        assert.equal(result.value?.truncated, false)
        assert.match(result.content.map(block => block.type === 'text' ? block.text : '').join(''), /git diff \(mode=working\)/)
        liveGitDiff = {
          via: 'ctx.tools.execute → preset-scoped tool registry → git_diff',
          isError: result.isError,
          exitCode: result.value?.exitCode,
          containsFixtureChange: true,
          readOnlyCheck: execFileSync('git', ['status', '--porcelain'], { cwd: fixtureRepo, encoding: 'utf8' }).trim(),
        }
        assert.equal(liveGitDiff.readOnlyCheck, 'M probe.txt')
      }

      summary.push({
        role,
        presetName: rosterRows.get(role).name,
        model: expected,
        modelSelectionRecorded: selectionEvents.length,
        personaSection: { name: persona.name, order: persona.order, characters: persona.text.length },
        tools,
        composedPreset: ctx.agentPresets.composedPreset(agent.ctx),
        ...(liveGitDiff === undefined ? {} : { liveGitDiff }),
        testSessionId: sessionId,
      })
    } finally {
      await handle.dispose()
    }
  }

  trace('all role agents created and disposed')
  // Read the roster again after creating and disposing every role. A broken
  // child contribution or a cross-preset leak would surface here.
  const after = await ctx.agentPresets.list()
  for (const role of roles) {
    assert.equal(after.find(row => row.id === role)?.broken, undefined, `${role}: broken after agent creation`)
  }
  writeOut(JSON.stringify({
    ok: true,
    phase: 1,
    profile: profileName,
    presetCount: roster.filter(row => roles.includes(row.id)).length,
    roles: summary,
  }, null, 2))

  trace('shutting down')
  await shutdown.shutdown(0)
  trace('shutdown done')
  if (fixtureRepo !== undefined) {
    try {
      rmSync(fixtureRepo, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
      fixtureRepo = undefined
    } catch (error) {
      writeErr(`[verify-phase1] note: temporary git fixture remains at ${fixtureRepo}: ${error.message}`)
    }
  }
  process.exit(0)
} catch (error) {
  writeErr(error instanceof Error ? error.stack ?? error.message : String(error))
  if (fixtureRepo !== undefined) {
    try {
      rmSync(fixtureRepo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    } catch {
      // The verification failure remains primary; the OS temp directory can be reclaimed later.
    }
  }
  if (booted !== undefined) {
    try {
      await booted.shutdown.shutdown(1)
    } catch {
      // Preserve the verification failure as the primary diagnostic.
    }
  }
  process.exit(1)
}
