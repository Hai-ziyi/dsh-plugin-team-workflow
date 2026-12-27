import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import yaml from 'js-yaml'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

// The Loader evaluates `!!js` scalars later. Keep their source text for inspection.
const jsTag = new yaml.Type('tag:yaml.org,2002:js', {
  kind: 'scalar',
  construct: data => ({ __js: data }),
})
const patch = yaml.load(readFileSync(join(root, 'cordis.patch.yml'), 'utf8'), {
  schema: yaml.DEFAULT_SCHEMA.extend([jsTag]),
})

assert.ok(Array.isArray(patch), 'bundle patch must be a YAML list')
const inserted = patch.flatMap(entry => Array.isArray(entry.insert) ? entry.insert : [])
const byId = new Map(inserted.map(row => [row.id, row]))

const ROLE_EXPECTATIONS = {
  architect: {
    model: 'deepseek-v4-pro',
    toolRows: ['tool-fs', 'tool-fs-search'],
    fs: { read: true, readImage: false, write: true, edit: true, applyPatch: true },
    marker: 'Architect（方案架构师）',
  },
  guardian: {
    model: 'deepseek-v4-pro',
    toolRows: ['tool-fs', 'tool-fs-search', 'tool-git-diff'],
    fs: { read: true, readImage: false, write: false, edit: false, applyPatch: false },
    marker: 'Guardian（独立审查者）',
  },
  coder: {
    model: 'deepseek-v4-pro',
    toolRows: ['tool-fs', 'tool-fs-search', 'tool-bash', 'tool-pwsh'],
    fs: { read: true, readImage: false, write: true, edit: true, applyPatch: true },
    marker: 'Coder（实施工程师）',
  },
  ops: {
    model: 'deepseek-flash',
    toolRows: ['tool-fs', 'tool-fs-search', 'tool-bash', 'tool-pwsh'],
    fs: { read: true, readImage: false, write: true, edit: true, applyPatch: true },
    marker: 'Ops（发布运维）',
  },
}

function presetPlugins(role) {
  const row = byId.get(`preset-${role}`)
  assert.ok(row, `missing preset-${role} row`)
  assert.equal(row.name, '@deepseek-ai/dsh-agent-preset')
  assert.equal(row.config.id, role)
  assert.equal(typeof row.config.name, 'string')
  assert.equal(typeof row.config.description, 'string')
  assert.ok(row.config.description.length > 10)
  assert.ok(Array.isArray(row.config.plugins))
  return row.config.plugins
}

test('the bundle root and display metadata are complete', () => {
  const rootRow = byId.get('team-workflow')
  assert.deepEqual(rootRow, { id: 'team-workflow', name: manifest.name, config: {} })
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(manifest.engines.dsh, '^0.4.0-rc.1')
  assert.ok(inserted.length === 10, 'bundle root, four delegation tools, gate plugin and four preset rows')
  for (const name of ['en', 'zh']) {
    const locale = JSON.parse(readFileSync(join(root, 'locale', `${name}.json`), 'utf8'))
    assert.ok(locale.meta.title.length > 0)
    assert.ok(locale.meta.description.length > 20)
  }
  assert.equal(manifest.exports['./locale/*.json'], './locale/*.json')
  assert.equal(manifest.exports['./icon'], './icon.svg')
})

test('phase 2 mounts four distinct spawn delegation tools pinned to the four presets and models', () => {
  const expected = {
    architect: 'deepseek-v4-pro',
    guardian: 'deepseek-v4-pro',
    coder: 'deepseek-v4-pro',
    ops: 'deepseek-flash',
  }
  for (const [role, model] of Object.entries(expected)) {
    const row = byId.get(`team-${role}-tool`)
    assert.ok(row, `missing team-${role}-tool`)
    assert.equal(row.name, '@deepseek-ai/dsh-tool-subagent')
    assert.deepEqual(row.config, {
      provider: 'spawn',
      toolName: role,
      agentPreset: role,
      agentOptions: { provider: 'deepseek-official', model },
      maxDepth: 1,
    })
  }
  const gate = byId.get('team-workflow-tools')
  assert.deepEqual(gate, { id: 'team-workflow-tools', name: 'dsh-plugin-team-workflow/workflow-tools', config: { hitl: 'on' } })
  assert.equal(manifest.exports['./workflow-tools'].default, './lib/workflow-tools.js')
  const toolNames = inserted
    .filter(row => row.name === '@deepseek-ai/dsh-tool-subagent')
    .map(row => row.config.toolName)
  assert.deepEqual(toolNames, ['architect', 'guardian', 'coder', 'ops'])
  assert(enabledToolNamesAreUnique())
})

function enabledToolNamesAreUnique() {
  return new Set(inserted
    .filter(row => row.name === '@deepseek-ai/dsh-tool-subagent')
    .map(row => row.config.toolName)).size === 4
}

