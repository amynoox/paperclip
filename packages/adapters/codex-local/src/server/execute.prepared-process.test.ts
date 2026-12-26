import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdapterExecutionContext, CodexPreparedProcessInput } from "@paperclipai/adapter-utils";
import type { RunProcessResult } from "@paperclipai/adapter-utils/server-utils";

// The prepared-process boundary for live steering on the Codex CLI engine: the
// hook receives exactly the native launch, and every native cleanup (callback
// bridge, remote workspace, staged CODEX_HOME, observability profile and the
// managed config.toml) waits for the owner's proof that the provider stopped.
const {
  effects,
  runChildProcess,
  ensureCommandResolvable,
  resolveCommandForLogs,
  prepareWorkspaceForSshExecution,
  restoreWorkspaceFromSshExecution,
  runSshCommand,
  syncDirectoryToSsh,
  bridgeStop,
  startAdapterExecutionTargetPaperclipBridge,
} = vi.hoisted(() => {
  const effects: string[] = [];
  const bridgeStop = vi.fn(async () => { effects.push("bridge"); });
  return {
    effects,
    runChildProcess: vi.fn(async (_runId: string, _command: string, _args: string[]): Promise<RunProcessResult> => {
      throw new Error("runChildProcess has no fixture");
    }),
    ensureCommandResolvable: vi.fn(async () => undefined),
    resolveCommandForLogs: vi.fn(async () => "ssh://fixture@127.0.0.1:2222/remote/workspace :: codex"),
    prepareWorkspaceForSshExecution: vi.fn(async () => ({ gitBacked: false })),
    restoreWorkspaceFromSshExecution: vi.fn(async () => { effects.push("restore"); }),
    runSshCommand: vi.fn(async () => ({ stdout: Buffer.from("{}").toString("base64"), stderr: "" })),
    syncDirectoryToSsh: vi.fn(async (_input: { localDir: string; remoteDir: string }) => undefined),
    bridgeStop,
    startAdapterExecutionTargetPaperclipBridge: vi.fn(async () => ({
      env: {
        PAPERCLIP_API_URL: "http://127.0.0.1:4310",
        PAPERCLIP_API_KEY: "bridge-token",
        PAPERCLIP_API_BRIDGE_MODE: "queue_v1",
      },
      runLogTail: { fixture: true },
      stop: bridgeStop,
    })),
  };
});

vi.mock("@paperclipai/adapter-utils/server-utils", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/server-utils")>(
    "@paperclipai/adapter-utils/server-utils",
  );
  return { ...actual, ensureCommandResolvable, resolveCommandForLogs, runChildProcess };
});

vi.mock("@paperclipai/adapter-utils/ssh", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/ssh")>(
    "@paperclipai/adapter-utils/ssh",
  );
  return { ...actual, prepareWorkspaceForSshExecution, restoreWorkspaceFromSshExecution, runSshCommand, syncDirectoryToSsh };
});

vi.mock("@paperclipai/adapter-utils/execution-target", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/execution-target")>(
    "@paperclipai/adapter-utils/execution-target",
  );
  return { ...actual, startAdapterExecutionTargetPaperclipBridge };
});

import { buildProviderObservabilityLaunch } from "@paperclipai/adapter-utils/agent-observability";
import { CODEX_MAX_TURN_INPUT_CHARS } from "@paperclipai/adapter-utils/start-input-size";
import { createLongTaskContext } from "@paperclipai/adapter-utils/test-fixtures/long-task-context";
import { execute } from "./execute.js";
import { resolveManagedCodexHomeDir } from "./codex-home.js";
import * as serverModule from "./index.js";

const RUN = "run-codex-prepared";
const COMPANY = "company-1";
const THREAD = "thread-kept";
const REMOTE = `/remote/workspace/.paperclip-runtime/runs/${RUN}/workspace`;
const SHARED_CONFIG = 'model = "fixture-model"\n';
const STREAM = [
  { type: "thread.started", thread_id: THREAD },
  { type: "item.completed", item: { type: "agent_message", text: "fixture" } },
  { type: "turn.completed", usage: { input_tokens: 21, cached_input_tokens: 3, output_tokens: 7 } },
].map((line) => JSON.stringify(line)).join("\n") + "\n";

function processResult(overrides: Partial<RunProcessResult> = {}): RunProcessResult {
  return { exitCode: 0, signal: null, timedOut: false, stdout: STREAM, stderr: "", pid: 321,
    startedAt: new Date().toISOString(), ...overrides };
}

