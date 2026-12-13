import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const {
  prepareWorkspaceForSshExecution,
  restoreWorkspaceFromSshExecution,
  runSshCommand,
  syncDirectoryToSsh,
} = vi.hoisted(() => ({
  prepareWorkspaceForSshExecution: vi.fn(async () => ({ gitBacked: false })),
  restoreWorkspaceFromSshExecution: vi.fn(async () => undefined),
  runSshCommand: vi.fn(async () => ({ stdout: "", stderr: "" })),
  syncDirectoryToSsh: vi.fn(async (_input: { localDir: string; remoteDir: string }) => undefined),
}));

vi.mock("./ssh.js", () => ({
  prepareWorkspaceForSshExecution,
  restoreWorkspaceFromSshExecution,
  runSshCommand,
  syncDirectoryToSsh,
}));

import { prepareRemoteManagedRuntime } from "./remote-managed-runtime.js";
import { prepareAdapterExecutionTargetRuntime } from "./execution-target.js";

// STUDIO-0162: production, 13 Dec 2026. A pause cancelled a codex_local run while its SSH lane prepared the
// workspace and CODEX_HOME; nothing listened, so the preparation went on and the engine started 95 s after the
// cancellation. The preparation now checks the run's signal between its steps.
const spec = {
  host: "127.0.0.1", port: 2222, username: "fixture", remoteWorkspacePath: "/app", remoteCwd: "/app",
  privateKey: "PRIVATE KEY", knownHosts: "KNOWN HOSTS", strictHostKeyChecking: true,
};

