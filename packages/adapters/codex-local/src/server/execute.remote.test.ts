import { cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  runChildProcess,
  executeAcp,
  ensureCommandResolvable,
  resolveCommandForLogs,
  prepareWorkspaceForSshExecution,
  restoreWorkspaceFromSshExecution,
  runSshCommand,
  syncDirectoryToSsh,
  startAdapterExecutionTargetPaperclipBridge,
} = vi.hoisted(() => ({
  executeAcp: vi.fn(async (_ctx?: unknown) => ({ exitCode: 0, signal: null, timedOut: false, resultJson: { engine: "acp" } })),
  runChildProcess: vi.fn(async () => ({
    exitCode: 1,
    signal: null,
    timedOut: false,
    stdout: "",
    stderr: "remote failure",
    pid: 123,
    startedAt: new Date().toISOString(),
  })),
  ensureCommandResolvable: vi.fn<typeof import("@paperclipai/adapter-utils/server-utils").ensureCommandResolvable>(async () => undefined),
  resolveCommandForLogs: vi.fn(async () => "/usr/bin/codex"),
  prepareWorkspaceForSshExecution: vi.fn(async () => ({ gitBacked: false })),
  restoreWorkspaceFromSshExecution: vi.fn(async () => undefined),
  runSshCommand: vi.fn(async (_spec?: unknown, _command?: string) => ({ stdout: Buffer.from("{}").toString("base64"), stderr: "" })),
  syncDirectoryToSsh: vi.fn(async (_input?: { localDir: string; remoteDir: string }) => undefined),
  startAdapterExecutionTargetPaperclipBridge: vi.fn(async () => ({
    env: {
      PAPERCLIP_API_URL: "http://127.0.0.1:4310",
      PAPERCLIP_API_KEY: "bridge-token",
      PAPERCLIP_API_BRIDGE_MODE: "queue_v1",
    },
    stop: async () => {},
  })),
}));

vi.mock("./acp.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./acp.js")>();
  return { ...actual, createCodexAcpExecutor: () => executeAcp };
});

vi.mock("@paperclipai/adapter-utils/server-utils", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/server-utils")>(
    "@paperclipai/adapter-utils/server-utils",
  );
  return {
    ...actual,
    ensureCommandResolvable,
    resolveCommandForLogs,
    runChildProcess,
  };
});

vi.mock("@paperclipai/adapter-utils/ssh", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/ssh")>(
    "@paperclipai/adapter-utils/ssh",
  );
  return {
    ...actual,
    prepareWorkspaceForSshExecution,
    restoreWorkspaceFromSshExecution,
    runSshCommand,
    syncDirectoryToSsh,
  };
});

vi.mock("@paperclipai/adapter-utils/execution-target", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/execution-target")>(
    "@paperclipai/adapter-utils/execution-target",
  );
  return {
    ...actual,
    startAdapterExecutionTargetPaperclipBridge,
  };
});

import { createPromptContextFixture } from "@paperclipai/adapter-utils/test-fixtures/prompt-context";
import { execute } from "./execute.js";
import { sessionCodec } from "./index.js";
import { resolveManagedCodexHomeDir } from "./codex-home.js";

