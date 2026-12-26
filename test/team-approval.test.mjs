import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  approvalFingerprint,
  classifyProtectedVcsAction,
  classifyShellCommand,
  consumeApprovalGrant,
  openApprovalGrants,
  pendingApprovalActions,
  readApprovalActions,
  recordPendingApproval,
  setApprovalOutcome,
} from '../lib/team-approval.js'

const NOW = '2026-12-26T14:10:00.000Z'
const LATER = '2026-12-26T14:11:00.000Z'
const CLASSIFICATION = { action: 'external-publish', label: 'git push（对外发布）' }

test('classifier catches external publish and dangerous commands but leaves ordinary reads alone', () => {
  assert.equal(classifyShellCommand('pwsh', 'git status')?.action ?? null, null)
  assert.equal(classifyShellCommand('pwsh', 'Get-Content README.md')?.action ?? null, null)
  assert.equal(classifyShellCommand('pwsh', 'curl https://example.com/docs')?.action ?? null, null)
  assert.equal(classifyShellCommand('write', 'git push')?.action ?? null, null)
  for (const command of [
    'git push origin main',
    'git -C repo push --tags',
    'npm publish --access public',
    'pnpm publish',
    'docker push registry/app:1',
    'terraform apply -auto-approve',
    'kubectl apply -f release.yaml',
    'gh release create v1.0.0',
    'curl -X POST https://api.example.com/release',
    'Invoke-RestMethod -Method Post -Uri https://example.com/hook',
  ]) {
    assert.equal(classifyShellCommand('pwsh', command).action, 'external-publish', command)
  }
  for (const command of [
    'rm -rf build',
    'Remove-Item -Recurse -Force dist',
    'git reset --hard HEAD~1',
    'git clean -fd',
    'DROP TABLE accounts;',
    'Invoke-Expression $payload',
    'shutdown /s /t 0',
  ]) {
    assert.equal(classifyShellCommand('pwsh', command).action, 'dangerous-operation', command)
  }
})

test('protected VCS classifier identifies commit/tag only when a git command is present', () => {
  assert.equal(classifyProtectedVcsAction('pwsh', 'git commit -m "done"'), 'commit')
  assert.equal(classifyProtectedVcsAction('bash', 'git -C repo tag v1.2.3'), 'tag')
  assert.equal(classifyProtectedVcsAction('pwsh', 'git status'), undefined)
  assert.equal(classifyProtectedVcsAction('write', 'git commit -m x'), undefined)
})

test('pending approvals dedupe by exact command and one allowed-once grant is consumed only for the matching caller', () => {
  const workspace = mkdtempSync(join(tmpdir(), 'team-workflow-approval-test-'))
  try {
    const input = {
      workflowId: 'tw-approval',
      mainSessionId: 'main-approval',
      role: 'ops',
      toolName: 'pwsh',
      callId: 'call-1',
      classification: CLASSIFICATION,
      command: 'git push origin main',
      createdAt: NOW,
    }
    const first = recordPendingApproval(workspace, input)
    const second = recordPendingApproval(workspace, { ...input, createdAt: LATER, callId: 'call-2' })
    assert.equal(second.id, first.id)
    assert.equal(pendingApprovalActions(workspace, 'main-approval').length, 1)
    assert.equal(first.status, 'pending')
    assert.equal(first.toolName, 'pwsh')

    setApprovalOutcome(workspace, first.id, 'cancelled', LATER)
    assert.equal(pendingApprovalActions(workspace, 'main-approval').length, 1, 'retryable outcome stays pending')
    setApprovalOutcome(workspace, first.id, 'unavailable', LATER)
    assert.equal(pendingApprovalActions(workspace, 'main-approval').length, 1)
    setApprovalOutcome(workspace, first.id, 'allowed-once', LATER)
    assert.equal(pendingApprovalActions(workspace, 'main-approval').length, 0)
    assert.equal(openApprovalGrants(workspace, 'main-approval').length, 1)

    // Wrong role, command or tool cannot consume the grant.
    assert.equal(consumeApprovalGrant(workspace, { ...input, role: 'coder', at: LATER }), undefined)
    assert.equal(consumeApprovalGrant(workspace, { ...input, command: 'git push --force origin main', at: LATER }), undefined)
    assert.equal(consumeApprovalGrant(workspace, { ...input, toolName: 'bash', at: LATER }), undefined)
    const consumed = consumeApprovalGrant(workspace, { ...input, at: LATER })
    assert.ok(consumed)
    assert.equal(consumed.status, 'consumed')
    assert.equal(consumed.consumedAt, LATER)
    assert.equal(consumeApprovalGrant(workspace, { ...input, at: LATER }), undefined, 'grant is one-shot')
    assert.equal(readApprovalActions(workspace).at(-1).status, 'consumed')
  } finally {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('rejected approval is terminal for that action; fingerprints include root, role, tool and normalized command', () => {
  const workspace = mkdtempSync(join(tmpdir(), 'team-workflow-approval-test-'))
  try {
    const base = {
      workflowId: 'tw-approval',
      mainSessionId: 'main-approval',
      role: 'ops',
      toolName: 'bash',
      classification: CLASSIFICATION,
      command: 'git push origin main',
      createdAt: NOW,
    }
    assert.equal(
      approvalFingerprint(base),
      approvalFingerprint({ ...base, command: '  git   push origin main\n' }),
    )
    assert.notEqual(approvalFingerprint(base), approvalFingerprint({ ...base, role: 'coder' }))
    assert.notEqual(approvalFingerprint(base), approvalFingerprint({ ...base, mainSessionId: 'other-main' }))
    const action = recordPendingApproval(workspace, base)
    const rejected = setApprovalOutcome(workspace, action.id, 'rejected', LATER)
    assert.equal(rejected.status, 'rejected')
    assert.equal(pendingApprovalActions(workspace, 'main-approval').length, 0)
    assert.equal(openApprovalGrants(workspace, 'main-approval').length, 0)
    assert.equal(consumeApprovalGrant(workspace, { ...base, at: LATER }), undefined)
  } finally {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
