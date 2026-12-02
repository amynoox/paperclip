// STUDIO-0126: a role woken on a task it is not assigned to, to answer a card or to unblock it, runs in its own default
// workspace, never in the task's; and a run refused before any engine started for its workspace does not put the role
// in `error`. Production, 30 Nov 2026: the manager card on TR-3487 (the Quality Manager's isolated_workspace task, whose
// base workspace is not a git checkout) woke the CEO; its run e3f1aa87 failed workspace_validation_failed and the CEO
// went to `error`. The cases follow real heartbeat runs with a stand-in adapter.
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentWakeupRequests, agents, authUsers, companies, companyMemberships, createDb, executionWorkspaces, heartbeatRuns,
  issues, projects, projectWorkspaces, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { registerServerAdapter, unregisterServerAdapter } from "../adapters/index.js";
import { heartbeatService } from "../services/heartbeat.js";
import { buildHostServices } from "../services/plugin-host-services.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { readResponderWakeWithoutTaskWorkspace } from "../services/heartbeat/responder-task-workspace.js";

// A git-sensitive local adapter: the task's checkout would be asked of it on the task's workspace.
const adapterType = "codex_local";
const support = await getEmbeddedPostgresTestSupport();
vi.setConfig({ testTimeout: 120_000 });

(support.supported ? describe : describe.skip)("a responder on another role's isolated task, on the real run path", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  let plugin: ReturnType<typeof buildHostServices>;
  let home: string;
  type Launch = { issueId: string; agentId: string; runId: string; context: Record<string, unknown> };
  const launches: Launch[] = [];
  const SUCCESS = { exitCode: 0, signal: null, timedOut: false, resultJson: {} };

  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), "responder-task-workspace-"));
    vi.stubEnv("PAPERCLIP_HOME", home);
    database = await startEmbeddedPostgresTestDatabase("responder-task-workspace-");
    db = createDb(database.connectionString);
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
    heartbeat = heartbeatService(db);
    plugin = buildHostServices(db, "worker-router-test", "worker-router-test",
      { forPlugin: () => ({ emit: vi.fn(), subscribe: vi.fn(), clear: vi.fn() }) } as never);
    registerServerAdapter({
      type: adapterType, supportsLocalAgentJwt: false,
      execute: async (input) => {
        launches.push({ issueId: String(input.context.issueId), agentId: input.agent.id, runId: input.runId,
          context: input.context as Record<string, unknown> });
        return SUCCESS as never;
      },
      testEnvironment: async () => ({ adapterType, status: "pass", checks: [], testedAt: new Date().toISOString() }),
    });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterEach(async () => {
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    launches.length = 0;
  });
  afterAll(async () => {
    plugin?.dispose();
    unregisterServerAdapter(adapterType);
    await database?.cleanup();
    vi.unstubAllEnvs();
    if (home) await rm(home, { recursive: true, force: true });
  });

  // The Quality Manager's task, in a project set to isolated_workspace whose only workspace is a folder that is not a
  // git checkout (TR-3487); the CEO is not assigned to it.
  async function seed() {
    const companyId = randomUUID(), qmId = randomUUID(), ceoId = randomUUID(), projectId = randomUUID();
    const projectWorkspaceId = randomUUID(), issueId = randomUUID();
    const tag = companyId.replaceAll("-", "").slice(0, 6).toUpperCase();
    const baseCwd = await mkdtemp(join(home, "not-a-checkout-"));
    await db.insert(companies).values({ id: companyId, name: "Isolated task of another role", issuePrefix: `R${tag}`,
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: "responsible-user" });
    await db.insert(authUsers).values({ id: "responsible-user", name: "Fixture user", email: "responsible-user@example.test",
      createdAt: new Date(), updatedAt: new Date() }).onConflictDoNothing();
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user",
      status: "active", membershipRole: "owner" }).onConflictDoNothing();
    const agent = (id: string, name: string, role: string) => ({ id, companyId, name, role, status: "idle", adapterType,
      adapterConfig: {}, runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {} });
    await db.insert(agents).values([agent(qmId, "Quality Manager", "engineer"), agent(ceoId, "CEO", "ceo")]);
    await db.insert(projects).values({ id: projectId, companyId, name: "Quality",
      executionWorkspacePolicy: { enabled: true, defaultMode: "isolated_workspace" } as never });
    await db.insert(projectWorkspaces).values({ id: projectWorkspaceId, companyId, projectId, name: "Quality folder",
      cwd: baseCwd, isPrimary: true });
    await db.insert(issues).values({ id: issueId, companyId, identifier: `R${tag}-1`, title: "The Quality Manager's task",
      status: "in_progress", priority: "medium", assigneeAgentId: qmId, projectId, projectWorkspaceId,
      executionWorkspaceSettings: { mode: "isolated_workspace", workspaceStrategy: { type: "git_worktree" } } as never });
    return { companyId, qmId, ceoId, projectId, projectWorkspaceId, issueId, baseCwd };
  }
  type Fixture = Awaited<ReturnType<typeof seed>>;

  const issueOf = async (id: string) => (await db.select().from(issues).where(eq(issues.id, id)))[0]!;
  const agentOf = async (id: string) => (await db.select().from(agents).where(eq(agents.id, id)))[0]!;
  const runsOf = (f: Fixture, agentId: string) => db.select().from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.companyId, f.companyId), eq(heartbeatRuns.agentId, agentId)));
  const state = async (f: Fixture) => JSON.stringify({
    runs: (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.companyId)))
      .map((run) => [run.agentId === f.ceoId ? "ceo" : "qm", run.status, run.errorCode, run.error]),
    wakes: (await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.companyId)))
      .map((wake) => [wake.status, wake.reason, wake.error]),
  });
  /** A card on the Quality Manager's task, addressed to the CEO, created as a plugin (the worker router) creates one. */
  const postCard = (f: Fixture) => plugin.issues.createInteraction({ companyId: f.companyId, issueId: f.issueId,
    authorAgentId: f.qmId, interaction: {
      kind: "request_confirmation", resolverPolicy: "anyone", idempotencyKey: `question/${randomUUID()}`,
      title: "No answer: the release check", payload: { version: 1, prompt: "What do you decide?" }, addresseeAgentId: f.ceoId,
    } } as never) as Promise<{ id: string; status: string }>;

  it("(a) the CEO woken by a card on that task runs in its own workspace, and the task keeps its own", async () => {
    const f = await seed();
    const card = await postCard(f);
    await vi.waitFor(async () => expect(launches.filter((l) => l.agentId === f.ceoId).length, await state(f)).toBeGreaterThanOrEqual(1),
      { timeout: 60_000, interval: 100 });
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    const launch = launches.find((l) => l.agentId === f.ceoId)!;
    expect(launch.context).toMatchObject({ issueId: f.issueId, wakeReason: "interaction_pending", interactionId: card.id });
    // Its own default workspace: not the task's folder, no project, no git worktree, the agent_default mode.
    const workspace = launch.context.paperclipWorkspace as Record<string, unknown>;
    expect(workspace).toMatchObject({ mode: "agent_default", projectId: null, workspaceId: null, worktreePath: null });
    expect(workspace.cwd).not.toBe(f.baseCwd);
    expect(String(workspace.cwd)).not.toContain(f.baseCwd);
    expect(launch.context.executionWorkspaceId).toBeUndefined();
    // The run succeeded; nothing failed workspace_validation_failed.
    const [run] = await runsOf(f, f.ceoId);
    expect(run, await state(f)).toMatchObject({ status: "succeeded", errorCode: null });
    // The task was not re-bound to the responder's workspace, and no workspace record was made for it.
    expect(await issueOf(f.issueId)).toMatchObject({ executionWorkspaceId: null, projectWorkspaceId: f.projectWorkspaceId,
      executionWorkspaceSettings: { mode: "isolated_workspace", workspaceStrategy: { type: "git_worktree" } } });
    expect(await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.sourceIssueId, f.issueId))).toHaveLength(0);
    // The CEO stays usable.
    expect((await agentOf(f.ceoId)).status).not.toBe("error");
  });

  it("(b, c) the assignee on its own isolated task is unchanged: refused before the engine; the role is not put in error", async () => {
    const f = await seed();
    await heartbeat.wakeup(f.qmId, { source: "on_demand", triggerDetail: "manual", reason: "manual",
      requestedByActorType: "user", requestedByActorId: "responsible-user", payload: { issueId: f.issueId },
      contextSnapshot: { issueId: f.issueId } });
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    const [run] = await runsOf(f, f.qmId);
    expect(run, await state(f)).toMatchObject({ status: "failed", errorCode: "workspace_validation_failed" });
    expect((run.resultJson as Record<string, unknown>).workspaceValidation)
      .toMatchObject({ reason: "git_worktree_base_not_git_checkout", requestedExecutionWorkspaceMode: "isolated_workspace" });
    // No engine was started for it.
    expect(launches.filter((l) => l.agentId === f.qmId)).toHaveLength(0);
    // (c) The run carries the failure; the role is not in error.
    const qm = await agentOf(f.qmId);
    expect(qm.status).not.toBe("error");
    expect(qm.errorReason).toBeNull();
  });

  it("recognises a responder only from the server's state: a pending card to it, or a blocker-attention wake of the system", async () => {
    const f = await seed();
    const card = await postCard(f);
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    const read = (agentId: string, assigneeAgentId: string | null, contextSnapshot: Record<string, unknown>, wakeupRequestId: string | null = null) =>
      readResponderWakeWithoutTaskWorkspace(db, { companyId: f.companyId, issueId: f.issueId, agentId, assigneeAgentId,
        wakeupRequestId, contextSnapshot });
    const cardContext = { issueId: f.issueId, wakeReason: "interaction_pending", interactionId: card.id };
    expect(await read(f.ceoId, f.qmId, cardContext)).toBe("card");
    // The assignee is never a responder; a card addressed to someone else, or a context naming no card, is not one.
    expect(await read(f.qmId, f.qmId, cardContext)).toBeNull();
    expect(await read(randomUUID(), f.qmId, cardContext)).toBeNull();
    expect(await read(f.ceoId, f.qmId, { issueId: f.issueId, wakeReason: "issue_commented" })).toBeNull();
    // A blocker-attention wake (rules 2 and 3 of recovery/blocker-attention-wakes.ts): read from its wake request.
    const attention = { issueId: f.issueId, taskId: f.issueId, wakeReason: "issue_commented", source: "issue.comment",
      blockerAttentionWake: { rule: "ceo", blockedIssueId: f.issueId } };
    const wake = async (reason: string, requestedByActorType: string) => (await db.insert(agentWakeupRequests).values({
      companyId: f.companyId, agentId: f.ceoId, source: "automation", triggerDetail: "system", reason,
      requestedByActorType, requestedByActorId: "issue-blocker-attention", status: "completed", payload: { issueId: f.issueId },
    } as never).returning())[0]!.id;
    const systemWake = await wake("blocker_attention", "system");
    expect(await read(f.ceoId, f.qmId, attention, systemWake)).toBe("blocker_attention");
    expect(await read(f.qmId, f.qmId, attention, systemWake)).toBeNull();
    // The context alone does not qualify: another reason, or a wake asked by an agent, keeps the task's workspace.
    expect(await read(f.ceoId, f.qmId, attention, await wake("issue_commented", "system"))).toBeNull();
    expect(await read(f.ceoId, f.qmId, attention, await wake("blocker_attention", "agent"))).toBeNull();
    expect(await read(f.ceoId, f.qmId, attention, null)).toBeNull();
    expect(await read(f.ceoId, f.qmId, { ...attention, blockerAttentionWake: undefined }, systemWake)).toBeNull();
  });
});