describe("codex remote execution", () => {
  const cleanupDirs: string[] = [];

  afterEach(async () => {
    vi.clearAllMocks();
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop();
      if (!dir) continue;
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  function managedSshAcpContext(engine?: string) {
    return {
      runId: "managed-ssh-acp", agent: { id: "agent-1", companyId: "company-1", name: "Selected agent", adapterType: "codex_local", adapterConfig: {} },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: "task" },
      config: { engine, managedAiConnection: { provider: "openai", method: "subscription", identity: "selected-account" },
        env: { OPENAI_API_KEY: "fixture-selected-token" } } as Record<string, unknown>,
      context: {}, onLog: async () => {},
      executionTarget: { kind: "remote" as const, transport: "ssh" as const, remoteCwd: "/remote/workspace",
        spec: { useHostAuth: false as boolean | undefined, host: "ssh.example.test", port: 22, username: "agent", remoteCwd: "/remote/workspace", remoteWorkspacePath: "/remote/workspace", privateKey: null, knownHosts: null, strictHostKeyChecking: true },
        workspaceRealization: { mode: "copy" as "copy" | "in_place", authoritativeRoot: "/remote/workspace", pathAliases: [], outboundRestorePaths: [] } },
    };
  }

  it.each([undefined, "acp"].flatMap(engine => (["copy", "in_place"] as const).map(mode => ({ engine, mode }))))(
    "admits managed SSH ACP through the public execution entry (engine=$engine, workspace=$mode)", async ({ engine, mode }) => {
    const ctx = managedSshAcpContext(engine);
    ctx.executionTarget.workspaceRealization.mode = mode;
    const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/server-utils")>("@paperclipai/adapter-utils/server-utils");
    const bin = await mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-client-probe-"));
    cleanupDirs.push(bin);
    await writeFile(path.join(bin, "ssh"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    const originalResolve = ensureCommandResolvable.getMockImplementation()!;
    ensureCommandResolvable.mockImplementationOnce(actual.ensureCommandResolvable);
    const previousPath = process.env.PATH;
    process.env.PATH = bin;
    const previous = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "fixture-server-secret";
    try {
      expect(await execute(ctx)).toMatchObject({ exitCode: 0, resultJson: { engine: "acp" } });
      expect(executeAcp).toHaveBeenCalledWith(ctx);
      const probe = ensureCommandResolvable.mock.calls[0] as unknown as unknown[];
      expect(probe[0]).toBe("codex-acp");
      expect(Object.keys(probe[2] as Record<string, unknown>)).toEqual(["PATH"]);
      expect((probe[2] as Record<string, unknown>).PATH === bin).toBe(true);
      expect(probe[3]).toMatchObject({ remoteExecution: { host: "ssh.example.test", useHostAuth: false } });
    } finally {
      ensureCommandResolvable.mockReset().mockImplementation(originalResolve);
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (previous === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = previous;
    }
  });

  it.each(["host auth", "legacy auth", "missing account", "confinement", "missing SSH client"])("rejects unsupported SSH ACP at the public execution entry: %s", async reason => {
    const ctx = managedSshAcpContext("acp");
    const originalResolve = ensureCommandResolvable.getMockImplementation()!;
    if (reason === "host auth") ctx.executionTarget.spec.useHostAuth = true;
    if (reason === "legacy auth") ctx.executionTarget.spec.useHostAuth = undefined;
    if (reason === "missing account") delete ctx.config.managedAiConnection;
    if (reason === "confinement") ctx.config.filesystemScope = "workspace";
    const previousPath = process.env.PATH;
    if (reason === "missing SSH client") {
      const bin = await mkdtemp(path.join(os.tmpdir(), "paperclip-no-ssh-client-"));
      cleanupDirs.push(bin);
      process.env.PATH = bin;
      const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/server-utils")>("@paperclipai/adapter-utils/server-utils");
      ensureCommandResolvable.mockImplementationOnce(actual.ensureCommandResolvable);
    }
    try {
      expect(await execute(ctx)).toMatchObject({ exitCode: 1, errorCode: "adapter_engine_unavailable" });
      expect(executeAcp).not.toHaveBeenCalled();
    } finally {
      ensureCommandResolvable.mockReset().mockImplementation(originalResolve);
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
    }
  });

  it.each([false, true])("retains a managed SSH Codex conversation across turns and removes credentials (second turn throws=%s)", async fails => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-codex-ssh-resume-"));
    cleanupDirs.push(root);
    const workspace = path.join(root, "workspace"), home = path.join(root, "account"), secondHome = path.join(root, "next-invocation");
    await mkdir(workspace); await mkdir(home); await mkdir(secondHome);
    const auth = (account: string, marker: string, last_refresh: string) => JSON.stringify({ tokens: {
      account_id: account, access_token: `fixture-access-${marker}`, refresh_token: `fixture-refresh-${marker}`, id_token: `fixture-id-${marker}`,
    }, last_refresh });
    const credential = auth("selected", "before", "2000-01-01T00:00:00Z");
    const refreshed = auth("selected", "after", new Date().toISOString());
    const otherCredential = auth("other", "other", "2000-01-01T00:00:00Z");
    await writeFile(path.join(home, "auth.json"), credential);
    await writeFile(path.join(secondHome, "auth.json"), credential);
    const executeShell = promisify(execFile);
    const originalRun = runChildProcess.getMockImplementation()!;
    let firstRemoteHome: string | undefined;
    let otherRemoteHome: string | undefined;
    const privateRoots: string[] = [];
    let calls = 0;
    runSshCommand.mockImplementation(async (_spec, command) => {
      const result = await executeShell("sh", ["-c", command!]);
      if (command!.includes("mktemp -d")) privateRoots.push(result.stdout.trim());
      return result;
    });
    syncDirectoryToSsh.mockImplementation(async input => { await cp(input!.localDir, input!.remoteDir, { recursive: true }); });
    runChildProcess.mockImplementation(async (...args: unknown[]) => {
      const env = (args[3] as { env: Record<string, string> }).env;
      const remoteHome = env.CODEX_HOME!;
      calls++;
      expect(await readFile(path.join(remoteHome, "auth.json"), "utf8")).toBe(calls === 1 ? credential : calls === 2 ? refreshed : otherCredential);
      if (calls === 1) {
        firstRemoteHome = remoteHome;
        await mkdir(path.join(remoteHome, "sessions"));
        await writeFile(path.join(remoteHome, "sessions", "rollout.jsonl"), "fixture conversation");
        await writeFile(path.join(remoteHome, "state_5.sqlite"), "fixture native index");
        await writeFile(path.join(remoteHome, "auth.json"), refreshed);
      } else if (calls === 2) {
        expect(remoteHome).toBe(firstRemoteHome);
        expect(args[2]).toContain("resume");
        expect(args[2]).toContain("ssh-thread");
        expect(await readFile(path.join(remoteHome, "sessions", "rollout.jsonl"), "utf8")).toBe("fixture conversation");
        expect(await readFile(path.join(remoteHome, "state_5.sqlite"), "utf8")).toBe("fixture native index");
        if (fails) throw new Error("fixture provider failed");
      } else {
        if (calls === 3) otherRemoteHome = remoteHome;
        expect(remoteHome).not.toBe(firstRemoteHome);
        expect(args[2]).not.toContain("resume");
        await expect(readFile(path.join(remoteHome, "sessions", "rollout.jsonl"))).rejects.toThrow("ENOENT");
        if (calls === 3) {
          await mkdir(path.join(remoteHome, "sessions"));
          await writeFile(path.join(remoteHome, "sessions", "rollout.jsonl"), "other conversation");
        }
      }
      return { exitCode: 0, signal: null, timedOut: false, stdout: JSON.stringify({ type: "thread.started", thread_id: calls < 3 ? "ssh-thread" : "other-thread" })+'\n{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":1}}\n', stderr: "", pid: 123, startedAt: new Date().toISOString() };
    });
    const ctx = {
      agent: { id: "agent-1", companyId: "company-1", name: "Selected agent", adapterType: "codex_local", adapterConfig: {} },
      config: { engine: "cli", command: "codex", managedAiConnection: { identity: "generation-one", sessionIdentity: "selected-account", provider: "openai", method: "subscription" }, env: { CODEX_HOME: home, OPENAI_API_KEY: "" } },
      context: { paperclipWorkspace: { cwd: workspace, source: "project_primary" } },
      executionTarget: { kind: "remote" as const, transport: "ssh" as const, remoteCwd: workspace,
        spec: { useHostAuth: false, host: "127.0.0.1", port: 2222, username: "fixture", remoteCwd: workspace, remoteWorkspacePath: workspace, privateKey: null, knownHosts: null, strictHostKeyChecking: true },
        workspaceRealization: { mode: "in_place" as const, authoritativeRoot: workspace, pathAliases: [], outboundRestorePaths: [] } }, onLog: async () => {},
    };
    try {
      const first = await execute({ ...ctx, runId: "first", runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: "task-one" } });
      expect(first.sessionId).toBe("ssh-thread");
      const saved = sessionCodec.deserialize(JSON.parse(JSON.stringify(sessionCodec.serialize(first.sessionParams!))))!;
      expect(saved).toMatchObject({ remoteExecution: first.sessionParams!.remoteExecution,
        sshCodexConversationId: first.sessionParams!.sshCodexConversationId, sshCodexAccountScope: first.sessionParams!.sshCodexAccountScope });
      expect(await readFile(path.join(home, "auth.json"), "utf8")).toBe(refreshed);
      await writeFile(path.join(secondHome, "auth.json"), refreshed);
      expect(await readdir(firstRemoteHome!)).toEqual(expect.arrayContaining(["sessions", "state_5.sqlite"]));
      expect(await readdir(firstRemoteHome!)).not.toContain("auth.json");
      const second = execute({ ...ctx, runId: "second", config: { ...ctx.config,
        managedAiConnection: { ...ctx.config.managedAiConnection, identity: "generation-two" }, env: { CODEX_HOME: secondHome, OPENAI_API_KEY: "" } },
        runtime: { sessionId: first.sessionId!, sessionParams: saved, sessionDisplayId: first.sessionId!, taskKey: "task-one" } });
      if (fails) await expect(second).rejects.toThrow("fixture provider failed");
      else expect((await second).sessionId).toBe("ssh-thread");
      expect(calls).toBe(2);
      expect((await readdir(firstRemoteHome!)).sort()).toEqual(["sessions", "state_5.sqlite"]);
      expect((await stat(firstRemoteHome!)).mode & 0o077).toBe(0);
      if (!fails) {
        await writeFile(path.join(secondHome, "auth.json"), otherCredential);
        const switched = await execute({ ...ctx, runId: "other-account", config: { ...ctx.config,
          managedAiConnection: { ...ctx.config.managedAiConnection, identity: "other-account", sessionIdentity: "other-account" }, env: { CODEX_HOME: secondHome, OPENAI_API_KEY: "" } },
          runtime: { sessionId: first.sessionId!, sessionParams: first.sessionParams!, sessionDisplayId: first.sessionId!, taskKey: "task-one" } });
        expect(switched.sessionId).toBe("other-thread");
        expect(switched.sessionParams?.sshCodexAccountScope).not.toBe(first.sessionParams?.sshCodexAccountScope);
        expect(switched.resultJson).toMatchObject({ sessionReset: { code: "codex_ssh_session_state_unavailable" } });
        expect(await readdir(otherRemoteHome!)).not.toContain("auth.json");
        expect(await readFile(path.join(firstRemoteHome!, "sessions", "rollout.jsonl"), "utf8")).toBe("fixture conversation");
        const oldShape = { sessionId: switched.sessionId!, cwd: workspace, remoteExecution: switched.sessionParams!.remoteExecution };
        const legacy = await execute({ ...ctx, runId: "old-saved-shape", config: { ...ctx.config,
          managedAiConnection: { ...ctx.config.managedAiConnection, identity: "other-account", sessionIdentity: "other-account" }, env: { CODEX_HOME: secondHome, OPENAI_API_KEY: "" } },
          runtime: { sessionId: switched.sessionId!, sessionParams: oldShape, sessionDisplayId: switched.sessionId!, taskKey: "task-one" } });
        expect(legacy.resultJson).toMatchObject({ sessionReset: { code: "codex_ssh_session_state_unavailable" } });
        expect(await readFile(path.join(otherRemoteHome!, "sessions", "rollout.jsonl"), "utf8")).toBe("other conversation");
      }
      for (const dir of privateRoots) await expect(stat(dir)).rejects.toThrow("ENOENT");
    } finally {
      runChildProcess.mockImplementation(originalRun);
      runSshCommand.mockReset().mockResolvedValue({ stdout: Buffer.from("{}").toString("base64"), stderr: "" });
      syncDirectoryToSsh.mockReset().mockResolvedValue(undefined);
    }
  });

  it("stages only the selected agent subscription and returns SSH refreshes to that account", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-codex-selected-ssh-"));
    cleanupDirs.push(root);
    const workspace = path.join(root, "workspace"), home = path.join(root, "selected-account");
    await mkdir(workspace); await mkdir(home);
    const auth = (marker: string, last_refresh: string) => JSON.stringify({
      tokens: { account_id: "selected-account", access_token: `fixture-access-${marker}`, refresh_token: `fixture-refresh-${marker}`, id_token: `fixture-id-${marker}` }, last_refresh,
    });
    await writeFile(path.join(home, "auth.json"), auth("before", "2000-01-01T00:00:00Z"), { mode: 0o600 });
    const refreshed = auth("after", new Date().toISOString());
    runSshCommand.mockImplementation(async (_spec, command) => ({ stdout: command?.includes("mktemp -d")
      ? "/tmp/paperclip-ssh-runtime.selected\n" : Buffer.from(refreshed).toString("base64"), stderr: "" }));
    try {
      await execute({ runId: "selected", agent: { id: "agent-1", companyId: "company-1", name: "Selected agent", adapterType: "codex_local", adapterConfig: {} },
        runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
        config: { engine: "cli", command: "codex", managedAiConnection: { identity: "selected-account", provider: "openai", method: "subscription" }, env: { CODEX_HOME: home, OPENAI_API_KEY: "" } },
        context: { paperclipWorkspace: { cwd: workspace, source: "project_primary" } },
        executionTransport: { remoteExecution: { useHostAuth: false, host: "127.0.0.1", port: 2222, username: "fixture", remoteCwd: "/workspace", remoteWorkspacePath: "/workspace", privateKey: null, knownHosts: null, strictHostKeyChecking: true } }, onLog: async () => {},
      });
      const invocation = runChildProcess.mock.calls[0] as unknown as [string, string, string[], { env: Record<string, string> }];
      expect(invocation[3].env).toMatchObject({ CODEX_HOME: "/tmp/paperclip-ssh-runtime.selected/home", HOME: "/tmp/paperclip-ssh-runtime.selected", OPENAI_API_KEY: "" });
      expect(await readFile(path.join(home, "auth.json"), "utf8")).toBe(refreshed);
      expect(runSshCommand).toHaveBeenCalledWith(expect.anything(), "rm -rf -- '/tmp/paperclip-ssh-runtime.selected'", expect.anything());
    } finally {
      runSshCommand.mockReset().mockResolvedValue({ stdout: Buffer.from("{}").toString("base64"), stderr: "" });
    }
  });

  // STUDIO-0091: a run that carries its runtime skills (as the server sends every run) uses a GENERATED Codex home,
  // whose `auth.json` is a LINK to the file the server issued for the selected account (CODEX_HOME). The engine
  // refreshes its login in the private ssh runtime home; the copy-back must bring that refresh into the issued file,
  // which the server saves into the account's secret when the run ends, and leave the link a link. Every credential
  // here is FABRICATED (made-up tokens and account).
  it("brings an SSH refresh back into the issued credential through the generated home's link", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-codex-generated-ssh-"));
    cleanupDirs.push(root);
    const workspace = path.join(root, "workspace"), issued = path.join(root, "issued-home");
    await mkdir(workspace); await mkdir(issued);
    const auth = (marker: string, last_refresh: string) => JSON.stringify({
      tokens: { account_id: "selected-account", access_token: `fixture-access-${marker}`, refresh_token: `fixture-refresh-${marker}`, id_token: `fixture-id-${marker}` }, last_refresh,
    });
    await writeFile(path.join(issued, "auth.json"), auth("before", "2000-01-01T00:00:00Z"), { mode: 0o600 });
    const refreshed = auth("after", new Date().toISOString());
    runSshCommand.mockImplementation(async (_spec, command) => ({ stdout: command?.includes("mktemp -d")
      ? "/tmp/paperclip-ssh-runtime.generated\n" : Buffer.from(refreshed).toString("base64"), stderr: "" }));
    const previousHome = process.env.PAPERCLIP_HOME;
    process.env.PAPERCLIP_HOME = path.join(root, "paperclip-home");
    try {
      await execute({ runId: "generated", agent: { id: "agent-1", companyId: "company-1", name: "Selected agent", adapterType: "codex_local", adapterConfig: {} },
        runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
        config: { engine: "cli", command: "codex", paperclipRuntimeSkills: [],
          managedAiConnection: { identity: "selected-account", provider: "openai", method: "subscription" }, env: { CODEX_HOME: issued, OPENAI_API_KEY: "" } },
        context: { paperclipWorkspace: { cwd: workspace, source: "project_primary" } },
        executionTransport: { remoteExecution: { useHostAuth: false, host: "127.0.0.1", port: 2222, username: "fixture", remoteCwd: "/workspace", remoteWorkspacePath: "/workspace", privateKey: null, knownHosts: null, strictHostKeyChecking: true } }, onLog: async () => {},
      });
      const invocation = runChildProcess.mock.calls[0] as unknown as [string, string, string[], { env: Record<string, string> }];
      expect(invocation[3].env).toMatchObject({ CODEX_HOME: "/tmp/paperclip-ssh-runtime.generated/home" });
      const generatedRoot = path.join(resolveManagedCodexHomeDir(process.env, "company-1"), "skill-runtimes", "agent-1");
      const generatedHomes = await readdir(generatedRoot);
      expect(generatedHomes).toHaveLength(1);
      const generatedAuth = path.join(generatedRoot, generatedHomes[0]!, "auth.json");
      expect((await lstat(generatedAuth)).isSymbolicLink()).toBe(true);
      expect(await realpath(generatedAuth)).toBe(await realpath(path.join(issued, "auth.json")));
      expect(await readFile(path.join(issued, "auth.json"), "utf8")).toBe(refreshed);
      expect(runSshCommand).toHaveBeenCalledWith(expect.anything(), "rm -rf -- '/tmp/paperclip-ssh-runtime.generated'", expect.anything());
    } finally {
      if (previousHome === undefined) delete process.env.PAPERCLIP_HOME;
      else process.env.PAPERCLIP_HOME = previousHome;
      runSshCommand.mockReset().mockResolvedValue({ stdout: Buffer.from("{}").toString("base64"), stderr: "" });
    }
  });

  it("prepares the workspace, syncs CODEX_HOME, and restores workspace changes for remote SSH execution", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-codex-remote-"));
    cleanupDirs.push(rootDir);
    const workspaceDir = path.join(rootDir, "workspace");
    const codexHomeDir = path.join(rootDir, "codex-home");
    const managedRemoteWorkspace = "/remote/workspace/.paperclip-runtime/runs/run-1/workspace";
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(codexHomeDir, { recursive: true });
    await writeFile(path.join(rootDir, "instructions.md"), "Use the remote workspace.\n", "utf8");
    await writeFile(path.join(codexHomeDir, "auth.json"), "{}", "utf8");
    const alternateWorkspaceDir = path.join(rootDir, "alternate-workspace");
    await mkdir(alternateWorkspaceDir, { recursive: true });

    await execute({
      runId: "run-1",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "CodexCoder",
        adapterType: "codex_local",
        adapterConfig: {},
      },
      runtime: {
        sessionId: null,
        sessionParams: null,
        sessionDisplayId: null,
        taskKey: null,
      },
      config: {
        engine: "cli",
        command: "codex",
        env: {
          CODEX_HOME: codexHomeDir,
        },
      },
      context: {
        paperclipWorkspace: {
          cwd: workspaceDir,
          source: "project_primary",
          strategy: "git_worktree",
          workspaceId: "workspace-1",
          repoUrl: "https://github.com/paperclipai/paperclip.git",
          repoRef: "main",
          branchName: "feature/remote-codex",
          worktreePath: workspaceDir,
        },
        paperclipWorkspaces: [
          {
            workspaceId: "workspace-1",
            cwd: workspaceDir,
            repoUrl: "https://github.com/paperclipai/paperclip.git",
            repoRef: "main",
          },
          {
            workspaceId: "workspace-2",
            cwd: alternateWorkspaceDir,
            repoUrl: "https://github.com/paperclipai/paperclip.git",
            repoRef: "feature/other",
          },
        ],
      },
      executionTransport: {
        remoteExecution: {
          host: "127.0.0.1",
          port: 2222,
          username: "fixture",
          remoteWorkspacePath: "/remote/workspace",
          remoteCwd: "/remote/workspace",
          privateKey: "PRIVATE KEY",
          knownHosts: "[127.0.0.1]:2222 ssh-ed25519 AAAA",
          strictHostKeyChecking: true,
        },
      },
      onLog: async () => {},
    });

    expect(prepareWorkspaceForSshExecution).toHaveBeenCalledTimes(1);
    expect(prepareWorkspaceForSshExecution).toHaveBeenCalledWith(expect.objectContaining({
      localDir: workspaceDir,
      remoteDir: managedRemoteWorkspace,
    }));
    expect(syncDirectoryToSsh).toHaveBeenCalledTimes(1);
    // The home asset now syncs a curated *staged* allowlist dir, not the raw
    // managed CODEX_HOME, and carries no `exclude` denylist.
    const homeSyncArgs = (syncDirectoryToSsh.mock.calls[0] as unknown[])?.[0] as {
      localDir: string;
      remoteDir: string;
      followSymlinks?: boolean;
      exclude?: string[];
    };
    expect(homeSyncArgs.localDir).not.toBe(codexHomeDir);
    expect(homeSyncArgs.localDir).toContain("paperclip-codex-home-sync");
    expect(homeSyncArgs.remoteDir).toBe(`${managedRemoteWorkspace}/.paperclip-runtime/codex/home`);
    expect(homeSyncArgs.followSymlinks).toBe(true);
    expect(homeSyncArgs.exclude).toBeUndefined();

    expect(runChildProcess).toHaveBeenCalledTimes(1);
    const call = runChildProcess.mock.calls[0] as unknown as
      | [string, string, string[], { env: Record<string, string>; remoteExecution?: { remoteCwd: string } | null }]
      | undefined;
    expect(call?.[2]).not.toContain("--skip-git-repo-check");
    expect(call?.[3].env.CODEX_HOME).toBe(`${managedRemoteWorkspace}/.paperclip-runtime/codex/home`);
    expect(call?.[3].env.PAPERCLIP_WORKSPACE_CWD).toBe(managedRemoteWorkspace);
    expect(call?.[3].env.PAPERCLIP_WORKSPACE_WORKTREE_PATH).toBeUndefined();
    expect(JSON.parse(call?.[3].env.PAPERCLIP_WORKSPACES_JSON ?? "[]")).toEqual([
      {
        workspaceId: "workspace-1",
        cwd: managedRemoteWorkspace,
        repoUrl: "https://github.com/paperclipai/paperclip.git",
        repoRef: "main",
      },
      {
        workspaceId: "workspace-2",
        repoUrl: "https://github.com/paperclipai/paperclip.git",
        repoRef: "feature/other",
      },
    ]);
    expect(call?.[3].env.PAPERCLIP_API_URL).toBe("http://127.0.0.1:4310");
    expect(call?.[3].env.PAPERCLIP_API_BRIDGE_MODE).toBe("queue_v1");
    expect(call?.[3].remoteExecution?.remoteCwd).toBe(managedRemoteWorkspace);
    expect(startAdapterExecutionTargetPaperclipBridge).toHaveBeenCalledTimes(1);
    expect(restoreWorkspaceFromSshExecution).toHaveBeenCalledTimes(1);
    expect(restoreWorkspaceFromSshExecution).toHaveBeenCalledWith(expect.objectContaining({
      localDir: workspaceDir,
      remoteDir: managedRemoteWorkspace,
    }));
    // The copy-mode run directory is removed last: after the workspace
    // copy-back and after the auth copy-back has read the remote auth.json.
    const sshCommands = runSshCommand.mock.calls.map((entry) => String((entry as unknown[])[1]));
    const removal =
      "test ! -L '/remote/workspace/.paperclip-runtime/runs/run-1' && rm -rf -- '/remote/workspace/.paperclip-runtime/runs/run-1'";
    expect(sshCommands.filter((command) => command.includes("rm -rf"))).toEqual([removal]);
    // The official remote file read first checks the file exists; the read itself still ends in base64 < <file>.
    const authReadIndex = sshCommands.findIndex((command) =>
      command.includes(`base64 < '${managedRemoteWorkspace}/.paperclip-runtime/codex/home/auth.json'`));
    const removalIndex = sshCommands.indexOf(removal);
    expect(authReadIndex).toBeGreaterThanOrEqual(0);
    expect(authReadIndex).toBeLessThan(removalIndex);
    expect(restoreWorkspaceFromSshExecution.mock.invocationCallOrder[0]!).toBeLessThan(
      runSshCommand.mock.invocationCallOrder[removalIndex]!,
    );
  });

  it("stages only the allowlist into the home asset: keeps config.toml/skills/auth, drops session+sqlite state, no exclude", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-codex-allowlist-"));
    cleanupDirs.push(rootDir);
    const workspaceDir = path.join(rootDir, "workspace");
    const codexHomeDir = path.join(rootDir, "codex-home");
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(codexHomeDir, { recursive: true });

    // Seed the managed home with the files Codex needs (config.toml carries a
    // provider-routing block; skills injected) plus large runtime decoys the
    // old 4-name denylist missed.
    await writeFile(path.join(codexHomeDir, "auth.json"), '{"tokens":{"account_id":"a","refresh_token":"r"}}', "utf8");
    await writeFile(
      path.join(codexHomeDir, "config.toml"),
      'model_provider = "bifrost"\n\n[model_providers.bifrost]\nname = "bifrost"\n',
      "utf8",
    );
    await writeFile(path.join(codexHomeDir, "instructions.md"), "hi\n", "utf8");
    await mkdir(path.join(codexHomeDir, "skills", "demo"), { recursive: true });
    await writeFile(path.join(codexHomeDir, "skills", "demo", "SKILL.md"), "# demo\n", "utf8");
    // Decoys:
    await writeFile(path.join(codexHomeDir, "logs_2.sqlite"), "x", "utf8");
    await writeFile(path.join(codexHomeDir, "state_5.sqlite"), "x", "utf8");
    await mkdir(path.join(codexHomeDir, "sessions"), { recursive: true });
    await writeFile(path.join(codexHomeDir, "sessions", "rollout.jsonl"), "x", "utf8");
    await mkdir(path.join(codexHomeDir, "tmp"), { recursive: true });
    await symlink("/usr/bin/env", path.join(codexHomeDir, "tmp", "arg0"));

    // Snapshot the staged dir contents at sync time — execute() removes the
    // staged temp dir on teardown, so we cannot read it after execute returns.
    let stagedSnapshot:
      | { localDir: string; entries: string[]; skillEntries: string[]; configToml: string; authJson: string }
      | null = null;
    (syncDirectoryToSsh as unknown as {
      mockImplementationOnce: (fn: (args: { localDir: string }) => Promise<void>) => void;
    }).mockImplementationOnce(async (args: { localDir: string }) => {
      const entries = (await readdir(args.localDir)).sort();
      const skillEntries = entries.includes("skills")
        ? (await readdir(path.join(args.localDir, "skills"))).sort()
        : [];
      const configToml = entries.includes("config.toml")
        ? await readFile(path.join(args.localDir, "config.toml"), "utf8")
        : "";
      const authJson = entries.includes("auth.json")
        ? await readFile(path.join(args.localDir, "auth.json"), "utf8")
        : "";
      stagedSnapshot = { localDir: args.localDir, entries, skillEntries, configToml, authJson };
    });

    await execute({
      runId: "run-allowlist",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "CodexCoder",
        adapterType: "codex_local",
        adapterConfig: {},
      },
      runtime: {
        sessionId: null,
        sessionParams: null,
        sessionDisplayId: null,
        taskKey: null,
      },
      config: {
        engine: "cli",
        command: "codex",
        env: {
          CODEX_HOME: codexHomeDir,
        },
      },
      context: {
        paperclipWorkspace: {
          cwd: workspaceDir,
          source: "project_primary",
        },
      },
      executionTransport: {
        remoteExecution: {
          host: "127.0.0.1",
          port: 2222,
          username: "fixture",
          remoteWorkspacePath: "/remote/workspace",
          remoteCwd: "/remote/workspace",
          privateKey: "PRIVATE KEY",
          knownHosts: "[127.0.0.1]:2222 ssh-ed25519 AAAA",
          strictHostKeyChecking: true,
        },
      },
      onLog: async () => {},
    });

    expect(stagedSnapshot).not.toBeNull();
    const snap = stagedSnapshot as unknown as {
      localDir: string;
      entries: string[];
      skillEntries: string[];
      configToml: string;
      authJson: string;
    };
    // Allowlist present; decoys gone.
    expect(snap.entries).toEqual(
      ["auth.json", "config.json", "config.toml", "instructions.md", "skills"]
        .filter((e) => e !== "config.json") // no config.json was seeded
        .sort(),
    );
    for (const decoy of ["logs_2.sqlite", "state_5.sqlite", "sessions", "tmp", "plugins"]) {
      expect(snap.entries).not.toContain(decoy);
    }
    // Phase-3 behavioral invariants: provider routing + skills + auth survive staging.
    expect(snap.configToml).toContain("[model_providers.bifrost]");
    expect(snap.configToml).toContain("model_provider");
    expect(snap.skillEntries).toContain("demo");
    expect(snap.authJson).toContain("refresh_token");

    // The staged temp dir is removed after execute completes (cleanup on teardown).
    await expect(readdir(snap.localDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not resume saved Codex sessions for remote SSH execution without a matching remote identity", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-codex-remote-resume-"));
    cleanupDirs.push(rootDir);
    const workspaceDir = path.join(rootDir, "workspace");
    const codexHomeDir = path.join(rootDir, "codex-home");
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(codexHomeDir, { recursive: true });
    await writeFile(path.join(codexHomeDir, "auth.json"), "{}", "utf8");

    await execute({
      runId: "run-ssh-no-resume",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "CodexCoder",
        adapterType: "codex_local",
        adapterConfig: {},
      },
      runtime: {
        sessionId: "session-123",
        sessionParams: {
          sessionId: "session-123",
          cwd: "/remote/workspace",
        },
        sessionDisplayId: "session-123",
        taskKey: null,
      },
      config: {
        engine: "cli",
        command: "codex",
        env: {
          CODEX_HOME: codexHomeDir,
        },
      },
      context: {
        paperclipWorkspace: {
          cwd: workspaceDir,
          source: "project_primary",
        },
      },
      executionTransport: {
        remoteExecution: {
          host: "127.0.0.1",
          port: 2222,
          username: "fixture",
          remoteWorkspacePath: "/remote/workspace",
          remoteCwd: "/remote/workspace",
          privateKey: "PRIVATE KEY",
          knownHosts: "[127.0.0.1]:2222 ssh-ed25519 AAAA",
          strictHostKeyChecking: true,
        },
      },
      onLog: async () => {},
    });

    expect(runChildProcess).toHaveBeenCalledTimes(1);
    const call = runChildProcess.mock.calls[0] as unknown as [string, string, string[]] | undefined;
    expect(call?.[2].slice(call[2].indexOf("exec"))).toEqual([
      "exec",
      "--json",
      "--dangerously-bypass-approvals-and-sandbox",
      "-",
    ]);
  });

  it("resumes saved Codex sessions for remote SSH execution when the remote identity matches", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-codex-remote-resume-match-"));
    cleanupDirs.push(rootDir);
    const workspaceDir = path.join(rootDir, "workspace");
    const codexHomeDir = path.join(rootDir, "codex-home");
    const managedRemoteWorkspace = "/remote/workspace/.paperclip-runtime/runs/run-ssh-resume/workspace";
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(codexHomeDir, { recursive: true });
    await writeFile(path.join(codexHomeDir, "auth.json"), "{}", "utf8");

    await execute({
      runId: "run-ssh-resume",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "CodexCoder",
        adapterType: "codex_local",
        adapterConfig: {},
      },
      runtime: {
        sessionId: "session-123",
        sessionParams: {
          sessionId: "session-123",
          cwd: managedRemoteWorkspace,
          remoteExecution: {
            transport: "ssh",
            host: "127.0.0.1",
            port: 2222,
            username: "fixture",
            remoteCwd: managedRemoteWorkspace,
          },
        },
        sessionDisplayId: "session-123",
        taskKey: null,
      },
      config: {
        engine: "cli",
        command: "codex",
        env: {
          CODEX_HOME: codexHomeDir,
        },
      },
      context: {
        paperclipWorkspace: {
          cwd: workspaceDir,
          source: "project_primary",
        },
      },
      executionTransport: {
        remoteExecution: {
          host: "127.0.0.1",
          port: 2222,
          username: "fixture",
          remoteWorkspacePath: "/remote/workspace",
          remoteCwd: "/remote/workspace",
          privateKey: "PRIVATE KEY",
          knownHosts: "[127.0.0.1]:2222 ssh-ed25519 AAAA",
          strictHostKeyChecking: true,
        },
      },
      onLog: async () => {},
    });

    expect(runChildProcess).toHaveBeenCalledTimes(1);
    const call = runChildProcess.mock.calls[0] as unknown as [string, string, string[]] | undefined;
    expect(call?.[2].slice(call[2].indexOf("exec"))).toEqual([
      "exec",
      "--json",
      "--dangerously-bypass-approvals-and-sandbox",
      "resume",
      "session-123",
      "-",
    ]);
  });

  it("uses the provider-neutral execution target contract for remote SSH execution", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-codex-target-"));
    cleanupDirs.push(rootDir);
    const workspaceDir = path.join(rootDir, "workspace");
    const codexHomeDir = path.join(rootDir, "codex-home");
    const managedRemoteWorkspace = "/remote/workspace/.paperclip-runtime/runs/run-target/workspace";
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(codexHomeDir, { recursive: true });
    await writeFile(path.join(codexHomeDir, "auth.json"), "{}", "utf8");

    await execute({
      runId: "run-target",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "CodexCoder",
        adapterType: "codex_local",
        adapterConfig: {},
      },
      runtime: {
        sessionId: "session-123",
        sessionParams: {
          sessionId: "session-123",
          cwd: managedRemoteWorkspace,
          remoteExecution: {
            transport: "ssh",
            host: "127.0.0.1",
            port: 2222,
            username: "fixture",
            remoteCwd: managedRemoteWorkspace,
          },
        },
        sessionDisplayId: "session-123",
        taskKey: null,
      },
      config: {
        engine: "cli",
        command: "codex",
        env: {
          CODEX_HOME: codexHomeDir,
        },
      },
      context: {
        paperclipWorkspace: {
          cwd: workspaceDir,
          source: "project_primary",
        },
      },
      executionTarget: {
        kind: "remote",
        transport: "ssh",
        remoteCwd: "/remote/workspace",
        spec: {
          host: "127.0.0.1",
          port: 2222,
          username: "fixture",
          remoteWorkspacePath: "/remote/workspace",
          remoteCwd: "/remote/workspace",
          privateKey: "PRIVATE KEY",
          knownHosts: "[127.0.0.1]:2222 ssh-ed25519 AAAA",
          strictHostKeyChecking: true,
        },
      },
      onLog: async () => {},
    });

    expect(syncDirectoryToSsh).toHaveBeenCalledTimes(1);
    expect(runChildProcess).toHaveBeenCalledTimes(1);
    const call = runChildProcess.mock.calls[0] as unknown as
      | [string, string, string[], { env: Record<string, string>; remoteExecution?: { remoteCwd: string } | null }]
      | undefined;
    expect(call?.[2].slice(call[2].indexOf("exec"))).toEqual([
      "exec",
      "--json",
      "--dangerously-bypass-approvals-and-sandbox",
      "resume",
      "session-123",
      "-",
    ]);
    expect(call?.[3].env.CODEX_HOME).toBe(`${managedRemoteWorkspace}/.paperclip-runtime/codex/home`);
    expect(call?.[3].remoteExecution?.remoteCwd).toBe(managedRemoteWorkspace);
  });

  it("runs in place at the authoritative root without archive prepare or restore", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-codex-in-place-"));
    cleanupDirs.push(rootDir);
    const workspaceDir = path.join(rootDir, "workspace");
    const codexHomeDir = path.join(rootDir, "codex-home");
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(codexHomeDir, { recursive: true });
    await writeFile(path.join(codexHomeDir, "auth.json"), "{}", "utf8");

    await execute({
      runId: "run-in-place",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "CodexCoder",
        adapterType: "codex_local",
        adapterConfig: {},
      },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: { engine: "cli", command: "codex", env: { CODEX_HOME: codexHomeDir } },
      context: {
        paperclipWorkspace: {
          cwd: workspaceDir,
          source: "task_session",
        },
      },
      executionTarget: {
        kind: "remote",
        transport: "ssh",
        remoteCwd: "/copied/workspace",
        workspaceRealization: {
          mode: "in_place",
          authoritativeRoot: "/app",
          pathAliases: [],
          outboundRestorePaths: [],
        },
        spec: {
          host: "127.0.0.1",
          port: 2222,
          username: "fixture",
          remoteWorkspacePath: "/app",
          remoteCwd: "/app",
          privateKey: "PRIVATE KEY",
          knownHosts: "[127.0.0.1]:2222 ssh-ed25519 AAAA",
          strictHostKeyChecking: true,
        },
      },
      onLog: async () => {},
    });

    expect(prepareWorkspaceForSshExecution).not.toHaveBeenCalled();
    expect(syncDirectoryToSsh).toHaveBeenCalledTimes(1);
    expect(restoreWorkspaceFromSshExecution).not.toHaveBeenCalled();
    const homeSyncArgs = (syncDirectoryToSsh.mock.calls[0] as unknown[])?.[0] as {
      localDir: string;
      remoteDir: string;
    };
    expect(homeSyncArgs.localDir).toContain("paperclip-codex-home-sync");
    expect(homeSyncArgs.remoteDir).toBe("/app/.paperclip-runtime/codex/home");
    const call = runChildProcess.mock.calls[0] as unknown as
      | [string, string, string[], { env: Record<string, string>; remoteExecution?: { remoteCwd: string } | null }]
      | undefined;
    expect(call?.[3].env.PAPERCLIP_WORKSPACE_CWD).toBe("/app");
    expect(call?.[3].env.PAPERCLIP_WORKSPACE_REALIZATION_MODE).toBe("in_place");
    expect(call?.[3].env.PAPERCLIP_WORKSPACE_AUTHORITATIVE_ROOT).toBe("/app");
    expect(call?.[3].env.CODEX_HOME).toBe("/app/.paperclip-runtime/codex/home");
    expect(call?.[3].remoteExecution?.remoteCwd).toBe("/app");
  });

  it("reselects the full assignment and bootstrap guidance after a failed resume", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-codex-cli-fallback-context-"));
    cleanupDirs.push(rootDir);
    const workspaceDir = path.join(rootDir, "workspace");
    await mkdir(workspaceDir, { recursive: true });

    runChildProcess
      .mockResolvedValueOnce({
        exitCode: 1,
        signal: null,
        timedOut: false,
        stdout: "",
        stderr: "unknown thread id session-old",
        pid: 123,
        startedAt: new Date().toISOString(),
      })
      .mockResolvedValueOnce({
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: [
          JSON.stringify({ type: "thread.started", thread_id: "session-fresh" }),
          JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }),
        ].join("\\n"),
        stderr: "",
        pid: 124,
        startedAt: new Date().toISOString(),
      });

    await execute({
      runId: "run-codex-cli-fallback-context",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "Codex Coder",
        adapterType: "codex_local",
        adapterConfig: {},
      },
      runtime: {
        sessionId: "session-old",
        sessionParams: { sessionId: "session-old", cwd: workspaceDir },
        sessionDisplayId: "session-old",
        taskKey: null,
      },
      config: {
        engine: "cli",
        command: "codex",
        env: { OPENAI_API_KEY: "fixture-openai-key" },
      },
      context: {
        ...createPromptContextFixture(),
        paperclipWorkspace: { cwd: workspaceDir, source: "project_primary" },
      },
      onLog: async () => {},
    });

    expect(runChildProcess).toHaveBeenCalledTimes(2);
    const first = (runChildProcess.mock.calls[0] as unknown as [string, string, string[], { stdin?: string }])[3]?.stdin ?? "";
    const retry = (runChildProcess.mock.calls[1] as unknown as [string, string, string[], { stdin?: string }])[3]?.stdin ?? "";
    expect(first).toContain("## Compact assignment");
    expect(first).not.toContain("Explain the next step before starting work.");
    expect(retry).toContain("## Owned assignment");
    expect(retry).toContain("Explain the next step before starting work.");
    expect(retry).not.toContain("## Compact assignment");
    expect(retry.indexOf("comment-first")).toBeLessThan(retry.indexOf("comment-second"));
    expect(retry.split("Append the same ledger entry.")).toHaveLength(3);
  });


  it("stops the kept bridge when a prepared run is cancelled without a provider stop receipt", async () => {
    // Production case: the operator cancels, the wrapper raises without calling
    // onProcessStopped (worker unreachable). The bridge must not keep polling.
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const bridgeStop = vi.fn(async () => {});
    startAdapterExecutionTargetPaperclipBridge.mockResolvedValueOnce({
      env: {
        PAPERCLIP_API_URL: "http://127.0.0.1:4310",
        PAPERCLIP_API_KEY: "bridge-token",
        PAPERCLIP_API_BRIDGE_MODE: "queue_v1",
      },
      stop: bridgeStop,
    });
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-codex-remote-cancel-"));
    cleanupDirs.push(rootDir);
    const workspaceDir = path.join(rootDir, "workspace");
    const codexHomeDir = path.join(rootDir, "codex-home");
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(codexHomeDir, { recursive: true });
    await writeFile(path.join(codexHomeDir, "auth.json"), "{}", "utf8");
    const controller = new AbortController();
    const codexPreparedProcess = vi.fn(async () => {
      controller.abort(new Error("operator cancel"));
      throw new Error("router_cancelled");
    });

    await expect(execute({
      runId: "run-ssh-prepared-cancel",
      agent: { id: "agent-1", companyId: "company-1", name: "CodexCoder", adapterType: "codex_local", adapterConfig: {} },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: { engine: "cli", command: "codex", experimentalLiveSteering: true, env: { CODEX_HOME: codexHomeDir } },
      context: { paperclipWorkspace: { cwd: workspaceDir, source: "project_primary" } },
      executionTransport: {
        remoteExecution: {
          host: "127.0.0.1",
          port: 2222,
          username: "fixture",
          remoteWorkspacePath: "/remote/workspace",
          remoteCwd: "/remote/workspace",
          privateKey: "PRIVATE KEY",
          knownHosts: "[127.0.0.1]:2222 ssh-ed25519 AAAA",
          strictHostKeyChecking: true,
        },
      },
      registerInteractiveControl: () => () => {},
      codexPreparedProcess,
      signal: controller.signal,
      onLog: async () => {},
    })).rejects.toThrow(/router_cancelled/);

    expect(codexPreparedProcess).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(bridgeStop).toHaveBeenCalledTimes(1));
    expect(restoreWorkspaceFromSshExecution).not.toHaveBeenCalled();
  });

  // STUDIO-0097: a prepared run announces its engine when it started, and when it is cancelled hands what it saw of
  // the engine's stop with the stop callback; the adapter passes both on to the host as they are, before the process
  // returns.
  it("passes the engine's announcement and what a cancelled prepared run hands with the stop callback on to the host", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const bridgeStop = vi.fn(async () => {});
    startAdapterExecutionTargetPaperclipBridge.mockResolvedValueOnce({
      env: {
        PAPERCLIP_API_URL: "http://127.0.0.1:4310",
        PAPERCLIP_API_KEY: "bridge-token",
        PAPERCLIP_API_BRIDGE_MODE: "queue_v1",
      },
      stop: bridgeStop,
    });
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-codex-remote-proof-"));
    cleanupDirs.push(rootDir);
    const workspaceDir = path.join(rootDir, "workspace");
    const codexHomeDir = path.join(rootDir, "codex-home");
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(codexHomeDir, { recursive: true });
    await writeFile(path.join(codexHomeDir, "auth.json"), "{}", "utf8");
    const controller = new AbortController();
    const proof = { schema: "paperclip.provider-stop-proof.v1", runId: "run-ssh-prepared-proof", providerPid: 4321 };
    const order: string[] = [];
    const onProviderStopProof = vi.fn(async (value: unknown) => {
      await new Promise(resolve => setTimeout(resolve, 20));
      order.push(`host:${JSON.stringify(value)}`);
    });
    const announcement = { schema: "paperclip.provider-identity.v1", runId: "run-ssh-prepared-proof", providerPid: 4321,
      providerStartedAt: "2026-11-23T10:00:00Z" };
    const onProviderIdentity = vi.fn(async (value: unknown) => {
      await new Promise(resolve => setTimeout(resolve, 20));
      order.push(`announced:${JSON.stringify(value)}`);
    });
    const codexPreparedProcess = vi.fn(async (prepared: { options: { onProcessStopped?: (proof?: unknown) => void | Promise<void>;
      onProviderStarted?: (identity: unknown) => void | Promise<void> } }) => {
      await prepared.options.onProviderStarted?.(announcement);
      controller.abort(new Error("operator cancel"));
      await prepared.options.onProcessStopped?.(proof);
      order.push("process returns");
      throw new Error("router_cancelled");
    });

    await expect(execute({
      runId: "run-ssh-prepared-proof",
      agent: { id: "agent-1", companyId: "company-1", name: "CodexCoder", adapterType: "codex_local", adapterConfig: {} },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: { engine: "cli", command: "codex", experimentalLiveSteering: true, env: { CODEX_HOME: codexHomeDir } },
      context: { paperclipWorkspace: { cwd: workspaceDir, source: "project_primary" } },
      executionTransport: {
        remoteExecution: {
          host: "127.0.0.1",
          port: 2222,
          username: "fixture",
          remoteWorkspacePath: "/remote/workspace",
          remoteCwd: "/remote/workspace",
          privateKey: "PRIVATE KEY",
          knownHosts: "[127.0.0.1]:2222 ssh-ed25519 AAAA",
          strictHostKeyChecking: true,
        },
      },
      registerInteractiveControl: () => () => {},
      codexPreparedProcess,
      onProviderStopProof,
      onProviderIdentity,
      signal: controller.signal,
      onLog: async () => {},
    })).rejects.toThrow(/router_cancelled/);

    expect(order).toEqual([`announced:${JSON.stringify(announcement)}`, `host:${JSON.stringify(proof)}`, "process returns"]);
  });

  // STUDIO-0075: the session the worker router returns for a cut run carries the folder of the task on the machine and
  // the machine's ssh identity. The existing rule decides whether the next run resumes it; these cases pin that rule on
  // that shape, and that the run's log says why a saved session is not resumed.
  describe("a session saved for a cut run, in the worker router's shape", () => {
    const FOLDER = "/remote/workspace/.paperclip-runtime/runs/run-ssh-kept/workspace";
    const SAVED = { transport: "ssh", host: "127.0.0.1", port: 2222, username: "fixture", remoteCwd: FOLDER };
    async function nextRun(saved: { cwd?: string; remoteExecution?: Record<string, unknown> }) {
      const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-codex-remote-kept-"));
      cleanupDirs.push(rootDir);
      const workspaceDir = path.join(rootDir, "workspace");
      const codexHomeDir = path.join(rootDir, "codex-home");
      await mkdir(workspaceDir, { recursive: true });
      await mkdir(codexHomeDir, { recursive: true });
      await writeFile(path.join(codexHomeDir, "auth.json"), "{}", "utf8");
      const logs: string[] = [];
      await execute({
        runId: "run-ssh-kept",
        agent: { id: "agent-1", companyId: "company-1", name: "CodexCoder", adapterType: "codex_local", adapterConfig: {} },
        runtime: { sessionId: "thread-kept", sessionParams: { sessionId: "thread-kept", ...saved }, sessionDisplayId: "thread-kept", taskKey: null },
        config: { engine: "cli", command: "codex", env: { CODEX_HOME: codexHomeDir } },
        context: { paperclipWorkspace: { cwd: workspaceDir, source: "project_primary" } },
        executionTransport: { remoteExecution: { host: "127.0.0.1", port: 2222, username: "fixture",
          remoteWorkspacePath: "/remote/workspace", remoteCwd: "/remote/workspace", privateKey: "PRIVATE KEY",
          knownHosts: "[127.0.0.1]:2222 ssh-ed25519 AAAA", strictHostKeyChecking: true } },
        onLog: async (_stream: string, chunk: string) => { logs.push(chunk); },
      } as never);
      const call = runChildProcess.mock.calls.at(-1) as unknown as [string, string, string[]];
      return { args: call[2].slice(call[2].indexOf("exec")), logs: logs.join("") };
    }
    const NOT_RESUMED = /Codex session "thread-kept" does not match the current remote execution identity and will not be resumed/;

    it("is resumed on the same machine and folder", async () => {
      const next = await nextRun({ cwd: FOLDER, remoteExecution: SAVED });
      expect(next.args).toEqual(["exec", "--json", "--dangerously-bypass-approvals-and-sandbox", "resume", "thread-kept", "-"]);
      expect(next.logs).not.toMatch(NOT_RESUMED);
    });

    it("is not resumed on another machine, and the run's log says so", async () => {
      const next = await nextRun({ cwd: FOLDER, remoteExecution: { ...SAVED, host: "10.0.0.9" } });
      expect(next.args).not.toContain("resume");
      expect(next.logs).toMatch(NOT_RESUMED);
    });

    it("is not resumed in another folder, and the run's log says so", async () => {
      const elsewhere = "/remote/elsewhere";
      const next = await nextRun({ cwd: elsewhere, remoteExecution: { ...SAVED, remoteCwd: elsewhere } });
      expect(next.args).not.toContain("resume");
      expect(next.logs).toMatch(NOT_RESUMED);
    });

    // A session saved with neither its folder nor its machine names no place: on a remote machine it is not resumed.
    it("is not resumed when it was saved without its folder and its machine", async () => {
      const next = await nextRun({});
      expect(next.args).not.toContain("resume");
    });

    it("a port saved as a string of digits is the same port; any other string is not", async () => {
      const digits = await nextRun({ cwd: FOLDER, remoteExecution: { ...SAVED, port: "2222" } });
      expect(digits.args).toContain("resume");
      const other = await nextRun({ cwd: FOLDER, remoteExecution: { ...SAVED, port: "ssh" } });
      expect(other.args).not.toContain("resume");
      expect(other.logs).toMatch(NOT_RESUMED);
    });
  });

  // STUDIO-0179: an SSH target that says nothing of useHostAuth, as the worker router sends it and as an SSH environment
  // saved before the setting existed gives it, with an AI account. Its Codex home stays beside the work, so the
  // conversation is there at the next call, and HOME stays the remote user's (the tools of the machine read it). The
  // commands run in a real shell on temporary folders. Every credential here is FABRICATED.
  describe("an SSH run with an AI account and without useHostAuth", () => {
    const XDG_KEYS = ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"];
    const PRIVATE_ROOT = /^\/tmp\/paperclip-ssh-runtime\.[A-Za-z0-9]+$/;
    type Call = { args: string[]; env: Record<string, string>; home: string };
    type Provider = (call: Call) => Promise<void>;

    const credential = (marker: string, lastRefresh: string) => JSON.stringify({ tokens: {
      account_id: "selected", access_token: `fixture-access-${marker}`, refresh_token: `fixture-refresh-${marker}`, id_token: `fixture-id-${marker}`,
    }, last_refresh: lastRefresh });

    async function machine(options: { useHostAuth?: boolean; mode?: "in_place" | "copy" } = {}) {
      const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-codex-ssh-in-place-"));
      cleanupDirs.push(root);
      const machineRoot = path.join(root, "machine"), work = path.join(machineRoot, "TICKET-1", "1", "work");
      const userHome = path.join(root, "remote-user"), account = path.join(root, "account"), controller = path.join(root, "controller");
      for (const dir of [work, path.join(userHome, ".codex"), account, controller]) await mkdir(dir, { recursive: true });
      await writeFile(path.join(userHome, ".codex", "auth.json"), "fixture-remote-login");
      await writeFile(path.join(account, "auth.json"), credential("before", "2000-01-01T00:00:00Z"));
      const privateRoots: string[] = [];
      const env: NodeJS.ProcessEnv = { ...process.env, HOME: userHome };
      delete env.CODEX_HOME;
      runSshCommand.mockImplementation(async (_spec, command) => {
        const result = await promisify(execFile)("sh", ["-c", command!], { env });
        if (command!.includes("mktemp -d")) {
          privateRoots.push(result.stdout.trim());
          cleanupDirs.push(result.stdout.trim());
        }
        return result;
      });
      syncDirectoryToSsh.mockImplementation(async input => { await cp(input!.localDir, input!.remoteDir, { recursive: true, dereference: true }); });
      const calls: Call[] = [];
      const answer = (thread: string) => ({ exitCode: 0, signal: null, timedOut: false, stderr: "", pid: 123, startedAt: new Date().toISOString(),
        stdout: `${JSON.stringify({ type: "thread.started", thread_id: thread })}\n{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":1}}\n` });
      const note = async (args: string[], processEnv: Record<string, string>, provider?: Provider) => {
        const call = { args, env: processEnv, home: processEnv.CODEX_HOME! };
        calls.push(call);
        await provider?.(call);
      };
      const run = (runId: string, saved: Record<string, unknown> | null, provider?: Provider, extra: Record<string, unknown> = {}) => {
        runChildProcess.mockImplementation((async (...args: unknown[]) => {
          await note(args[2] as string[], (args[3] as { env: Record<string, string> }).env, provider);
          return answer("ssh-thread");
        }) as never);
        const { config, ...context } = extra;
        return execute({
          runId, agent: { id: "agent-1", companyId: "company-1", name: "Selected agent", adapterType: "codex_local", adapterConfig: {} },
          runtime: { sessionId: (saved?.sessionId as string) ?? null, sessionParams: saved, sessionDisplayId: (saved?.sessionId as string) ?? null, taskKey: "task-one" },
          config: { engine: "cli", command: "codex", managedAiConnection: { identity: `generation-${runId}`, sessionIdentity: "selected-account", provider: "openai", method: "subscription" },
            env: { CODEX_HOME: account, OPENAI_API_KEY: "" }, ...(config as Record<string, unknown> | undefined) },
          context: { paperclipWorkspace: { cwd: controller, source: "project_primary" } },
          executionTarget: { kind: "remote", transport: "ssh", remoteCwd: work,
            spec: { ...(options.useHostAuth === undefined ? {} : { useHostAuth: options.useHostAuth }), host: "127.0.0.1", port: 2222, username: "fixture",
              remoteCwd: work, remoteWorkspacePath: machineRoot, privateKey: null, knownHosts: null, strictHostKeyChecking: true },
            workspaceRealization: { mode: options.mode ?? "in_place", authoritativeRoot: work, pathAliases: [], outboundRestorePaths: [] } },
          onLog: async () => {}, ...context,
        } as never);
      };
      /** What the server stores between two calls: the session parameters through the adapter's own codec. */
      const stored = (params: Record<string, unknown> | null | undefined) =>
        sessionCodec.deserialize(JSON.parse(JSON.stringify(sessionCodec.serialize(params!))))!;
      return { machineRoot, work, account, userHome, privateRoots, calls, note, run, stored, home: path.join(work, ".paperclip-runtime", "codex", "home"),
        conversations: path.join(machineRoot, ".paperclip-runtime", "codex", "conversations") };
    }

    let originalRun: ReturnType<typeof runChildProcess.getMockImplementation>;
    beforeEach(() => { originalRun = runChildProcess.getMockImplementation(); });
    afterEach(() => {
      runChildProcess.mockImplementation(originalRun!);
      runSshCommand.mockReset().mockResolvedValue({ stdout: Buffer.from("{}").toString("base64"), stderr: "" });
      syncDirectoryToSsh.mockReset().mockResolvedValue(undefined);
    });

    it("keeps its conversation beside the work across phases and wakes, without moving HOME", async () => {
      const m = await machine();
      const refreshed = credential("after", new Date().toISOString());
      const first = await m.run("run-one", null, async ({ home }) => {
        expect(JSON.parse(await readFile(path.join(home, "auth.json"), "utf8")).tokens.access_token).toBe("fixture-access-before");
        await mkdir(path.join(home, "sessions"));
        await writeFile(path.join(home, "sessions", "rollout.jsonl"), "phase 0\n");
        await writeFile(path.join(home, "state_5.sqlite"), "fixture native index");
        await writeFile(path.join(home, "auth.json"), refreshed);
      });
      expect(first.sessionId).toBe("ssh-thread");
      expect(first.sessionParams!.remoteExecution).toEqual({ transport: "ssh", host: "127.0.0.1", port: 2222, username: "fixture", remoteCwd: m.work });
      expect(m.calls[0]!.args).not.toContain("resume");
      // The login the engine refreshed on the machine went back to the account.
      expect(await readFile(path.join(m.account, "auth.json"), "utf8")).toBe(refreshed);

      // Phase 1 is a second call of the same run with what the first one returned; the next wake is another run.
      const phase = await m.run("run-one", first.sessionParams!, async call => {
        expect(await readFile(path.join(call.home, "sessions", "rollout.jsonl"), "utf8")).toBe("phase 0\n");
        await writeFile(path.join(call.home, "sessions", "rollout.jsonl"), "phase 0\nphase 1\n");
      });
      const saved = m.stored(phase.sessionParams);
      const wake = await m.run("run-two", saved, async call => {
        expect(await readFile(path.join(call.home, "auth.json"), "utf8")).toBe(refreshed);
        expect(await readFile(path.join(call.home, "sessions", "rollout.jsonl"), "utf8")).toBe("phase 0\nphase 1\n");
        expect(await readFile(path.join(call.home, "state_5.sqlite"), "utf8")).toBe("fixture native index");
      });
      expect(wake.sessionId).toBe("ssh-thread");
      expect(wake.resultJson).not.toHaveProperty("sessionReset");
      expect(m.calls).toHaveLength(3);
      for (const call of m.calls) {
        expect(call.home).toBe(m.home);
        for (const key of ["HOME", ...XDG_KEYS]) expect(call.env).not.toHaveProperty(key);
      }
      for (const call of m.calls.slice(1)) expect(call.args.slice(call.args.indexOf("resume"))).toEqual(["resume", "ssh-thread", "-"]);
      for (const result of [first, phase, wake]) {
        expect(result.sessionParams).not.toHaveProperty("sshCodexConversationId");
        expect(result.sessionParams).not.toHaveProperty("sshCodexAccountScope");
      }
      // Nothing is made outside the folder of the work, and the home stays there as a whole, its login included.
      expect(m.privateRoots).toEqual([]);
      await expect(stat(m.conversations)).rejects.toThrow("ENOENT");
      expect(await readdir(m.home)).toEqual(expect.arrayContaining(["auth.json", "sessions", "state_5.sqlite"]));
      expect(await readFile(path.join(m.userHome, ".codex", "auth.json"), "utf8")).toBe("fixture-remote-login");
    });

    it("resumes after a run cut without a stop proof, from the reduced session kept for it", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const m = await machine();
      const first = await m.run("run-one", null, async ({ home }) => {
        await mkdir(path.join(home, "sessions"));
        await writeFile(path.join(home, "sessions", "rollout.jsonl"), "first turn\n");
      });
      const controller = new AbortController();
      await expect(m.run("run-two", m.stored(first.sessionParams), undefined, {
        config: { experimentalLiveSteering: true }, registerInteractiveControl: () => () => {}, signal: controller.signal,
        codexPreparedProcess: async (prepared: { args: string[]; options: { env: Record<string, string> } }) => {
          await m.note(prepared.args, prepared.options.env, async call => {
            await writeFile(path.join(call.home, "sessions", "rollout.jsonl"), "first turn\ncut turn\n");
          });
          controller.abort(new Error("operator cancel"));
          throw new Error("router_cancelled");
        },
      })).rejects.toThrow(/router_cancelled/);

      // The router's session for a cut run: the thread, the folder and the machine, nothing else (STUDIO-0075).
      const reduced = { sessionId: "ssh-thread", cwd: m.work,
        remoteExecution: { transport: "ssh", host: "127.0.0.1", port: 2222, username: "fixture", remoteCwd: m.work } };
      const next = await m.run("run-three", m.stored(reduced), async call => {
        expect(await readFile(path.join(call.home, "sessions", "rollout.jsonl"), "utf8")).toBe("first turn\ncut turn\n");
      });
      expect(next.sessionId).toBe("ssh-thread");
      for (const call of m.calls.slice(1)) expect(call).toMatchObject({ home: m.home, args: expect.arrayContaining(["resume", "ssh-thread"]) });
      expect(m.privateRoots).toEqual([]);
    });

    it("moves HOME and XDG only for an explicit useHostAuth false, as before", async () => {
      const m = await machine({ useHostAuth: false });
      const result = await m.run("run-one", null);
      const { env, home } = m.calls[0]!;
      expect(home.startsWith(`${m.conversations}/`)).toBe(true);
      expect(env.HOME).toMatch(PRIVATE_ROOT);
      for (const key of XDG_KEYS) expect(env[key]!.startsWith(`${env.HOME}/`)).toBe(true);
      expect(result.sessionParams).toHaveProperty("sshCodexConversationId");
    });

    it("runs in the remote user's own Codex home on an explicit useHostAuth true, as before", async () => {
      const m = await machine({ useHostAuth: true });
      // As the server prepares it: with the remote login, no account is bound to the run.
      const result = await m.run("run-one", null, undefined, { config: { managedAiConnection: undefined, env: {} } });
      expect(m.calls[0]!.home).toBe(path.join(m.userHome, ".codex"));
      for (const key of ["HOME", ...XDG_KEYS]) expect(m.calls[0]!.env).not.toHaveProperty(key);
      expect(await readFile(path.join(m.userHome, ".codex", "auth.json"), "utf8")).toBe("fixture-remote-login");
      expect(result.sessionParams).not.toHaveProperty("sshCodexConversationId");
      await expect(stat(m.conversations)).rejects.toThrow("ENOENT");
    });

    it("keeps the Codex home in the run's own copy when the work is copied, and removes it with the copy", async () => {
      const m = await machine({ mode: "copy" });
      const result = await m.run("run-one", null);
      const { env, home } = m.calls[0]!;
      expect(home).toBe(path.join(m.work, ".paperclip-runtime", "runs", "run-one", "workspace", ".paperclip-runtime", "codex", "home"));
      for (const key of ["HOME", ...XDG_KEYS]) expect(env).not.toHaveProperty(key);
      expect(m.privateRoots).toEqual([]);
      expect(result.sessionParams).not.toHaveProperty("sshCodexConversationId");
      await expect(stat(home)).rejects.toThrow("ENOENT");
    });
  });
});
