/**
 * Browser half for dsh-plugin-team-workflow.
 *
 * Registers the row configuration page for the `team-workflow-tools` row.
 * The Host settings service exposes the volatile `hitl` field under the row
 * id (`team-workflow-tools`); the page reads it from `ctx.configForms` and
 * writes through the same revision-fenced form API as the built-in pages.
 */
window.__ModuleLoader__.load({
  id: 'dsh-plugin-team-workflow',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'teamWorkflowConfig'
    const ROW_NS = 'team-workflow-tools'
    const ROW_KEY = 'dsh-plugin-team-workflow#team-workflow-tools'

    const en = {
      summary: 'HITL approval strength and Guardian pass gate',
      title: 'HITL approval strength',
      description: 'Controls whether external publish and dangerous shell commands are blocked for approval. The Guardian final-pass gate for commit/tag/push/publish remains active in every mode.',
      modeOn: 'on — always block and ask',
      modeOff: 'off — trust and pass',
      modeAuto: 'auto — pass on never, ask on ask',
      hintOn: 'Blocks external publish and dangerous commands; requires a real user approval. With approval policy never, requests are deterministically rejected.',
      hintOff: 'Passes external publish and dangerous commands without approval. Use only when the AI is fully trusted.',
      hintAuto: 'Reads the current approval policy: never passes directly; ask runs the one-shot approval flow.',
      reset: 'Reset to default',
      saved: 'Saved',
      failed: 'The Host did not accept this change',
      readOnly: 'Read-only in this deployment',
      loading: 'Loading configuration…',
      unavailable: 'This plugin is not loaded, so it cannot be configured right now.',
    }
    const zh = {
      summary: 'HITL 审批强度与 Guardian 终审门槛',
      title: 'HITL 审批强度',
      description: '控制对外发布和危险 shell 命令是否必须暂停审批。三个档位下，commit/tag/push/发布的 Guardian 终审 pass 门槛都仍然生效。',
      modeOn: 'on — 强制审批（默认）',
      modeOff: 'off — 信任放行',
      modeAuto: 'auto — never 时放行，ask 时审批',
      hintOn: '对外发布和危险命令一律硬拦截，必须由主 Agent 发起真实审批；approval policy 为 never 时会确定性拒绝，工作流可能卡住。',
      hintOff: '对外发布和危险命令直接放行，不写 pending、不审批。只适合完全信任 AI 的场景。',
      hintAuto: '读取当前 approval policy：never 直接放行；ask 走一次性审批流程。',
      reset: '恢复默认',
      saved: '已保存',
      failed: 'Host 未接受这次修改',
      readOnly: '当前部署为只读',
      loading: '正在读取配置…',
      unavailable: '该插件当前未加载，暂时无法配置。',
    }

    const styles = {
      root: { display: 'flex', flexDirection: 'column', gap: '8px', padding: '4px 0 8px' },
      head: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' },
      label: { color: 'var(--dsw-alias-label-primary)', fontSize: '13px', fontWeight: 500 },
      select: {
        width: '100%', maxWidth: '420px', padding: '6px 12px',
        border: '0.5px solid var(--dsw-alias-border-l4)', borderRadius: 'var(--dsw-radius-md)',
        background: 'var(--dsw-alias-bg-layer-3)', color: 'var(--dsw-alias-label-primary)', font: 'inherit',
      },
      hint: { margin: 0, color: 'var(--dsw-alias-label-secondary)', fontSize: '12px', lineHeight: 1.5 },
      row: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' },
      reset: {
        border: 'none', background: 'none', padding: 0,
        color: 'var(--dsw-alias-label-secondary)', cursor: 'pointer', font: 'inherit', fontSize: '12px',
      },
      status: { color: 'var(--dsw-alias-label-secondary)', fontSize: '12px' },
      error: { color: 'var(--dsw-alias-state-error-primary)', fontSize: '12px' },
    }

    return {
      inject: ['slots', 'locale', 'configForms'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'team-workflow: config locale')
        const form = ctx.configForms.get(ROW_NS)

        function ConfigPanel(props) {
          const t = props.t
          const snapshot = React.useSyncExternalStore(
            listener => form.subscribe(listener),
            () => form.getSnapshot(),
          )
          const [saving, setSaving] = React.useState(false)
          const [message, setMessage] = React.useState('')
          const selectId = React.useId()

          if (props.view === 'summary') return t('summary')
          if (snapshot.status === 'loading') return h('p', { style: styles.hint }, t('loading'))
          if (snapshot.status !== 'ready' || snapshot.value === null || typeof snapshot.value !== 'object') {
            return h('p', { style: styles.hint }, t('unavailable'))
          }
          const value = typeof snapshot.value.hitl === 'string' ? snapshot.value.hitl : 'on'
          const overridden = snapshot.user !== null && typeof snapshot.user === 'object'
            && Object.prototype.hasOwnProperty.call(snapshot.user, 'hitl')
          const disabled = !snapshot.writable || saving
          const hint = value === 'off' ? t('hintOff') : value === 'auto' ? t('hintAuto') : t('hintOn')

          const submit = async (next) => {
            setSaving(true)
            setMessage('')
            try {
              const ok = await form.set('hitl', next)
              setMessage(ok ? 'saved' : 'failed')
            } catch {
              setMessage('failed')
            } finally {
              setSaving(false)
            }
          }
          const reset = async () => {
            setSaving(true)
            setMessage('')
            try {
              const ok = await form.unset('hitl')
              setMessage(ok ? 'saved' : 'failed')
            } catch {
              setMessage('failed')
            } finally {
              setSaving(false)
            }
          }

          return h('div', { style: styles.root },
            h('div', { style: styles.head },
              h('label', { htmlFor: selectId, style: styles.label }, t('title')),
              overridden && !disabled
                ? h('button', { type: 'button', style: styles.reset, onClick: () => { void reset() } }, t('reset'))
                : null,
            ),
            h('select', {
              id: selectId, value, disabled, style: styles.select,
              'aria-busy': saving || undefined,
              onChange: event => { void submit(event.target.value) },
            },
            h('option', { value: 'on' }, t('modeOn')),
            h('option', { value: 'off' }, t('modeOff')),
            h('option', { value: 'auto' }, t('modeAuto')),
            ),
            h('p', { style: styles.hint }, hint),
            h('p', { style: styles.hint }, t('description')),
            !snapshot.writable ? h('p', { style: styles.status }, t('readOnly')) : null,
            message !== '' ? h('p', { style: message === 'failed' ? styles.error : styles.status, role: 'status' }, t(message)) : null,
          )
        }

        ctx.effect(
          () => ctx.configForms.whileServed([ROW_NS], () => ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
            name: 'plugins.row.config',
            key: ROW_KEY,
            locale: NS,
          }, ConfigPanel))),
          'team-workflow: row config page',
        )
      },
    }
  },
})
