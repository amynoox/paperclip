import { lstat, mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { projectWorkspaces, type Db } from "@paperclipai/db";
import type { ExecutionWorkspace } from "@paperclipai/shared";
import { and, eq } from "drizzle-orm";
import { parseObject } from "../adapters/utils.js";
import { resolveManagedProjectWorkspaceDir, resolvePaperclipInstanceRoot } from "../home-paths.js";

/**
 * STUDIO-0161: a project whose every workspace is a remote-managed placeholder
 * (no local path, no repository) has no local files to offer. Its managed base
 * is an empty directory, never a Git checkout, so an isolated task there cannot
 * get a worktree. Any configured path or repository, or a Git checkout placed
 * in the managed base, keeps the regular preparation and its failures.
 */
export async function isSourcelessRemoteManagedProject(db: Db, input: {
  companyId: string;
  projectWorkspaceId: string;
}): Promise<boolean> {
  const [selected] = await db.select({ projectId: projectWorkspaces.projectId }).from(projectWorkspaces)
    .where(and(eq(projectWorkspaces.id, input.projectWorkspaceId), eq(projectWorkspaces.companyId, input.companyId)));
  if (!selected?.projectId) return false;
  const rows = await db.select({ sourceType: projectWorkspaces.sourceType, cwd: projectWorkspaces.cwd, repoUrl: projectWorkspaces.repoUrl })
    .from(projectWorkspaces)
    .where(and(eq(projectWorkspaces.companyId, input.companyId), eq(projectWorkspaces.projectId, selected.projectId)));
  if (rows.length === 0 || rows.some((row) => row.sourceType !== "remote_managed" || Boolean(row.cwd?.trim()) || Boolean(row.repoUrl?.trim()))) {
    return false;
  }
  const base = resolveManagedProjectWorkspaceDir({ companyId: input.companyId, projectId: selected.projectId });
  // Only a confirmed absence counts; an unreadable base keeps the regular path.
  return lstat(path.join(base, ".git")).then(() => false, (error: NodeJS.ErrnoException) => error.code === "ENOENT");
}

export function hasExplicitWorkspaceStrategy(workspaceStrategies: unknown[]): boolean {
  return workspaceStrategies.some((value) => Object.keys(parseObject(value)).length > 0);
}

/** A repository-free task needs isolation, but has no Git base. */
export function shouldUseIsolatedTaskDirectory(input: {
  trustPreset: string;
  environmentDriver: string | null;
  mode: string;
  hasProjectWorkspace: boolean;
  projectWorkspaceId: string | null;
  hasSelectedExecutionWorkspace?: boolean;
  workspaceStrategies: unknown[];
}): boolean {
  const supportedEnvironment = input.trustPreset === "low_trust_review"
    ? input.environmentDriver === "sandbox"
    : input.trustPreset === "standard" &&
      !input.hasSelectedExecutionWorkspace &&
      (input.environmentDriver === "local" ||
        input.environmentDriver === "sandbox" ||
        input.environmentDriver === "plugin" ||
        input.environmentDriver === null);
  return supportedEnvironment
    && input.mode === "isolated_workspace"
    && !input.hasProjectWorkspace
    && !input.projectWorkspaceId
    // Never discard an explicit repository/branch requirement or setup hook.
    && !hasExplicitWorkspaceStrategy(input.workspaceStrategies);
}

/** Stable across turns, separate from project roots and shared agent homes. */
export async function materializeIsolatedTaskDirectory(input: {
  companyId: string;
  issueId: string;
  attemptId?: string;
  /** Validate retained files in place; never recreate a missing directory. */
  reuseCwd?: string;
}): Promise<string> {
  // Files belong to the task, so reassignment preserves the same workspace.
  let identities = [input.companyId, input.issueId, ...(input.attemptId ? [input.attemptId] : [])];
  if (identities.some((value) => !/^[a-zA-Z0-9_-]+$/.test(value))) {
    throw new Error("Invalid isolated task workspace identity");
  }
  const root = resolvePaperclipInstanceRoot();
  if (!input.reuseCwd) await mkdir(root, { recursive: true });
  let cwd = await realpath(root);
  let namespace = input.attemptId ? "isolated-workspace-attempts" : "isolated-workspaces";
  if (input.reuseCwd) {
    const segments = path.relative(cwd, input.reuseCwd).split(path.sep);
    if (input.attemptId || path.resolve(input.reuseCwd) !== input.reuseCwd ||
        segments[1] !== input.companyId || segments[2] !== input.issueId ||
        !((segments[0] === "isolated-workspaces" && segments.length === 3) ||
          (segments[0] === "isolated-workspace-attempts" && segments.length === 4 && /^[a-zA-Z0-9_-]+$/.test(segments[3])))) {
      throw new Error("Isolated task workspace path is not this task's directory");
    }
    namespace = segments[0];
    identities = segments.slice(1);
  }
  // A retry is a sibling namespace, never a descendant of the retained root.
  // An old copyback operation must not be able to overwrite its replacement.
  for (const segment of [namespace, ...identities]) {
    cwd = path.join(cwd, segment);
    if (!input.reuseCwd) await mkdir(cwd, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    const stat = await lstat(cwd);
    if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(cwd) !== cwd) {
      throw new Error("Isolated task workspace path is not a private directory");
    }
  }
  return cwd;
}

export async function isBoundIsolatedTaskDirectory(input: {
  companyId: string; issueId: string; workspaceId: string | null;
  workspace: Pick<ExecutionWorkspace, "id" | "companyId" | "sourceIssueId" | "status" | "mode" | "strategyType" | "providerType" | "cwd" | "repoUrl" | "branchName"> | null;
}): Promise<boolean> {
  const workspace = input.workspace;
  if (!workspace || workspace.id !== input.workspaceId || workspace.companyId !== input.companyId ||
      workspace.sourceIssueId !== input.issueId || workspace.status !== "active" ||
      workspace.mode !== "isolated_workspace" || workspace.strategyType !== "project_primary" ||
      workspace.providerType !== "local_fs" || !workspace.cwd || workspace.repoUrl || workspace.branchName) return false;
  try {
    await materializeIsolatedTaskDirectory({ companyId: input.companyId, issueId: input.issueId, reuseCwd: workspace.cwd });
    return true;
  } catch {
    return false;
  }
}
