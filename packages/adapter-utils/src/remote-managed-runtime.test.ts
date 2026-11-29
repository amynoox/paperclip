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
  runSshCommand: vi.fn(async () => ({
    stdout: Buffer.from('{"token":"remote"}\n').toString("base64"),
    stderr: "",
  })),
  syncDirectoryToSsh: vi.fn(async (_input: { localDir: string }) => undefined),
}));

vi.mock("./ssh.js", () => ({
  prepareWorkspaceForSshExecution,
  restoreWorkspaceFromSshExecution,
  runSshCommand,
  syncDirectoryToSsh,
}));

import { prepareRemoteManagedRuntime } from "./remote-managed-runtime.js";
import { resolveReferencedSourceIgnore } from "./sandbox-managed-runtime.js";
import { setExpensiveWorkspaceGitExecutor } from "./git-workspace-sync.js";

describe("remote managed runtime", () => {
  const cleanupDirs: string[] = [];

  it("stages all files over SSH without Git or cache exclusions and restores the same baseline", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-plain-"));
    cleanupDirs.push(root);
    await mkdir(path.join(root, "node_modules"));
    await writeFile(path.join(root, ".gitignore"), "node_modules/\n");
    await writeFile(path.join(root, "node_modules", "personal.bin"), Buffer.from([0, 255, 1]));
    const prepared = await prepareRemoteManagedRuntime({
      spec: { host: "127.0.0.1", port: 2222, username: "fixture", remoteWorkspacePath: "/app", remoteCwd: "/app",
        privateKey: "PRIVATE KEY", knownHosts: "KNOWN HOSTS", strictHostKeyChecking: true },
      runId: "plain", adapterKey: "test", workspaceLocalDir: root,
      workspaceFileMode: "all", workspaceExclude: ["explicitly-excluded"],
    });
    expect(prepareWorkspaceForSshExecution).toHaveBeenCalledWith(expect.objectContaining({
      localDir: root, remoteDir: prepared.workspaceRemoteDir, workspaceFileMode: "all", workspaceExclude: ["explicitly-excluded"],
    }));
    await prepared.restoreWorkspace();
    expect(restoreWorkspaceFromSshExecution).toHaveBeenCalledWith(expect.objectContaining({
      restoreGitHistory: false, baselineSnapshot: expect.objectContaining({
        exclude: [".paperclip-runtime", "explicitly-excluded"],
        entries: expect.any(Map),
      }),
    }));
    const args = vi.mocked(restoreWorkspaceFromSshExecution).mock.calls[0] as unknown as [{ baselineSnapshot: { entries: Map<string, unknown> } }];
    expect(args[0].baselineSnapshot.entries.has("node_modules/personal.bin")).toBe(true);
  });


  afterEach(async () => {
    vi.clearAllMocks();
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop();
      if (!dir) continue;
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("restores runtime assets without restoring an in-place SSH workspace", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-remote-runtime-assets-only-"));
    cleanupDirs.push(rootDir);
    const workspaceDir = path.join(rootDir, "workspace");
    const homeDir = path.join(rootDir, "home");
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(homeDir, { recursive: true });
    await writeFile(path.join(homeDir, "auth.json"), '{"token":"host"}\n', "utf8");

    let restoredAuth = "";
    const prepared = await prepareRemoteManagedRuntime({
      spec: {
        host: "127.0.0.1",
        port: 2222,
        username: "fixture",
        remoteWorkspacePath: "/app",
        remoteCwd: "/app",
        privateKey: "PRIVATE KEY",
        knownHosts: "KNOWN HOSTS",
        strictHostKeyChecking: true,
      },
      runId: "run-in-place",
      adapterKey: "codex",
      workspaceLocalDir: workspaceDir,
      workspaceRemoteDir: "/app",
      syncWorkspace: false,
      assets: [
        {
          key: "home",
          localDir: homeDir,
          restore: async ({ assetDir, readFile }) => {
            restoredAuth = (await readFile(path.posix.join(assetDir, "auth.json"))).toString("utf8");
          },
        },
      ],
    });

    expect(prepareWorkspaceForSshExecution).not.toHaveBeenCalled();
    expect(syncDirectoryToSsh).toHaveBeenCalledWith(expect.objectContaining({
      localDir: homeDir,
      remoteDir: "/app/.paperclip-runtime/codex/home",
    }));
    expect(syncDirectoryToSsh).not.toHaveBeenCalledWith(expect.objectContaining({
      replaceRemoteDir: expect.anything(),
    }));

    await prepared.restoreWorkspace();

    expect(restoreWorkspaceFromSshExecution).not.toHaveBeenCalled();
    expect(runSshCommand).toHaveBeenCalledWith(
      expect.anything(),
      "base64 < '/app/.paperclip-runtime/codex/home/auth.json'",
      { maxBuffer: 1024 * 1024 },
    );
    expect(restoredAuth).toBe('{"token":"remote"}\n');
    expect(runSshCommand).not.toHaveBeenCalledWith(expect.anything(), expect.stringContaining("rm -rf"));
  });

  it("stages assets under a run-scoped runtime root and removes it after restore", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-remote-runtime-run-scoped-"));
    cleanupDirs.push(rootDir);
    const workspaceDir = path.join(rootDir, "workspace");
    const skillsDir = path.join(rootDir, "skills");
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(skillsDir, { recursive: true });

    const prepared = await prepareRemoteManagedRuntime({
      spec: {
        host: "127.0.0.1",
        port: 2222,
        username: "fixture",
        remoteWorkspacePath: "/app",
        remoteCwd: "/app",
        privateKey: "PRIVATE KEY",
        knownHosts: "KNOWN HOSTS",
        strictHostKeyChecking: true,
      },
      runId: "run-a",
      adapterKey: "claude",
      workspaceLocalDir: workspaceDir,
      workspaceRemoteDir: "/app",
      runtimeRootDir: "/app/.paperclip-runtime/runs/run-a/claude",
      removeRuntimeRootOnRestore: true,
      syncWorkspace: false,
      assets: [{ key: "skills", localDir: skillsDir }],
    });

    expect(prepared.runtimeRootDir).toBe("/app/.paperclip-runtime/runs/run-a/claude");
    expect(prepared.assetDirs.skills).toBe("/app/.paperclip-runtime/runs/run-a/claude/skills");
    expect(syncDirectoryToSsh).toHaveBeenCalledWith(expect.objectContaining({
      localDir: skillsDir,
      remoteDir: "/app/.paperclip-runtime/runs/run-a/claude/skills",
    }));
    expect(runSshCommand).not.toHaveBeenCalled();

    await prepared.restoreWorkspace();

    expect(restoreWorkspaceFromSshExecution).not.toHaveBeenCalled();
    expect(runSshCommand).toHaveBeenCalledWith(
      expect.anything(),
      "rm -rf -- '/app/.paperclip-runtime/runs/run-a/claude' && rmdir -- '/app/.paperclip-runtime/runs/run-a' 2>/dev/null || true",
    );
  });

  describe("copy-mode run directory removal", () => {
    const spec = {
      host: "127.0.0.1",
      port: 2222,
      username: "fixture",
      remoteWorkspacePath: "/app",
      remoteCwd: "/app",
      privateKey: "PRIVATE KEY",
      knownHosts: "KNOWN HOSTS",
      strictHostKeyChecking: true,
    };
    const removalOf = (runDir: string) => `test ! -L '${runDir}' && rm -rf -- '${runDir}'`;
    const sshCommands = () => vi.mocked(runSshCommand).mock.calls.map((call) => String((call as unknown[])[1]));
    const removalCommands = () => sshCommands().filter((command) => command.includes("rm -rf"));

    async function prepareCopyRun(runId: string, assetRestore?: (ctx: {
      assetDir: string;
      readFile: (remotePath: string) => Promise<Buffer>;
    }) => Promise<void>) {
      const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-remote-runtime-run-dir-"));
      cleanupDirs.push(rootDir);
      const workspaceDir = path.join(rootDir, "workspace");
      const homeDir = path.join(rootDir, "home");
      await mkdir(workspaceDir, { recursive: true });
      await mkdir(homeDir, { recursive: true });
      await writeFile(path.join(homeDir, "auth.json"), '{"token":"host"}\n', "utf8");
      return prepareRemoteManagedRuntime({
        spec,
        runId,
        adapterKey: "codex",
        workspaceLocalDir: workspaceDir,
        assets: [{ key: "home", localDir: homeDir, ...(assetRestore ? { restore: assetRestore } : {}) }],
      });
    }

    it("removes exactly this run's directory, guarded, after the workspace and asset restores", async () => {
      let restoredAuth = "";
      const prepared = await prepareCopyRun("run-copy", async ({ assetDir, readFile }) => {
        restoredAuth = (await readFile(path.posix.join(assetDir, "auth.json"))).toString("utf8");
      });
      expect(prepared.workspaceRemoteDir).toBe("/app/.paperclip-runtime/runs/run-copy/workspace");
      expect(runSshCommand).not.toHaveBeenCalled();

      await prepared.restoreWorkspace();

      expect(restoredAuth).toBe('{"token":"remote"}\n');
      const commands = sshCommands();
      expect(commands).toEqual([
        "base64 < '/app/.paperclip-runtime/runs/run-copy/workspace/.paperclip-runtime/codex/home/auth.json'",
        removalOf("/app/.paperclip-runtime/runs/run-copy"),
      ]);
      const removalOrder = vi.mocked(runSshCommand).mock.invocationCallOrder[1]!;
      expect(vi.mocked(restoreWorkspaceFromSshExecution).mock.invocationCallOrder[0]!).toBeLessThan(removalOrder);
      expect(vi.mocked(runSshCommand).mock.invocationCallOrder[0]!).toBeLessThan(removalOrder);
    });

    it("keeps the run directory when the workspace copy-back is rejected", async () => {
      const prepared = await prepareCopyRun("run-restore-fails", async ({ assetDir, readFile }) => {
        await readFile(path.posix.join(assetDir, "auth.json"));
      });
      vi.mocked(restoreWorkspaceFromSshExecution).mockRejectedValueOnce(new Error("copy-back failed"));

      await expect(prepared.restoreWorkspace()).rejects.toThrow("copy-back failed");

      expect(removalCommands()).toEqual([]);
    });

    it("keeps the run directory when an asset restore is rejected", async () => {
      const prepared = await prepareCopyRun("run-asset-fails", async () => {
        throw new Error("auth copy-back failed");
      });

      await expect(prepared.restoreWorkspace()).rejects.toThrow("auth copy-back failed");

      expect(restoreWorkspaceFromSshExecution).toHaveBeenCalledTimes(1);
      expect(removalCommands()).toEqual([]);
    });

    it("keeps the run directory when reading the remote auth file is rejected", async () => {
      const prepared = await prepareCopyRun("run-auth-read-fails", async ({ assetDir, readFile }) => {
        await readFile(path.posix.join(assetDir, "auth.json"));
      });
      vi.mocked(runSshCommand).mockRejectedValueOnce(new Error("ssh read failed"));

      await expect(prepared.restoreWorkspace()).rejects.toThrow("ssh read failed");

      expect(removalCommands()).toEqual([]);
    });

    it("never removes another run's directory", async () => {
      const first = await prepareCopyRun("run-one");
      await prepareCopyRun("run-two");

      await first.restoreWorkspace();

      expect(removalCommands()).toEqual([removalOf("/app/.paperclip-runtime/runs/run-one")]);
      expect(sshCommands().some((command) => command.includes("run-two"))).toBe(false);
    });

    it("refuses a run id that is not one plain path segment, without throwing", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        for (const runId of ["../run-other", "nested/run", ".."]) {
          const prepared = await prepareCopyRun(runId);
          await expect(prepared.restoreWorkspace()).resolves.toBeUndefined();
        }
        expect(removalCommands()).toEqual([]);
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("Refused to remove the remote run directory"));
      } finally {
        warnSpy.mockRestore();
      }
    });

    it("only warns when the removal fails", async () => {
      const prepared = await prepareCopyRun("run-removal-fails");
      vi.mocked(runSshCommand).mockRejectedValueOnce(new Error("permission denied"));
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        await expect(prepared.restoreWorkspace()).resolves.toBeUndefined();
        expect(removalCommands()).toEqual([removalOf("/app/.paperclip-runtime/runs/run-removal-fails")]);
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("Failed to remove remote run directory"));
      } finally {
        warnSpy.mockRestore();
      }
    });

    it("never removes the workspace or a run directory in place", async () => {
      const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-remote-runtime-in-place-run-dir-"));
      cleanupDirs.push(rootDir);
      const workspaceDir = path.join(rootDir, "workspace");
      const skillsDir = path.join(rootDir, "skills");
      await mkdir(workspaceDir, { recursive: true });
      await mkdir(skillsDir, { recursive: true });
      const prepared = await prepareRemoteManagedRuntime({
        spec,
        runId: "run-ip",
        adapterKey: "claude",
        workspaceLocalDir: workspaceDir,
        workspaceRemoteDir: "/app",
        runtimeRootDir: "/app/.paperclip-runtime/runs/run-ip/claude",
        removeRuntimeRootOnRestore: true,
        syncWorkspace: false,
        assets: [{ key: "skills", localDir: skillsDir }],
      });

      await prepared.restoreWorkspace();

      expect(sshCommands()).toEqual([
        "rm -rf -- '/app/.paperclip-runtime/runs/run-ip/claude' && rmdir -- '/app/.paperclip-runtime/runs/run-ip' 2>/dev/null || true",
      ]);
      expect(sshCommands().some((command) => command.includes("test ! -L"))).toBe(false);
    });
  });

  it("stages each additional project into its own isolated SSH dir, isolating one failure", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-remote-runtime-additional-"));
    cleanupDirs.push(rootDir);
    const workspaceDir = path.join(rootDir, "workspace");
    const firstDir = path.join(rootDir, "referenced-first");
    const secondDir = path.join(rootDir, "referenced-second");
    const brokenDir = path.join(rootDir, "referenced-broken");
    await mkdir(workspaceDir, { recursive: true });

    // The transfer rejects only for the broken project's directory.
    syncDirectoryToSsh.mockImplementation(async (input: { localDir: string }) => {
      if (input.localDir === brokenDir) throw new Error("ssh transfer failed");
      return undefined;
    });

    const prepared = await prepareRemoteManagedRuntime({
      spec: {
        host: "127.0.0.1",
        port: 2222,
        username: "fixture",
        remoteWorkspacePath: "/app",
        remoteCwd: "/app",
        privateKey: "PRIVATE KEY",
        knownHosts: "KNOWN HOSTS",
        strictHostKeyChecking: true,
      },
      runId: "run-additional",
      adapterKey: "codex",
      workspaceLocalDir: workspaceDir,
      workspaceRemoteDir: "/app",
      syncWorkspace: false,
      additionalSources: [
        { localPath: firstDir, projectId: "first", ignoreResolution: { kind: "other" } },
        { localPath: brokenDir, projectId: "broken", ignoreResolution: { kind: "other" } },
        { localPath: secondDir, projectId: "second", ignoreResolution: { kind: "other" } },
      ],
    });

    // Each healthy project staged into its OWN isolated dir under the runtime
    // root; the broken one is skipped, not fatal.
    expect(Object.keys(prepared.additionalSourceDirs).sort()).toEqual(["first", "second"]);
    expect(prepared.additionalSourceDirs.first).toBe("/app/.paperclip-runtime/codex/project-first");
    expect(prepared.additionalSourceDirs.second).toBe("/app/.paperclip-runtime/codex/project-second");
    expect(prepared.additionalSourceDirs.broken).toBeUndefined();
    expect(syncDirectoryToSsh).toHaveBeenCalledWith(expect.objectContaining({
      localDir: firstDir,
      remoteDir: "/app/.paperclip-runtime/codex/project-first",
    }));
    expect(syncDirectoryToSsh).toHaveBeenCalledWith(expect.objectContaining({
      localDir: secondDir,
      remoteDir: "/app/.paperclip-runtime/codex/project-second",
    }));
  });

  it("skips an additional project whose localPath is not absolute", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-remote-runtime-relative-"));
    cleanupDirs.push(rootDir);
    const workspaceDir = path.join(rootDir, "workspace");
    const healthyDir = path.join(rootDir, "referenced-healthy");
    await mkdir(workspaceDir, { recursive: true });

    const prepared = await prepareRemoteManagedRuntime({
      spec: {
        host: "127.0.0.1",
        port: 2222,
        username: "fixture",
        remoteWorkspacePath: "/app",
        remoteCwd: "/app",
        privateKey: "PRIVATE KEY",
        knownHosts: "KNOWN HOSTS",
        strictHostKeyChecking: true,
      },
      runId: "run-relative",
      adapterKey: "codex",
      workspaceLocalDir: workspaceDir,
      workspaceRemoteDir: "/app",
      syncWorkspace: false,
      additionalSources: [
        { localPath: "relative/referenced", projectId: "relative", ignoreResolution: { kind: "other" } },
        { localPath: healthyDir, projectId: "healthy", ignoreResolution: { kind: "other" } },
      ],
    });

    // The relative-path project never reaches the transfer and is skipped; the
    // absolute-path project still stages.
    expect(Object.keys(prepared.additionalSourceDirs)).toEqual(["healthy"]);
    expect(syncDirectoryToSsh).not.toHaveBeenCalledWith(expect.objectContaining({
      localDir: "relative/referenced",
    }));
  });

  it("passes a project's resolved Git-ignored paths to the SSH exclude list, escaped", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-remote-runtime-ignore-"));
    cleanupDirs.push(rootDir);
    const workspaceDir = path.join(rootDir, "workspace");
    const projectDir = path.join(rootDir, "referenced-project");
    await mkdir(workspaceDir, { recursive: true });

    await prepareRemoteManagedRuntime({
      spec: {
        host: "127.0.0.1",
        port: 2222,
        username: "fixture",
        remoteWorkspacePath: "/app",
        remoteCwd: "/app",
        privateKey: "PRIVATE KEY",
        knownHosts: "KNOWN HOSTS",
        strictHostKeyChecking: true,
      },
      runId: "run-ignore",
      adapterKey: "codex",
      workspaceLocalDir: workspaceDir,
      workspaceRemoteDir: "/app",
      syncWorkspace: false,
      additionalSources: [
        {
          localPath: projectDir,
          projectId: "proj",
          ignoreResolution: { kind: "git", ignoredPaths: ["secret.env", "build", "weird[1].txt"] },
        },
      ],
    });

    const call = syncDirectoryToSsh.mock.calls.find((entry) => entry[0].localDir === projectDir);
    expect(call).toBeDefined();
    const exclude = (call![0] as { exclude?: string[] }).exclude ?? [];
    // The resolved ignored paths ride the exclude list, glob-escaped, on top of
    // the fixed heavy-directory excludes the SSH lane already applies.
    expect(exclude).toContain("secret.env");
    expect(exclude).toContain("build");
    expect(exclude).toContain("weird\\[1].txt");
    expect(exclude).toContain("node_modules");
  });

  it("skips a project whose ignore resolution failed without ever calling syncDirectoryToSsh for it", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-remote-runtime-failed-"));
    cleanupDirs.push(rootDir);
    const workspaceDir = path.join(rootDir, "workspace");
    const healthyDir = path.join(rootDir, "referenced-healthy");
    const failedDir = path.join(rootDir, "referenced-failed");
    await mkdir(workspaceDir, { recursive: true });

    const prepared = await prepareRemoteManagedRuntime({
      spec: {
        host: "127.0.0.1",
        port: 2222,
        username: "fixture",
        remoteWorkspacePath: "/app",
        remoteCwd: "/app",
        privateKey: "PRIVATE KEY",
        knownHosts: "KNOWN HOSTS",
        strictHostKeyChecking: true,
      },
      runId: "run-failed",
      adapterKey: "codex",
      workspaceLocalDir: workspaceDir,
      workspaceRemoteDir: "/app",
      syncWorkspace: false,
      additionalSources: [
        { localPath: healthyDir, projectId: "healthy", ignoreResolution: { kind: "other" } },
        { localPath: failedDir, projectId: "failed", ignoreResolution: { kind: "failed", reason: "git status timed out" } },
      ],
    });

    // Fail closed: the failed project never reaches the transfer at all — no
    // bytes are sent for it — while the healthy project still stages.
    expect(Object.keys(prepared.additionalSourceDirs)).toEqual(["healthy"]);
    expect(syncDirectoryToSsh).not.toHaveBeenCalledWith(expect.objectContaining({ localDir: failedDir }));
  });

  it("never leaks a raw absolute path into the remote per-project staging warning", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-remote-runtime-redact-"));
    cleanupDirs.push(rootDir);
    const workspaceDir = path.join(rootDir, "workspace");
    const failedDir = path.join(rootDir, "referenced-failed");
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(failedDir, { recursive: true });

    // A raw toplevel string that makes `failedDir` a non-descendant, carrying
    // a sensitive absolute path — exactly the shape a caught Git diagnostic
    // could embed. `resolveReferencedSourceIgnore` is the single choke point
    // that must reduce it to the fixed category before anything downstream
    // (here, the remote lane's warning) ever sees it.
    const sensitivePath = "/srv/alice/project";
    let ignoreResolution;
    try {
      setExpensiveWorkspaceGitExecutor(async (input) => {
        if (input.operation === "referenced_source.toplevel") {
          return { stdout: `${sensitivePath}\n`, stderr: "" };
        }
        return { stdout: "", stderr: "" };
      });
      ignoreResolution = await resolveReferencedSourceIgnore(failedDir);
    } finally {
      setExpensiveWorkspaceGitExecutor(null);
    }
    expect(ignoreResolution.kind).toBe("failed");

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await prepareRemoteManagedRuntime({
        spec: {
          host: "127.0.0.1",
          port: 2222,
          username: "fixture",
          remoteWorkspacePath: "/app",
          remoteCwd: "/app",
          privateKey: "PRIVATE KEY",
          knownHosts: "KNOWN HOSTS",
          strictHostKeyChecking: true,
        },
        runId: "run-redact",
        adapterKey: "codex",
        workspaceLocalDir: workspaceDir,
        workspaceRemoteDir: "/app",
        syncWorkspace: false,
        additionalSources: [{ localPath: failedDir, projectId: "failed", ignoreResolution }],
      });

      const warnedText = warnSpy.mock.calls.map((call) => call.join(" ")).join("\n");
      expect(warnedText).toContain("failed");
      expect(warnedText).not.toContain(sensitivePath);
      expect(warnedText).not.toContain(failedDir);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