const exists = (file: string) => stat(file).then(() => true, () => false);

describe("codex prepared interactive process", () => {
  let rootDir: string;
  let workspaceDir: string;
  const stagedHomes: string[] = [];

  beforeEach(async () => {
    effects.length = 0;
    rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-codex-prepared-"));
    workspaceDir = path.join(rootDir, "workspace");
    const sharedHome = path.join(rootDir, "shared-codex-home");
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(sharedHome, { recursive: true });
    await writeFile(path.join(sharedHome, "config.toml"), SHARED_CONFIG);
    vi.stubEnv("PAPERCLIP_HOME", path.join(rootDir, "paperclip-home"));
    vi.stubEnv("PAPERCLIP_INSTANCE_ID", "default");
    vi.stubEnv("CODEX_HOME", sharedHome);
    vi.stubEnv("PAPERCLIP_CODEX_AUTH_CACHE", "false");
    runChildProcess.mockImplementation(async (_runId, _command, args) => processResult(args.includes("--version")
      ? { stdout: "codex-cli 0.170.0\n" } : {}));
  });

  afterEach(async () => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    for (const dir of [...stagedHomes.splice(0), rootDir]) await rm(dir, { recursive: true, force: true });
  });

  function context(input: {
    hook?: AdapterExecutionContext["codexPreparedProcess"];
    liveSteering?: boolean;
    owner?: boolean;
  }): AdapterExecutionContext {
    return {
      runId: RUN,
      agent: { id: "agent-1", companyId: COMPANY, name: "CodexCoder", adapterType: "codex_local", adapterConfig: {} },
      runtime: {
        sessionId: THREAD,
        sessionParams: { sessionId: THREAD, cwd: REMOTE,
          remoteExecution: { transport: "ssh", host: "127.0.0.1", port: 2222, username: "fixture", remoteCwd: REMOTE } },
        sessionDisplayId: THREAD,
        taskKey: null,
      },
      config: {
        engine: "cli", command: "codex", model: "fixture-model",
        experimentalLiveSteering: input.liveSteering ?? Boolean(input.hook),
        env: {
          OPENAI_API_KEY: "fixture-key-never-sent",
          PAPERCLIP_CODEX_PROVIDERS: JSON.stringify({
            providers: { gateway: { base_url: "http://127.0.0.1:9/v1", env_key: "OPENAI_API_KEY" } },
            model_provider: "gateway",
          }),
        },
      },
      context: { paperclipWorkspace: { cwd: workspaceDir, source: "project_primary" } },
      observability: buildProviderObservabilityLaunch({ kind: "codex", companyId: COMPANY, agentId: "agent-1",
        revision: "revision", compatibilityKey: "fixture", enabled: true,
        logsEndpoint: "https://collector.example.test/v1/logs", tracesEndpoint: "https://collector.example.test/v1/traces",
        capture: { userPrompts: false, assistantResponses: false, toolDetails: false, toolContent: false } }),
      executionTransport: {
        remoteExecution: {
          host: "127.0.0.1", port: 2222, username: "fixture",
          remoteWorkspacePath: "/remote/workspace", remoteCwd: "/remote/workspace",
          privateKey: "PRIVATE KEY", knownHosts: "[127.0.0.1]:2222 ssh-ed25519 AAAA", strictHostKeyChecking: true,
        },
      },
      onLog: async () => {},
      onProviderStopped: async () => { effects.push("collect"); },
      ...(input.owner ?? Boolean(input.hook) ? { registerInteractiveControl: () => () => {} } : {}),
      ...(input.hook ? { codexPreparedProcess: input.hook } : {}),
    } as AdapterExecutionContext;
  }

  const providerRuns = () => runChildProcess.mock.calls.filter((call) => !call[2].includes("--version"));

  /** What this run keeps on the host until its cleanup. */
  async function hostState() {
    const stagedHome = (syncDirectoryToSsh.mock.calls.at(-1)![0]).localDir;
    stagedHomes.push(stagedHome);
    const managedHome = resolveManagedCodexHomeDir(process.env, COMPANY);
    return {
      stagedHome: await exists(path.join(stagedHome, "config.toml")),
      observabilityProfile: await exists(path.join(managedHome, `paperclip-observability-${RUN}.config.toml`)),
      preparedConfig: (await readFile(path.join(managedHome, "config.toml"), "utf8")).includes("[model_providers.gateway]"),
    };
  }
  const KEPT = { stagedHome: true, observabilityProfile: true, preparedConfig: true };
  const CLEANED = { stagedHome: false, observabilityProfile: false, preparedConfig: false };

  it("advertises the prepared-process boundary to the host", () => {
    expect(serverModule.supportsPreparedInteractiveProcess).toBe(true);
  });

  it("keeps the native launch and cleanup when no hook is installed", async () => {
    const result = await execute(context({}));
    expect(result.exitCode, result.errorMessage ?? "").toBe(0);
    expect(providerRuns()).toHaveLength(1);
    expect(effects).toEqual(["collect", "bridge", "restore"]);
    expect(await hostState()).toEqual(CLEANED);
  });

  it.each([
    ["the instructions of a role", 117_544, false],
    ["instructions that leave the history less room than usual", 900_000, true],
  ])("fits a long task within the limit of Codex next to %s", async (_label, instructionsChars, givesWay) => {
    const instructionsFilePath = path.join(rootDir, "AGENTS.md");
    await writeFile(instructionsFilePath, "i".repeat(instructionsChars));
    let sent = "";
    const notes: string[] = [];
    const ctx = context({ hook: async (input) => {
      sent = input.options.stdin ?? "";
      await hostState();
      input.options.onProcessStopped?.();
      return processResult();
    } });
    ctx.runtime = { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null };
    Object.assign(ctx.config, { instructionsFilePath });
    Object.assign(ctx.context, createLongTaskContext({ comments: 452, commentChars: 1_300, results: 129, resultChars: 1_650 }));
    ctx.onMeta = async (meta) => { notes.push(...(meta.commandNotes ?? [])); };
    await execute(ctx);
    expect(sent.length).toBeGreaterThan(instructionsChars);
    expect(sent.length).toBeLessThanOrEqual(CODEX_MAX_TURN_INPUT_CHARS);
    // The newest comment is always there, whole.
    expect(sent).toContain('"id":"comment-451"');
    expect(sent.split('"id":"comment-451"')[1]!.slice(0, 200)).toContain('"body":');
    expect(notes.some((note) => note.includes("over the limit of Codex"))).toBe(givesWay);
  });

  it("hands the hook the unchanged native launch and cleans up after the proven provider stop", async () => {
    let prepared!: CodexPreparedProcessInput;
    let during: unknown;
    const hook = vi.fn(async (input: CodexPreparedProcessInput) => {
      prepared = input;
      during = await hostState();
      effects.push("hook");
      input.options.onProcessStopped?.();
      return processResult();
    });
    const result = await execute(context({ hook }));

    expect(hook).toHaveBeenCalledTimes(1);
    expect(providerRuns()).toHaveLength(0);
    expect(during).toEqual(KEPT);
    expect(prepared).toMatchObject({ runId: RUN, command: "codex", resumeSessionId: THREAD, model: "fixture-model",
      target: { kind: "remote", transport: "ssh", remoteCwd: REMOTE } });
    expect(prepared.args).toEqual(expect.arrayContaining(["exec", "--json", "resume", THREAD, "-"]));
    expect(prepared.args).toEqual(expect.arrayContaining(["--profile", `paperclip-observability-${RUN}`]));
    expect(prepared.options.stdin?.length).toBeGreaterThan(0);
    expect(prepared.options.env).toMatchObject({ PAPERCLIP_API_BRIDGE_MODE: "queue_v1", PAPERCLIP_RUN_ID: RUN });
    expect(prepared.options.runLogTail).toEqual({ fixture: true });
    expect(prepared.options.onSpawn).toEqual(expect.any(Function));

    expect(result.exitCode).toBe(0);
    expect(result.sessionId).toBe(THREAD);
    expect(effects).toEqual(["hook", "collect", "bridge", "restore"]);
    expect(await hostState()).toEqual(CLEANED);
  });

  it.each<[string, () => Promise<RunProcessResult>, number | string]>([
    ["the hook fails with an unknown provider state", async () => {
      throw new Error("SSH lost; provider status unknown");
    }, "SSH lost; provider status unknown"],
    ["a success-looking result carries no provider stop proof", async () => processResult(), 0],
  ])("keeps the bridge, the remote workspace and every prepared file when %s", async (_label, hook, expected) => {
    const outcome = await execute(context({ hook })).then((result) => result.exitCode, (error: Error) => error.message);
    // The lost connection reaches the caller; it never becomes a successful run.
    expect(outcome).toBe(expected);
    // No stop is inferred: nothing is collected, stopped, restored or removed.
    expect(effects).toEqual([]);
    expect(bridgeStop).not.toHaveBeenCalled();
    expect(restoreWorkspaceFromSshExecution).not.toHaveBeenCalled();
    expect(await hostState()).toEqual(KEPT);
  });

  it("stops the kept bridge on a provider stop receipt that arrives after the call returned", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let late: (() => void) | undefined;
    await execute({ ...context({ hook: async (input) => {
      late = () => { input.options.onProcessStopped?.(); };
      return processResult();
    } }), signal: new AbortController().signal });
    expect(bridgeStop).not.toHaveBeenCalled();
    late?.();
    await vi.waitFor(() => expect(bridgeStop).toHaveBeenCalledTimes(1));
  });

  it.each([
    ["live steering is off", { liveSteering: false, owner: true }],
    ["the host owner is missing", { liveSteering: true, owner: false }],
  ])("refuses the hook before launch when %s, and still cleans up the native setup", async (_label, flags) => {
    const hook = vi.fn(async () => processResult());
    await expect(execute(context({ hook, ...flags }))).rejects.toThrow(/requires host opt-in/);
    expect(hook).not.toHaveBeenCalled();
    expect(providerRuns()).toHaveLength(0);
    expect(effects).toEqual(["bridge", "restore"]);
    expect(await hostState()).toEqual(CLEANED);
  });

  it("does not retry an unknown session with a fresh launch when the hook owns the process", async () => {
    const hook = vi.fn(async (input: CodexPreparedProcessInput) => {
      input.options.onProcessStopped?.();
      return processResult({ exitCode: 1, stdout: "", stderr: `unknown thread id ${THREAD}` });
    });
    const result = await execute(context({ hook }));
    expect(hook).toHaveBeenCalledTimes(1);
    expect(providerRuns()).toHaveLength(0);
    expect(result.exitCode).toBe(1);
  });

  it("reaches the hook on this host with the instructions, tool servers, policy, identity and accounting of a native run", async () => {
    const instructions = path.join(rootDir, "AGENTS.md");
    await writeFile(instructions, "Fixture instruction: preserve the existing checkout.\n");
    const managedHome = resolveManagedCodexHomeDir(process.env, COMPANY);
    const logs: string[] = [];
    let prepared!: CodexPreparedProcessInput;
    let configDuring = "";
    const base = context({ hook: async (input) => {
      prepared = input;
      configDuring = await readFile(path.join(managedHome, "config.toml"), "utf8");
      await input.options.onLog("stdout", STREAM);
      input.options.onProcessStopped?.();
      return processResult();
    } });
    const result = await execute({
      ...base,
      executionTransport: undefined,
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: { ...base.config, instructionsFilePath: instructions, promptTemplate: "Do only the synthetic local task.",
        dangerouslyBypassApprovalsAndSandbox: false },
      authToken: "fixture-run-token-never-sent",
      runtimeMcp: { getServers: () => [{ name: "fixture-gateway", url: "http://127.0.0.1:9/mcp",
        token: "fixture-mcp-token-never-sent", connectionId: "fixture" }] },
      onLog: async (_stream: string, chunk: string) => { logs.push(chunk); },
    } as unknown as AdapterExecutionContext);

    expect(prepared.options.cwd).toBe(workspaceDir);
    expect(prepared.options.env).toMatchObject({ CODEX_HOME: managedHome, PAPERCLIP_API_KEY: "fixture-run-token-never-sent" });
    expect(prepared.options.stdin).toContain("Fixture instruction: preserve the existing checkout.");
    expect(prepared.options.stdin).toContain("Do only the synthetic local task.");
    expect(prepared.args.join(" ")).toContain("workspace-write");
    expect(configDuring).toContain("fixture-gateway");
    expect(configDuring).toContain("fixture-mcp-token-never-sent");
    expect(result).toMatchObject({ exitCode: 0, sessionId: THREAD, usageBasis: "per_run",
      usage: { inputTokens: 18, cachedInputTokens: 3, outputTokens: 7 } });
    expect(effects).toEqual(["collect"]);
    expect(logs.join("")).not.toContain("fixture-mcp-token-never-sent");
  });
});
