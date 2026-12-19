import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Environment } from "@paperclipai/shared";

// Only the stored evidence, the chain plan and the account selection are
// replaced: they need a database. The SSH decision and the credential choice
// stay real.
const cooldown = vi.hoisted(() => vi.fn(async (_db: unknown, _input: { credential: unknown }) => null));
const select = vi.hoisted(() => vi.fn(async (_input: unknown) => ({ grant: { id: "selected-grant" } })));
vi.mock("../services/native-runtime/native-startup-retry.js", async importOriginal => ({
  ...await importOriginal<typeof import("../services/native-runtime/native-startup-retry.js")>(),
  agentHasProviderLimitEvidence: vi.fn(async () => true),
  agentProviderLimitCooldown: cooldown,
}));
vi.mock("../services/ai-fallback-chain.js", async importOriginal => ({
  ...await importOriginal<typeof import("../services/ai-fallback-chain.js")>(),
  planAiFallback: vi.fn(async () => null),
}));
vi.mock("../services/ai-connections.js", async importOriginal => ({
  ...await importOriginal<typeof import("../services/ai-connections.js")>(),
  aiConnectionService: () => ({ select }),
}));

import { createProviderLimitWait } from "../services/heartbeat/provider-limit-wait.js";
import { resolveSshAuthenticationBeforeRouting } from "../services/heartbeat/environment-selection.js";

/**
 * STUDIO-0178: before a run starts, the usage-limit wait checks the account the
 * run will use. On an SSH environment saved before useHostAuth existed, that is
 * the agent's own account, as at run admission; only an explicit true is the
 * remote user's own login.
 */
describe("provider limit wait on an SSH environment", () => {
  beforeEach(() => { cooldown.mockClear(); select.mockClear(); });

  const binding = { provider: "openai", method: "subscription", mode: "shared",
    connectionId: "11111111-1111-4111-8111-111111111111", grantId: "22222222-2222-4222-8222-222222222222" };

  it.each([
    { saved: undefined, expected: { kind: "grants", grantIds: ["selected-grant"] } },
    { saved: false, expected: { kind: "grants", grantIds: ["selected-grant"] } },
    { saved: true, expected: { kind: "host" } },
  ])("checks the limit of the account the run will use (useHostAuth=$saved)", async ({ saved, expected }) => {
    const environment = { id: "ssh-environment", driver: "ssh", config: {
      host: "ssh.example.test", username: "fixture", remoteWorkspacePath: "/workspace",
      ...(saved === undefined ? {} : { useHostAuth: saved }),
    } } as unknown as Environment;
    const agent = { id: "agent-1", companyId: "company-1", adapterType: "codex_local", adapterConfig: {},
      runtimeConfig: { aiConnection: binding }, defaultEnvironmentId: environment.id };
    const run = { id: "run-1", companyId: "company-1", agentId: "agent-1", invocationSource: "automation", triggerDetail: "system",
      contextSnapshot: {}, runnerProfileJson: null, responsibleUserId: null };
    const deps = {
      setRunStatusIfRunning: vi.fn(), setWakeupStatus: vi.fn(), appendRunEvent: vi.fn(), scheduleBoundedRetryForRun: vi.fn(),
      releaseIssueExecutionAndPromote: vi.fn(), finalizeAgentStatus: vi.fn(),
      providerQuotaScope: vi.fn(async () => null),
      // Run admission reads the agent's own environment before routing, as the heartbeat does.
      sshAuthentication: (target: typeof agent) => resolveSshAuthenticationBeforeRouting({
        agentDefaultEnvironmentId: target.defaultEnvironmentId, lowTrustIssueEnvironmentId: null,
        environmentsSvc: { getById: async () => environment },
        instanceSettings: { get: async () => ({ defaultEnvironmentId: null, general: { executionMode: "any" as const } }) },
      }),
    };
    const held = await createProviderLimitWait({} as never, deps as never)
      .deferRunForProviderLimit(run as never, agent as never, { resumingAdmittedRun: false, conversation: false });
    expect(held).toBe(false);
    expect(cooldown).toHaveBeenCalledOnce();
    expect(cooldown.mock.calls[0]![1].credential).toEqual(expected);
    expect(select).toHaveBeenCalledTimes(saved === true ? 0 : 1);
  });
});