describe("remote managed runtime preparation stops at the run's signal", () => {
  const cleanupDirs: string[] = [];
  afterEach(async () => {
    vi.clearAllMocks();
    while (cleanupDirs.length > 0) await rm(cleanupDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
  });

  async function fixture() {
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-remote-signal-"));
    cleanupDirs.push(root);
    const workspace = path.join(root, "workspace");
    const home = path.join(root, "home");
    const referenced = path.join(root, "referenced");
    for (const dir of [workspace, home, referenced]) await mkdir(dir, { recursive: true });
    await writeFile(path.join(home, "config.toml"), "model = \"x\"\n", "utf8");
    return {
      workspace,
      assets: [{ key: "home", localDir: home }, { key: "tools", localDir: home }],
      additionalSources: [
        { localPath: referenced, projectId: "first", ignoreResolution: { kind: "other" as const } },
        { localPath: referenced, projectId: "second", ignoreResolution: { kind: "other" as const } },
      ],
    };
  }
  const syncedTargets = () => vi.mocked(syncDirectoryToSsh).mock.calls.map(([call]) => path.posix.basename(call.remoteDir));

  it("does every step without a signal, and with a signal that is never aborted", async () => {
    for (const signal of [undefined, new AbortController().signal]) {
      const f = await fixture();
      const prepared = await prepareRemoteManagedRuntime({
        spec, runId: "plain", adapterKey: "codex", workspaceLocalDir: f.workspace,
        assets: f.assets, additionalSources: f.additionalSources, signal,
      });
      expect(prepareWorkspaceForSshExecution).toHaveBeenCalledTimes(1);
      expect(syncedTargets()).toEqual(["home", "tools", "project-first", "project-second"]);
      expect(Object.keys(prepared.additionalSourceDirs)).toEqual(["first", "second"]);
      expect(restoreWorkspaceFromSshExecution).not.toHaveBeenCalled();
      vi.clearAllMocks();
    }
  });

  it("starts nothing when the run is already stopped", async () => {
    const f = await fixture();
    const controller = new AbortController();
    controller.abort(new Error("run stopped"));
    await expect(prepareRemoteManagedRuntime({
      spec, runId: "stopped", adapterKey: "codex", workspaceLocalDir: f.workspace, assets: f.assets,
      signal: controller.signal,
    })).rejects.toThrow("run stopped");
    expect(prepareWorkspaceForSshExecution).not.toHaveBeenCalled();
    expect(syncDirectoryToSsh).not.toHaveBeenCalled();
    expect(restoreWorkspaceFromSshExecution).not.toHaveBeenCalled();
  });

  it("finishes the asset in flight, syncs no further asset and restores the synced workspace", async () => {
    const f = await fixture();
    const controller = new AbortController();
    vi.mocked(syncDirectoryToSsh).mockImplementationOnce(async () => { controller.abort(new Error("run stopped")); });
    await expect(prepareRemoteManagedRuntime({
      spec, runId: "mid-assets", adapterKey: "codex", workspaceLocalDir: f.workspace, assets: f.assets,
      additionalSources: f.additionalSources, signal: controller.signal,
    })).rejects.toThrow("run stopped");
    expect(syncedTargets()).toEqual(["home"]);
    expect(restoreWorkspaceFromSshExecution).toHaveBeenCalledTimes(1);
  });

  it("stops between referenced projects and restores the synced workspace", async () => {
    const f = await fixture();
    const controller = new AbortController();
    vi.mocked(syncDirectoryToSsh)
      .mockImplementationOnce(async () => undefined)
      .mockImplementationOnce(async () => undefined)
      .mockImplementationOnce(async () => { controller.abort(new Error("run stopped")); });
    await expect(prepareRemoteManagedRuntime({
      spec, runId: "mid-sources", adapterKey: "codex", workspaceLocalDir: f.workspace, assets: f.assets,
      additionalSources: f.additionalSources, signal: controller.signal,
    })).rejects.toThrow("run stopped");
    expect(syncedTargets()).toEqual(["home", "tools", "project-first"]);
    expect(restoreWorkspaceFromSshExecution).toHaveBeenCalledTimes(1);
  });

  it("stops after the last step and restores, so the caller never starts the provider", async () => {
    const f = await fixture();
    const controller = new AbortController();
    vi.mocked(syncDirectoryToSsh)
      .mockImplementationOnce(async () => undefined)
      .mockImplementationOnce(async () => undefined)
      .mockImplementationOnce(async () => undefined)
      .mockImplementationOnce(async () => { controller.abort(new Error("run stopped")); });
    await expect(prepareRemoteManagedRuntime({
      spec, runId: "after-sources", adapterKey: "codex", workspaceLocalDir: f.workspace, assets: f.assets,
      additionalSources: f.additionalSources, signal: controller.signal,
    })).rejects.toThrow("run stopped");
    expect(syncedTargets()).toEqual(["home", "tools", "project-first", "project-second"]);
    expect(restoreWorkspaceFromSshExecution).toHaveBeenCalledTimes(1);
  });

  it("an in-place lane has no workspace to restore and still stops", async () => {
    const f = await fixture();
    const controller = new AbortController();
    vi.mocked(syncDirectoryToSsh).mockImplementationOnce(async () => { controller.abort(new Error("run stopped")); });
    await expect(prepareRemoteManagedRuntime({
      spec, runId: "in-place", adapterKey: "codex", workspaceLocalDir: f.workspace, workspaceRemoteDir: "/app",
      syncWorkspace: false, assets: f.assets, signal: controller.signal,
    })).rejects.toThrow("run stopped");
    expect(prepareWorkspaceForSshExecution).not.toHaveBeenCalled();
    expect(syncedTargets()).toEqual(["home"]);
    expect(restoreWorkspaceFromSshExecution).not.toHaveBeenCalled();
  });

  it("the execution-target entry point hands the signal to the SSH lane", async () => {
    const f = await fixture();
    const controller = new AbortController();
    controller.abort(new Error("run stopped"));
    await expect(prepareAdapterExecutionTargetRuntime({
      runId: "entry", adapterKey: "codex", workspaceLocalDir: f.workspace, assets: f.assets,
      target: { kind: "remote", transport: "ssh", spec } as never,
      signal: controller.signal,
    })).rejects.toThrow("run stopped");
    expect(prepareWorkspaceForSshExecution).not.toHaveBeenCalled();
    expect(syncDirectoryToSsh).not.toHaveBeenCalled();
  });
});
