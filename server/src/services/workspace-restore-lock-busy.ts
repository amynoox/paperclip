import {
  directoryMergeLockTimeoutDiagnosticsInChain,
  type DirectoryMergeLockTimeoutDiagnostics,
} from "@paperclipai/adapter-utils/directory-merge-lock-diagnostics";

/**
 * STUDIO-0190: a run whose provider work finished but whose end-of-run file
 * copy-back (or agent-directory collection) could not take the shared
 * directory-merge lock in time. Another run held it. The failure is transient:
 * the run is retried, and generic issue recovery treats it as infrastructure.
 */
export const WORKSPACE_RESTORE_LOCK_BUSY_CODE = "workspace_restore_lock_busy";

export const WORKSPACE_RESTORE_LOCK_BUSY_EVENT = "workspace_restore_lock_busy";

/** Safe holder evidence when `error` (or its cause chain) is a lock timeout. */
export function findWorkspaceRestoreLockBusy(error: unknown): DirectoryMergeLockTimeoutDiagnostics | null {
  return directoryMergeLockTimeoutDiagnosticsInChain(error);
}
