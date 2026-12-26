/**
 * Guardian-only read-only Git diff tool.
 *
 * DSH ships file read/search tools but no dedicated Git diff surface. This
 * preset-local tool fills that gap for Guardian without adding a write-capable
 * shell to its toolset. It invokes Git directly with a fixed argument allowlist,
 * no shell, no external diff driver and no color or pager.
 */
export type GitDiffMode = 'head' | 'working' | 'staged';
export interface GitDiffArgs {
    readonly mode?: GitDiffMode;
    readonly path?: string;
    readonly context?: number;
}
export interface GitDiffResult {
    readonly mode: GitDiffMode;
    readonly diff: string;
    readonly truncated: boolean;
    readonly totalBytes: number;
    readonly exitCode: number;
}
interface WorkingDirectoryService {
    get(session: unknown): string;
}
interface ToolExec {
    readonly signal: AbortSignal;
    readonly agent?: {
        readonly session: unknown;
    };
}
interface ToolDefinition {
    readonly name: string;
    readonly description: string;
    readonly parameters: Record<string, unknown>;
    readonly output: {
        readonly schema: Record<string, unknown>;
        render(args: unknown, value: unknown): Array<{
            readonly type: 'text';
            readonly text: string;
        }>;
    };
    execute(args: unknown, exec: ToolExec): Promise<GitDiffResult>;
}
interface GitDiffContext {
    readonly tools: {
        register(tool: ToolDefinition): () => void;
    };
    readonly workingDirectory: WorkingDirectoryService;
    effect(callback: () => (() => void) | void): unknown;
}
/** Cordis plugin name for the Guardian diff tool. */
export declare const name = "team-workflow-git-diff";
/** Services required by the tool's registration and cwd lookup. */
export declare const inject: readonly ["tools", "workingDirectory"];
/** Model-facing tool name. */
export declare const GIT_DIFF_TOOL_NAME = "git_diff";
/** Longest diff text returned to the model; the full byte count is still reported. */
export declare const MAX_DIFF_BYTES = 200000;
/** Validate raw model-supplied arguments (raw JSON-Schema tools own this check). */
export declare function normalizeGitDiffArgs(args: unknown): Required<Pick<GitDiffArgs, 'mode' | 'context'>> & Pick<GitDiffArgs, 'path'>;
/**
 * Run a bounded, read-only Git diff in one workspace directory.
 * @param args raw tool arguments.
 * @param cwd working directory whose repository is inspected.
 * @param signal cancellation signal forwarded to the Git child process.
 */
export declare function executeGitDiff(args: unknown, cwd: string, signal: AbortSignal): Promise<GitDiffResult>;
/** Build the tool definition, separate from registration for unit tests. */
export declare function createGitDiffTool(workingDirectory: WorkingDirectoryService): ToolDefinition;
/** Register the read-only diff tool inside the current preset scope. */
export declare function apply(ctx: GitDiffContext): void;
export {};
