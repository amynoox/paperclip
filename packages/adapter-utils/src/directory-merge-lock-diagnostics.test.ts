import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { directoryMergeLockTimeoutDiagnosticsFor, directoryMergeLockTimeoutDiagnosticsInChain } from "./directory-merge-lock-diagnostics.js";
import { withDirectoryMergeLock, WORKSPACE_RESTORE_LOCK_TIMEOUT_CODE } from "./workspace-restore-merge.js";

describe("directoryMergeLockTimeoutDiagnosticsFor", () => {
  const cleanupDirs: string[] = [];

  afterEach(async () => {
    vi.unstubAllEnvs();
    while (cleanupDirs.length > 0) await rm(cleanupDirs.pop()!, { recursive: true, force: true });
  });

  it("reduces a real lock timeout to allowlisted holder diagnostics without its path or process id", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-lock-report-"));
    cleanupDirs.push(rootDir);
    vi.stubEnv("PAPERCLIP_HOME", path.join(rootDir, "home"));
    vi.stubEnv("PAPERCLIP_INSTANCE_ID", "test-instance");
    const targetDir = path.join(rootDir, "target");
    await mkdir(targetDir);
    const contender = vi.fn();
    let caught: unknown;
    await withDirectoryMergeLock(targetDir, async () => {
      caught = await withDirectoryMergeLock(targetDir, contender, process.env, "agent_directory_collect", 0).catch((error: unknown) => error);
    });
    expect(contender).not.toHaveBeenCalled();
    const diagnostics = directoryMergeLockTimeoutDiagnosticsFor(caught);
    expect(diagnostics).toEqual({
      operation: "agent_directory_collect", ownerState: "alive", knownLocalHolder: true,
      ownerSameProcess: true, ownerPredatesProcess: false, ownerAgeMs: expect.any(Number), waitMs: expect.any(Number),
    });
    expect(JSON.stringify(diagnostics)).not.toContain(rootDir);
    expect(JSON.stringify(diagnostics)).not.toContain(String(process.pid));
  });

  it("omits invalid values and ignores other errors", () => {
    expect(directoryMergeLockTimeoutDiagnosticsFor(Object.assign(new Error("Timed out waiting for workspace restore lock at /private"), {
      code: WORKSPACE_RESTORE_LOCK_TIMEOUT_CODE,
      workspaceRestoreLock: { operation: "/private/path", ownerState: "reclaimed", ownerSameProcess: "yes", ownerAgeMs: -1, waitMs: 1.5, pid: 4242 },
    }))).toEqual({});
    expect(directoryMergeLockTimeoutDiagnosticsFor(new Error("Timed out waiting for workspace restore lock at /private"))).toBeNull();
    expect(directoryMergeLockTimeoutDiagnosticsFor(null)).toBeNull();
  });

  // STUDIO-0190
  it("reports the holder's recorded operation", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-lock-holder-"));
    cleanupDirs.push(rootDir);
    vi.stubEnv("PAPERCLIP_HOME", path.join(rootDir, "home"));
    vi.stubEnv("PAPERCLIP_INSTANCE_ID", "test-instance");
    const targetDir = path.join(rootDir, "target");
    await mkdir(targetDir);
    let caught: unknown;
    await withDirectoryMergeLock(targetDir, async () => {
      caught = await withDirectoryMergeLock(targetDir, vi.fn(), process.env, "agent_directory_prepare", 0).catch((error: unknown) => error);
    }, process.env, "workspace_merge");
    expect(directoryMergeLockTimeoutDiagnosticsFor(caught)).toMatchObject({ operation: "agent_directory_prepare", holderOperation: "workspace_merge" });
    expect(directoryMergeLockTimeoutDiagnosticsFor(Object.assign(new Error("x"), {
      code: WORKSPACE_RESTORE_LOCK_TIMEOUT_CODE, workspaceRestoreLock: { holderOperation: "/private/path" },
    }))).toEqual({});
  });

  it("finds a lock timeout wrapped in a bounded cause chain", () => {
    const timeout = Object.assign(new Error("Timed out waiting for workspace restore lock at /private"), {
      code: WORKSPACE_RESTORE_LOCK_TIMEOUT_CODE,
      workspaceRestoreLock: { operation: "agent_directory_collect", holderOperation: "workspace_merge", ownerState: "alive", waitMs: 600_000 },
    });
    const wrapped = new Error("Failed to restore workspace changes", { cause: new Error("collect failed", { cause: timeout }) });
    expect(directoryMergeLockTimeoutDiagnosticsFor(wrapped)).toBeNull();
    expect(directoryMergeLockTimeoutDiagnosticsInChain(wrapped)).toEqual({
      operation: "agent_directory_collect", holderOperation: "workspace_merge", ownerState: "alive", waitMs: 600_000,
    });
    expect(directoryMergeLockTimeoutDiagnosticsInChain(new Error("other", { cause: new Error("still other") }))).toBeNull();
    const cyclic: Error & { cause?: unknown } = new Error("cyclic");
    cyclic.cause = cyclic;
    expect(directoryMergeLockTimeoutDiagnosticsInChain(cyclic)).toBeNull();
  });
});
