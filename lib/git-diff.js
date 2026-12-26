/**
 * Guardian-only read-only Git diff tool.
 *
 * DSH ships file read/search tools but no dedicated Git diff surface. This
 * preset-local tool fills that gap for Guardian without adding a write-capable
 * shell to its toolset. It invokes Git directly with a fixed argument allowlist,
 * no shell, no external diff driver and no color or pager.
 */

import { execFile } from 'node:child_process'

                                                       

                              
                             
                        
                           
 

                                
                            
                       
                             
                             
                           
 

                                   
                               
 

                    
                              
                                                
 

                          
                       
                              
                                              
                    
                                            
                                                                                                  
   
                                                                
 

                          
                                                                
                                                    
                                                      
 

/** Cordis plugin name for the Guardian diff tool. */
export const name = 'team-workflow-git-diff'

/** Services required by the tool's registration and cwd lookup. */
export const inject = ['tools', 'workingDirectory']         

/** Model-facing tool name. */
export const GIT_DIFF_TOOL_NAME = 'git_diff'

/** Longest diff text returned to the model; the full byte count is still reported. */
export const MAX_DIFF_BYTES = 200_000

const MAX_GIT_OUTPUT_BYTES = 8 * 1024 * 1024

const PARAMETERS                          = {
  type: 'object',
  additionalProperties: false,
  properties: {
    mode: {
      type: 'string',
      enum: ['head', 'working', 'staged'],
      description: 'Which uncommitted changes to inspect. head shows both staged and unstaged changes against HEAD (default). working shows unstaged changes only. staged shows changes already in the index.',
    },
    path: {
      type: 'string',
      description: 'Optional workspace-relative file or directory pathspec used to limit the diff.',
    },
    context: {
      type: 'integer',
      description: 'Number of unchanged context lines around each hunk (0-15, default 3).',
    },
  },
}

const OUTPUT_SCHEMA                          = {
  type: 'object',
  additionalProperties: false,
  properties: {
    mode: { type: 'string', enum: ['head', 'working', 'staged'] },
    diff: { type: 'string' },
    truncated: { type: 'boolean' },
    totalBytes: { type: 'integer' },
    exitCode: { type: 'integer' },
  },
  required: ['mode', 'diff', 'truncated', 'totalBytes', 'exitCode'],
}

/** Validate raw model-supplied arguments (raw JSON-Schema tools own this check). */
export function normalizeGitDiffArgs(args         )                                                                              {
  if (args === undefined || args === null) {
    return { mode: 'head', context: 3 }
  }
  if (typeof args !== 'object' || Array.isArray(args)) {
    throw new TypeError('git_diff: arguments must be an object')
  }
  const raw = args                           
  const mode = raw.mode === undefined ? 'head' : raw.mode
  if (mode !== 'head' && mode !== 'working' && mode !== 'staged') {
    throw new TypeError('git_diff: mode must be head, working or staged')
  }
  const context = raw.context === undefined ? 3 : raw.context
  if (typeof context !== 'number' || !Number.isInteger(context) || context < 0 || context > 15) {
    throw new TypeError('git_diff: context must be an integer from 0 through 15')
  }
  if (raw.path !== undefined) {
    if (typeof raw.path !== 'string' || raw.path.trim() === '' || raw.path.includes('\0')) {
      throw new TypeError('git_diff: path must be a non-empty string without NUL characters')
    }
  }
  return {
    mode,
    context,
    ...(raw.path === undefined ? {} : { path: raw.path }),
  }
}

function truncateUtf8(text        , maxBytes        )                                                                                      {
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= maxBytes) {
    return { text, truncated: false, totalBytes: bytes.length }
  }
  let end = maxBytes
  // Never cut a multi-byte UTF-8 sequence in half.
  while (end > 0 && (bytes[end]  & 0b1100_0000) === 0b1000_0000) end--
  return {
    text: bytes.subarray(0, end).toString('utf8'),
    truncated: true,
    totalBytes: bytes.length,
  }
}

function runGit(args                   , cwd        , signal             )                  {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      [...args],
      {
        cwd,
        signal,
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: MAX_GIT_OUTPUT_BYTES,
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve(String(stdout))
          return
        }
        if (signal.aborted || error.name === 'AbortError') {
          reject(signal.reason ?? error)
          return
        }
        const detail = String(stderr || stdout || error.message).trim()
        reject(new Error(`git_diff failed: ${detail}`))
      },
    )
  })
}

/**
 * Run a bounded, read-only Git diff in one workspace directory.
 * @param args raw tool arguments.
 * @param cwd working directory whose repository is inspected.
 * @param signal cancellation signal forwarded to the Git child process.
 */
export async function executeGitDiff(args         , cwd        , signal             )                         {
  const normalized = normalizeGitDiffArgs(args)
  const gitArgs = [
    '--no-pager',
    'diff',
    '--no-color',
    '--no-ext-diff',
    `--unified=${normalized.context}`,
  ]
  if (normalized.mode === 'head') gitArgs.push('HEAD')
  else if (normalized.mode === 'staged') gitArgs.push('--cached')
  if (normalized.path !== undefined) gitArgs.push('--', normalized.path)

  const stdout = await runGit(gitArgs, cwd, signal)
  const limited = truncateUtf8(stdout, MAX_DIFF_BYTES)
  return {
    mode: normalized.mode,
    diff: limited.text,
    truncated: limited.truncated,
    totalBytes: limited.totalBytes,
    exitCode: 0,
  }
}

/** Build the tool definition, separate from registration for unit tests. */
export function createGitDiffTool(workingDirectory                         )                 {
  return {
    name: GIT_DIFF_TOOL_NAME,
    description: 'Read-only git diff of uncommitted workspace changes for Guardian review. Use mode "head" (default) to see all staged and unstaged changes against HEAD, "working" for unstaged changes only, or "staged" for index changes. The tool never changes files or repository state.',
    parameters: PARAMETERS,
    output: {
      schema: OUTPUT_SCHEMA,
      render(_args, value) {
        const result = value                 
        const header = `git diff (mode=${result.mode})`
        const truncation = result.truncated
          ? `\n[diff truncated: showing first ${MAX_DIFF_BYTES} of ${result.totalBytes} bytes; narrow the diff with path or inspect files directly]`
          : ''
        if (result.diff.trim() === '') return [{ type: 'text', text: `${header}\n(no changes in this diff scope)${truncation}` }]
        return [{ type: 'text', text: `${header}\n${result.diff.replace(/\s+$/, '')}${truncation}` }]
      },
    },
    async execute(args, exec) {
      if (exec.agent === undefined) throw new Error('git_diff requires an active Agent session')
      const cwd = workingDirectory.get(exec.agent.session)
      if (typeof cwd !== 'string' || cwd === '') throw new Error('git_diff could not resolve the session working directory')
      return executeGitDiff(args, cwd, exec.signal)
    },
  }
}

/** Register the read-only diff tool inside the current preset scope. */
export function apply(ctx                )       {
  ctx.effect(() => ctx.tools.register(createGitDiffTool(ctx.workingDirectory)))
}


//# sourceURL=git-diff.ts