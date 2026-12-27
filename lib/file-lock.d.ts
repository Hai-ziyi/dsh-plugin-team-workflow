/**
 * Small synchronous cross-process file lock for shared memory/approval stores.
 *
 * `.lock` is created atomically with O_EXCL. Waiters poll with Atomics.wait,
 * which does not burn CPU, and a lock older than `staleMs` is reclaimed so a
 * crashed writer cannot block the workspace forever. This is intentionally
 * dependency-free; the operations it protects are short synchronous
 * read-modify-write JSON updates.
 */
export interface FileLockOptions {
    readonly timeoutMs?: number;
    readonly staleMs?: number;
    readonly retryMs?: number;
}
export declare function withFileLockSync<T>(targetPath: string, fn: () => T, options?: FileLockOptions): T;
