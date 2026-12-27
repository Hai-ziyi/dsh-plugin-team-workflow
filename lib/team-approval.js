/**
 * Phase 3 HITL hard gate: external-publish and dangerous shell actions.
 *
 * Subagent Sessions have their approval policy pinned to `never` by DSH, and
 * userQuestions rejects delegated callers. The child therefore cannot prompt
 * the human itself. The tools/pre-execute hook denies the command, records a
 * one-shot pending approval for the orchestrating (root) Agent, and the root
 * must call `team_request_approval` inside its own open turn. Only an
 * `allowed-once` outcome grants that exact command, and the grant is consumed
 * by the next matching call.
 */

import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

                                                    
import { withFileLockSync } from './file-lock.js'

                                                                       
                                                                                                           

                                     
                                 
                        
 

                                 
                     
                             
                                
                                            
                           
                                
                                 
                        
                          
                         
                            
                                 
                             
                              
                               
 

                         
                     
                                             
 

function storePath(workspace        )         {
  return join(workspace, '.dsh', 'team-workflow', 'approvals.json')
}

function emptyStore()                {
  return { version: 1, actions: [] }
}

function load(workspace        )                                  {
  const path = storePath(workspace)
  if (!existsSync(path)) return { store: emptyStore()                         }
  let parsed         
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new Error(`team approval: cannot parse ${path}: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (typeof parsed !== 'object' || parsed === null || (parsed                         ).version !== 1
    || !Array.isArray((parsed                         ).actions)) {
    throw new Error(`team approval: ${path} is not a version 1 approval store`)
  }
  return { store: parsed                         }
}

                                                                     

function save(workspace        , store               )       {
  const dir = join(workspace, '.dsh', 'team-workflow')
  mkdirSync(dir, { recursive: true })
  const path = storePath(workspace)
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(temp, `${JSON.stringify(store, null, 2)}\n`, 'utf8')
  renameSync(temp, path)
}

function normalizeCommand(command        )         {
  return command.replace(/\r\n/g, '\n').trim().replace(/[ \t]+/g, ' ')
}

/** Short stable identity for exact approval matching (same root, role, tool, command). */
export function approvalFingerprint(input   
                                
                                            
                           
                          
 )         {
  return createHash('sha256')
    .update(`${input.mainSessionId}\n${input.role}\n${input.toolName}\n${normalizeCommand(input.command)}`)
    .digest('hex')
}

                                                                   

const EXTERNAL_PUBLISH_RULES                  = [
  { pattern: /\bgit(?:\.exe)?\b(?:\s+(?:-C\s+\S+|-c\s+\S+|--git-dir=\S+|--work-tree=\S+|--no-pager))*\s+push\b/i, label: 'git push' },
  { pattern: /\bgit\b(?:\s+\S+)*\s+send-email\b/i, label: 'git send-email' },
  { pattern: /\bgh\s+release\s+(?:create|upload|delete)\b/i, label: 'GitHub release' },
  { pattern: /\bgh\s+pr\s+merge\b/i, label: 'GitHub PR merge' },
  { pattern: /\b(?:npm|pnpm|yarn|bun)\b[^\r\n;|&]*\bpublish\b/i, label: 'package publish' },
  { pattern: /\b(?:docker|podman)\s+push\b/i, label: 'container push' },
  { pattern: /\b(?:twine\s+upload|cargo\s+publish|dotnet\s+nuget\s+push|mvn\s+deploy|gradle\s+publish)\b/i, label: 'package publish' },
  { pattern: /\b(?:vercel|netlify|firebase|wrangler|fly|serverless|sam)\b[^\r\n;|&]*\b(?:deploy|publish)\b/i, label: 'deployment' },
  { pattern: /\b(?:terraform|tofu)\s+(?:apply|destroy)\b/i, label: 'infrastructure apply/destroy' },
  { pattern: /\bkubectl\s+(?:apply|create|delete|patch|replace|rollout)\b/i, label: 'Kubernetes mutation' },
  { pattern: /\bhelm\s+(?:install|upgrade)\b/i, label: 'Helm deployment' },
  { pattern: /\b(?:aws\s+cloudformation\s+(?:deploy|delete-stack)|aws\s+s3\s+(?:cp|sync|rm)|gcloud\s+(?:deploy|app\s+deploy|run\s+deploy))\b/i, label: 'cloud mutation' },
  { pattern: /\b(?:scp|sftp)\b/i, label: 'remote upload' },
  { pattern: /\brsync\b[^\r\n;|&]*\s+\S+@\S*:/i, label: 'remote rsync upload' },
  { pattern: /\bssh(?:\.exe)?\s+\S+/i, label: 'remote SSH command' },
  { pattern: /\bcurl\b[^\r\n;|&]*(?:\s-(?:X|d|F|T)\s*(?:POST|PUT|PATCH|DELETE)|--data|--upload-file)/i, label: 'HTTP mutation' },
  { pattern: /\b(?:Invoke-WebRequest|Invoke-RestMethod|iwr|irm)\b[^\r\n;|&]*(?:-Method\s+(?:Post|Put|Patch|Delete)|-InFile)\b/i, label: 'HTTP mutation' },
]

const DANGEROUS_RULES                  = [
  { pattern: /\brm\s+(?:-[a-zA-Z]*r[a-zA-Z]*|--recursive)\b/i, label: 'recursive delete' },
  { pattern: /\bRemove-Item\b[^\r\n;]*(?:-Recurse|-r)\b/i, label: 'PowerShell recursive delete' },
  { pattern: /\b(?:rd|rmdir)\b[^\r\n;]*\/s\b/i, label: 'Windows recursive delete' },
  { pattern: /\bdel\b[^\r\n;]*\/s\b/i, label: 'Windows recursive delete' },
  { pattern: /\bgit\b(?:\s+(?:-C\s+\S+|-c\s+\S+|--no-pager))*\s+reset\s+--hard\b/i, label: 'git reset --hard' },
  { pattern: /\bgit\b(?:\s+(?:-C\s+\S+|-c\s+\S+|--no-pager))*\s+clean\s+-[a-zA-Z]*f/i, label: 'git clean --force' },
  { pattern: /\bgit\b[^\r\n;|&]*\b(?:checkout\s+--\s|restore\s+(?:--worktree|\.)|branch\s+-D)\b/i, label: 'discarding git changes' },
  { pattern: /\b(?:shutdown|Restart-Computer|Stop-Computer|Format-Volume|Clear-Disk|Initialize-Disk|diskpart|mkfs(?:\.\w+)?)\b/i, label: 'system/disk destructive command' },
  { pattern: /\bdd\s+if=/i, label: 'raw disk write' },
  { pattern: /\b(?:Drop\s+(?:Table|Database)|Truncate\s+Table|Delete\s+From\b)/i, label: 'destructive SQL' },
  { pattern: /\b(?:Invoke-Expression|iex)\b/i, label: 'dynamic code execution' },
  { pattern: /\bchmod\s+-R\s+777\b/i, label: 'world-writable recursive permissions' },
]

/**
 * Conservative lexical classifier. It catches common external-publish and
 * destructive shell commands; the protocol still requires the orchestrator to
 * request approval for any explicitly risky action the classifier cannot see.
 */
export function classifyShellCommand(toolName        , command        )                                 {
  if (toolName !== 'pwsh' && toolName !== 'bash') return undefined
  if (command.trim() === '') return undefined
  for (const rule of EXTERNAL_PUBLISH_RULES) {
    if (rule.pattern.test(command)) return { action: 'external-publish', label: `${rule.label}（对外发布）` }
  }
  for (const rule of DANGEROUS_RULES) {
    if (rule.pattern.test(command)) return { action: 'dangerous-operation', label: `${rule.label}（危险操作）` }
  }
  return undefined
}

/** Local VCS actions that the project AGENTS.md allows only after final Guardian pass. */
export function classifyProtectedVcsAction(toolName        , command        )                               {
  if (toolName !== 'pwsh' && toolName !== 'bash') return undefined
  const match = new RegExp(
    String.raw`\bgit(?:\.exe)?\b(?:\s+(?:-C\s+\S+|-c\s+\S+|--git-dir=\S+|--work-tree=\S+|--no-pager))*\s+(commit|tag)\b`,
    'i',
  ).exec(command)
  if (match === null) return undefined
  return match[1] .toLowerCase() === 'commit' ? 'commit' : 'tag'
}

export function readApprovalActions(workspace        )                   {
  return [...load(workspace).store.actions]
}

export function pendingApprovalActions(workspace        , mainSessionId        )                   {
  return readApprovalActions(workspace).filter(action => action.mainSessionId === mainSessionId && action.status === 'pending')
}

export function openApprovalGrants(workspace        , mainSessionId        , role                              )                   {
  return readApprovalActions(workspace).filter(action => action.mainSessionId === mainSessionId
    && action.status === 'approved'
    && (role === undefined || action.role === role))
}

/** Record or reuse the pending approval for an exact blocked operation. */
export function recordPendingApproval(workspace        , input   
                             
                                
                                            
                           
                          
                                             
                          
                            
 )                 {
  return withFileLockSync(storePath(workspace), () => {
    const { store } = load(workspace)
    const fingerprint = approvalFingerprint(input)
    const existing = store.actions.find(action => action.status === 'pending' && approvalFingerprint(action) === fingerprint)
    if (existing !== undefined) return existing
    const action                 = {
      id: `approval-${randomUUID()}`,
      workflowId: input.workflowId,
      mainSessionId: input.mainSessionId,
      role: input.role,
      toolName: input.toolName,
      callId: input.callId ?? null,
      action: input.classification.action,
      label: input.classification.label,
      command: input.command,
      reason: `团队工作流 ${input.workflowId} 的 ${input.role} 请求执行${input.classification.label}：${input.command.slice(0, 500)}`,
      createdAt: input.createdAt,
      status: 'pending',
    }
    store.actions.push(action)
    save(workspace, store)
    return action
  })
}

/** Mark a pending action as decided (approved / rejected / retryable outcome). */
export function setApprovalOutcome(workspace        , id        , outcome                                                           , at        )                 {
  return withFileLockSync(storePath(workspace), () => {
    const { store } = load(workspace)
    const index = store.actions.findIndex(action => action.id === id)
    if (index < 0) throw new Error(`team approval: unknown approval id ${id}`)
    const current = store.actions[index] 
    const next                 = {
      ...current,
      // cancelled/unavailable are retryable: the action stays pending so the
      // workflow gate cannot continue without an actual approval.
      status: outcome === 'allowed-once' ? 'approved' : outcome === 'rejected' ? 'rejected' : current.status,
      decidedAt: at,
      lastOutcome: outcome,
    }
    store.actions.splice(index, 1, next)
    save(workspace, store)
    return next
  })
}

/**
 * Match an approved one-shot grant and consume it. Matching is exact on
 * root Session, caller role, tool name and normalized command.
 */
export function consumeApprovalGrant(workspace        , input   
                                
                                            
                           
                          
                     
 )                             {
  return withFileLockSync(storePath(workspace), () => {
    const { store } = load(workspace)
    const fingerprint = approvalFingerprint(input)
    const index = store.actions.findIndex(action => action.status === 'approved' && approvalFingerprint(action) === fingerprint)
    if (index < 0) return undefined
    const current = store.actions[index] 
    const next                 = { ...current, status: 'consumed', consumedAt: input.at, lastOutcome: 'allowed-once' }
    store.actions.splice(index, 1, next)
    save(workspace, store)
    return next
  })
}


//# sourceURL=team-approval.ts