test('persona, model route, instructions and compaction are mounted exactly once per role', () => {
  for (const [role, expected] of Object.entries(ROLE_EXPECTATIONS)) {
    const plugins = presetPlugins(role)
    const ids = plugins.map(row => row.id)
    assert.equal(new Set(ids).size, ids.length, `${role}: duplicate child ids`)

    const persona = plugins.filter(row => row.name === '@deepseek-ai/dsh-persona')
    assert.equal(persona.length, 1, `${role}: exactly one persona`)
    const prefix = persona[0].config.prefix
    assert.equal(typeof prefix, 'string')
    assert.ok(prefix.includes(expected.marker), `${role}: persona marker`)
    assert.ok(prefix.length > 150)
    assert.ok(!prefix.includes('{{'), `${role}: persona must not contain prompt template tokens`)

    const routers = plugins.filter(row => row.name === 'dsh-plugin-team-workflow/role-router')
    assert.equal(routers.length, 1, `${role}: exactly one router`)
    assert.deepEqual(routers[0].config, {
      role,
      provider: 'deepseek-official',
      model: expected.model,
    })

    assert.equal(plugins.filter(row => row.name === '@deepseek-ai/dsh-agent-instructions').length, 1)
    assert.equal(plugins.filter(row => row.id === 'compaction').length, 1)
    const group = plugins.find(row => row.id === 'compaction')
    assert.equal(group.name, 'cordis:group')
    assert.deepEqual(group.config.map(row => row.id), ['compaction-basic', 'tool-result-pruner'])
  }
})

test('role toolsets are disjoint where intended: writer, reviewer and shell', () => {
  const prefixes = new Set()
  for (const [role, expected] of Object.entries(ROLE_EXPECTATIONS)) {
    const plugins = presetPlugins(role)
    const prefix = plugins.find(row => row.name === '@deepseek-ai/dsh-persona').config.prefix
    prefixes.add(prefix)

    const toolRows = plugins.filter(row =>
      row.id.startsWith('tool-') || row.name === 'dsh-plugin-team-workflow/git-diff')
    assert.deepEqual(toolRows.map(row => row.id), expected.toolRows, `${role}: tool rows`)

    const fs = plugins.find(row => row.id === 'tool-fs')
    assert.deepEqual(fs.config, expected.fs, `${role}: fs capabilities`)

    const hasShell = plugins.some(row => row.name === '@deepseek-ai/dsh-tool-bash' || row.name === '@deepseek-ai/dsh-tool-pwsh')
    assert.equal(hasShell, role === 'coder' || role === 'ops')

    if (hasShell) {
      const bash = plugins.find(row => row.name === '@deepseek-ai/dsh-tool-bash')
      const pwsh = plugins.find(row => row.name === '@deepseek-ai/dsh-tool-pwsh')
      assert.equal(bash.disabled.__js, "process.platform === 'win32'")
      assert.equal(pwsh.disabled.__js, "process.platform !== 'win32'")
    }

    const diff = plugins.filter(row => row.name === 'dsh-plugin-team-workflow/git-diff')
    assert.equal(diff.length, role === 'guardian' ? 1 : 0)
  }
  assert.equal(prefixes.size, 4, 'all four persona prefixes are distinct')
})

test('role personas carry their required review and release guardrails', () => {
  const pref = role => presetPlugins(role).find(row => row.name === '@deepseek-ai/dsh-persona').config.prefix

  for (const heading of ['## 1. 需求概述', '## 2. 技术选型', '## 3. 模块设计', '## 4. 任务拆分', '## 5. 验收标准']) {
    assert.ok(pref('architect').includes(heading), `Architect prompt misses ${heading}`)
  }
  assert.ok(pref('architect').includes('Guardian 的 pass'))
  assert.ok(pref('architect').includes('本轮修订摘要'))

  const guardian = pref('guardian')
  for (const token of ['"verdict"', '"issues"', '"summary"', 'blocker', 'major', 'minor', 'git_diff', '只读']) {
    assert.ok(guardian.includes(token), `Guardian prompt misses ${token}`)
  }
  const coder = pref('coder')
  for (const token of ['快路径', '最小完整', 'git commit', '不要伪造测试通过']) {
    assert.ok(coder.includes(token), `Coder prompt misses ${token}`)
  }
  const ops = pref('ops')
  for (const token of ['本地', 'git push', 'npm publish', 'pending_human_approval', '未收到批准前绝不执行', '令牌']) {
    assert.ok(ops.includes(token), `Ops prompt misses ${token}`)
  }
})

test('custom subpath exports and the icon are package artifacts', () => {
  for (const key of ['role-router', 'git-diff']) {
    assert.equal(manifest.exports[`./${key}`].default, `./lib/${key}.js`)
    assert.equal(manifest.exports[`./${key}`].types, `./lib/${key}.d.ts`)
    assert.equal(statSync(join(root, manifest.exports[`./${key}`].default)).isFile(), true)
  }
  const icon = readFileSync(join(root, 'icon.svg'), 'utf8')
  assert.ok(icon.startsWith('<svg '))
  assert.ok(icon.includes('viewBox="0 0 36 36"'))
  assert.ok(!/<(script|style|text|foreignObject|image)\b/.test(icon))
  assert.ok(Buffer.byteLength(icon, 'utf8') < 256 * 1024)
})
