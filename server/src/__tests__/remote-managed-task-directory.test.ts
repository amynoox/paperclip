// STUDIO-0161: an isolated task on a project whose only workspace is a remote-managed placeholder (no local path, no
// repository). Production, 11 Dec 2026 (TR-6250): the run a Retry opened in a fresh task directory worked there; every
// later run of the task asked for a Git worktree of the project's managed base, an empty folder that is not a Git
// checkout, and failed `workspace_validation_failed`. Such a task now keeps its own task directory, created once and
// reused by every later run. A configured repository or local path keeps its regular preparation and its failures.
// The cases follow real heartbeat runs with a stand-in adapter.
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, asc, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentWakeupRequests, agents, authUsers, companies, companyMemberships, createDb, environmentLeases, executionWorkspaces,
  heartbeatRunEvents, heartbeatRuns, issues, projects, projectWorkspaces, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { runningProcesses, type AdapterExecutionContext, type AdapterExecutionResult } from "../adapters/index.ts";
import { heartbeatService } from "../services/heartbeat.ts";
import { environmentService } from "../services/environments.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { requestTaskRetry } from "../services/task-retry.js";
import { isSourcelessRemoteManagedProject } from "../services/isolated-task-directory.js";
import { resolveManagedProjectWorkspaceDir, resolvePaperclipInstanceRoot } from "../home-paths.js";

const mockAdapterExecute = vi.hoisted(() => vi.fn());
vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return { ...actual, getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute: mockAdapterExecute })) };
});

const SUCCESS: AdapterExecutionResult = { exitCode: 0, signal: null, timedOut: false, errorMessage: null,
  summary: "Turn.", provider: "test", model: "test-model" };
const FAILURE: AdapterExecutionResult = { exitCode: 1, signal: null, timedOut: false, errorCode: "adapter_failed",
  errorMessage: "adapter failed" };
type Turn = (context: AdapterExecutionContext) => Promise<AdapterExecutionResult>;
const support = await getEmbeddedPostgresTestSupport();
vi.setConfig({ testTimeout: 120_000 });

(support.supported ? describe : describe.skip)("an isolated task on a remote-managed project without a source", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  let home: string;
  const turns = new Map<string, Turn[]>();
  const executions = new Map<string, string[]>();

  beforeAll(async () => {
    home = await fs.mkdtemp(path.join(tmpdir(), "remote-managed-task-directory-"));
    vi.stubEnv("PAPERCLIP_HOME", home);
    database = await startEmbeddedPostgresTestDatabase("remote-managed-task-directory-");
    db = createDb(database.connectionString);
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
    heartbeat = heartbeatService(db, { runtimeEnv: { ...process.env, PAPERCLIP_IN_WORKTREE: "false" } });
    mockAdapterExecute.mockImplementation(async (context: AdapterExecutionContext) => {
      const key = context.agent.companyId;
      executions.set(key, [...(executions.get(key) ?? []), context.runId]);
      const turn = turns.get(key)?.shift();
      return turn ? turn(context) : SUCCESS;
    });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterEach(async () => {
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    runningProcesses.clear();
  });
  afterAll(async () => {
    await database?.cleanup();
    vi.unstubAllEnvs();
    if (home) await fs.rm(home, { recursive: true, force: true });
  });

  type Source = "remote" | "broken_repository" | "local_path_without_git";
  async function seed(source: Source, settings: Record<string, unknown> = { mode: "isolated_workspace" }) {
    const companyId = randomUUID(), agentId = randomUUID(), projectId = randomUUID(), projectWorkspaceId = randomUUID();
    const issueId = randomUUID();
    const tag = companyId.replaceAll("-", "").slice(0, 6).toUpperCase();
    await db.insert(companies).values({ id: companyId, name: "Remote project", issuePrefix: `M${tag}`,
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: "responsible-user" });
    await db.insert(authUsers).values({ id: "responsible-user", name: "Fixture user", email: "responsible-user@example.test",
      createdAt: new Date(), updatedAt: new Date() }).onConflictDoNothing();
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user",
      status: "active", membershipRole: "owner" }).onConflictDoNothing();
    await db.insert(agents).values({ id: agentId, companyId, name: "Feedback Manager", role: "engineer", status: "idle",
      adapterType: "codex_local", adapterConfig: {}, permissions: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } } });
    // As in production: the project names no execution policy; the task asks for isolation itself.
    await db.insert(projects).values({ id: projectId, companyId, name: "Feedback" });
    const workspace = source === "remote" ? { sourceType: "remote_managed", cwd: null, repoUrl: null }
      : source === "broken_repository"
        ? { sourceType: "git_repo", cwd: null, repoUrl: `file://${path.join(home, `missing-${tag}.git`).replaceAll("\\", "/")}` }
        : { sourceType: "local_path", cwd: await fs.mkdtemp(path.join(home, "not-a-checkout-")), repoUrl: null };
    await db.insert(projectWorkspaces).values({ id: projectWorkspaceId, companyId, projectId, name: "Project root",
      isPrimary: true, ...workspace });
    await db.insert(issues).values({ id: issueId, companyId, identifier: `M${tag}-1`, title: "Feedback task",
      status: "todo", priority: "medium", assigneeAgentId: agentId, projectId, projectWorkspaceId,
      executionWorkspaceSettings: settings as never });
    turns.set(companyId, []);
    executions.set(companyId, []);
    return { companyId, agentId, projectId, issueId };
  }
  type Fixture = Awaited<ReturnType<typeof seed>>;

  const reread = async (runId: string) => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)))[0]!;
  const runsOf = (f: Fixture) => db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.companyId))
    .orderBy(asc(heartbeatRuns.createdAt));
  const issueOf = async (f: Fixture) => (await db.select().from(issues).where(eq(issues.id, f.issueId)))[0]!;
  const folderOf = (run: { contextSnapshot: Record<string, unknown> | null }) =>
    String((run.contextSnapshot?.paperclipWorkspace as { cwd?: unknown } | undefined)?.cwd);
  const state = async (f: Fixture) => JSON.stringify({
    runs: (await runsOf(f)).map(run => [run.id.slice(0, 8), run.status, run.errorCode, run.error, run.scheduledRetryReason,
      run.retryOfRunId?.slice(0, 8) ?? null, folderOf(run)]),
    wakes: (await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.companyId)))
      .map(wake => [wake.status, wake.reason, wake.error]) });
  const root = async () => fs.realpath(resolvePaperclipInstanceRoot());

  /** The n-th execution of the adapter for the task, once its run is settled. */
  async function execution(f: Fixture, n: number) {
    await vi.waitFor(async () => {
      expect(executions.get(f.companyId)!.length, await state(f)).toBeGreaterThanOrEqual(n);
      const run = await reread(executions.get(f.companyId)![n - 1]!);
      expect(["succeeded", "failed", "cancelled", "timed_out"], await state(f)).toContain(run.status);
    }, { timeout: 30_000, interval: 100 });
    const runId = executions.get(f.companyId)![n - 1]!;
    await heartbeat.waitForRunExecutionDrain(runId);
    return reread(runId);
  }
  async function next(f: Fixture, trigger: () => Promise<unknown>) {
    const done = executions.get(f.companyId)!.length;
    await trigger();
    return execution(f, done + 1);
  }
  const wake = (f: Fixture) => heartbeat.wakeup(f.agentId, { source: "assignment", triggerDetail: "system",
    reason: "issue_assigned", payload: { issueId: f.issueId, mutation: "update" },
    requestedByActorType: "user", requestedByActorId: "responsible-user",
    contextSnapshot: { issueId: f.issueId, taskId: f.issueId, source: "issue.update" } });
  const scheduledRetryOf = async (f: Fixture) => (await db.select().from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, f.companyId), eq(heartbeatRuns.status, "scheduled_retry"))))[0];
  /** What production holds about an ended run and the stand-in adapter does not write (see late-result-session-kept). */
  async function stopProven(f: Fixture, runId: string) {
    await db.update(heartbeatRuns).set({ processPid: 2_000_000_000 }).where(eq(heartbeatRuns.id, runId));
    await db.insert(heartbeatRunEvents).values({ companyId: f.companyId, agentId: f.agentId, runId, seq: 100_000,
      eventType: "native.process_identity_recorded", stream: "system", level: "info", message: "identity" });
    const environment = await environmentService(db).ensureLocalEnvironment(f.companyId);
    await db.insert(environmentLeases).values({ companyId: f.companyId, environmentId: environment.id, heartbeatRunId: runId,
      issueId: f.issueId, provider: "local", status: "expired", leasePolicy: "ephemeral", releasedAt: new Date(),
      metadata: { agentId: f.agentId, driver: "local" } });
  }
  const retry = async (f: Fixture, runId: string) => {
    const receipt = await requestTaskRetry({ db, companyId: f.companyId, issueId: f.issueId, actorId: "responsible-user",
      actorSource: "local_implicit", observedRunId: runId, idempotencyKey: randomUUID() });
    expect(receipt, `${JSON.stringify(receipt)} ${await state(f)}`).toMatchObject({ accepted: true });
    await heartbeat.resumeTaskRetry(f.companyId, receipt.requestId!);
  };
  const writes = (name: string, content: string): Turn => async context => {
    await fs.writeFile(path.join(String((context.context.paperclipWorkspace as { cwd: string }).cwd), name), content);
    return SUCCESS;
  };
  const reads = (name: string, seen: Array<string | null>): Turn => async context => {
    seen.push(await fs.readFile(path.join(String((context.context.paperclipWorkspace as { cwd: string }).cwd), name), "utf8")
      .catch(() => null));
    return SUCCESS;
  };
  /** A run the server refused before any engine started: its failure, as the run records it. */
  async function refused(f: Fixture) {
    await wake(f);
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    const runs = await runsOf(f);
    expect(executions.get(f.companyId), await state(f)).toHaveLength(0);
    expect(runs.at(-1), await state(f)).toMatchObject({ status: "failed", errorCode: "workspace_validation_failed" });
    return (runs.at(-1)!.resultJson as Record<string, unknown>).workspaceValidation as Record<string, unknown>;
  }

  it("TR-6250: the run a Retry opens fresh, then the next run of the task, which finds that folder and its work", async () => {
    const f = await seed("remote");
    // The first run fails in the adapter; a person clicks Retry, which opens a fresh task directory.
    turns.get(f.companyId)!.push(async () => FAILURE);
    const failed = await next(f, () => wake(f));
    expect(failed).toMatchObject({ status: "failed", errorCode: "adapter_failed" });
    await stopProven(f, failed.id);
    // The server queued its own delayed retry of that failure; the person stops it and clicks Retry on what is shown.
    const automatic = await scheduledRetryOf(f);
    expect(automatic, await state(f)).toMatchObject({ retryOfRunId: failed.id });
    await heartbeat.cancelRun(automatic!.id, "Cancelled by the board",
      { resultJson: { cancelledByActorType: "user", cancelledByUserId: "responsible-user" } });
    turns.get(f.companyId)!.push(writes("fresh-work.txt", "work of the fresh run"));
    const fresh = await next(f, () => retry(f, automatic!.id));
    expect(fresh, await state(f)).toMatchObject({ status: "succeeded" });
    const freshFolder = folderOf(fresh);
    expect(freshFolder).toBe(path.join(await root(), "isolated-workspace-attempts", f.companyId, f.issueId, fresh.id));
    // The next run of the task (before: refused, git_worktree_base_not_git_checkout) resumes in that same folder.
    const seen: Array<string | null> = [];
    turns.get(f.companyId)!.push(reads("fresh-work.txt", seen));
    const resumed = await next(f, () => wake(f));
    expect(resumed, await state(f)).toMatchObject({ status: "succeeded", errorCode: null });
    expect(folderOf(resumed)).toBe(freshFolder);
    expect(seen).toEqual(["work of the fresh run"]);
    // The task stays bound to that folder, as a task directory, never a worktree.
    const task = await issueOf(f);
    const [bound] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, task.executionWorkspaceId!));
    expect(bound).toMatchObject({ sourceIssueId: f.issueId, mode: "isolated_workspace", strategyType: "project_primary",
      providerType: "local_fs", cwd: freshFolder, repoUrl: null, branchName: null, status: "active" });
    expect(task.executionWorkspaceSettings).toEqual({ mode: "isolated_workspace" });
  });

  it("without a Retry: the first run creates the task's own directory, every later run finds it with its work", async () => {
    const f = await seed("remote");
    turns.get(f.companyId)!.push(writes("notes.txt", "first run"));
    const first = await next(f, () => wake(f));
    expect(first, await state(f)).toMatchObject({ status: "succeeded", errorCode: null });
    const folder = path.join(await root(), "isolated-workspaces", f.companyId, f.issueId);
    expect(folderOf(first)).toBe(folder);
    const seen: Array<string | null> = [];
    turns.get(f.companyId)!.push(reads("notes.txt", seen), reads("notes.txt", seen));
    const second = await next(f, () => wake(f));
    // After a run that ends well the server queues its own delayed run of the task (disposition repair); it is due.
    const third = await next(f, async () => {
      const scheduled = await scheduledRetryOf(f);
      expect(scheduled, await state(f)).toBeTruthy();
      await db.update(heartbeatRuns).set({ scheduledRetryAt: new Date(Date.now() - 60_000) }).where(eq(heartbeatRuns.id, scheduled!.id));
      await heartbeat.promoteDueScheduledRetries();
      await heartbeat.resumeQueuedRuns();
    });
    expect([second.status, third.status]).toEqual(["succeeded", "succeeded"]);
    expect([folderOf(second), folderOf(third)]).toEqual([folder, folder]);
    expect(seen).toEqual(["first run", "first run"]);
    // One workspace record for the task, reused; the project's managed base was not made a worktree base.
    const records = await db.select().from(executionWorkspaces).where(and(eq(executionWorkspaces.companyId, f.companyId),
      eq(executionWorkspaces.sourceIssueId, f.issueId)));
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ strategyType: "project_primary", cwd: folder, status: "active" });
  });

  it("a configured repository that cannot be cloned still fails, and says so", async () => {
    const f = await seed("broken_repository");
    const validation = await refused(f);
    expect(validation.reason).not.toBeUndefined();
    expect(String(validation.reason)).toMatch(/^git_worktree_base_/);
    expect(await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.sourceIssueId, f.issueId))).toHaveLength(0);
  });

  it("a configured local path that is not a Git checkout still fails, and says so", async () => {
    const f = await seed("local_path_without_git");
    expect(await refused(f)).toMatchObject({ reason: "git_worktree_base_not_git_checkout",
      configurationReason: "local_path_requires_git_checkout" });
  });

  it("a task that names its strategy keeps it: a Git worktree there still fails, and says so", async () => {
    const f = await seed("remote", { mode: "isolated_workspace", workspaceStrategy: { type: "git_worktree" } });
    expect(await refused(f)).toMatchObject({ reason: "git_worktree_base_not_git_checkout" });
  });

  it("a shared task on the same project is unchanged: it works in the project's managed base", async () => {
    const f = await seed("remote", { mode: "shared_workspace" });
    const run = await next(f, () => wake(f));
    expect(run, await state(f)).toMatchObject({ status: "succeeded" });
    expect(folderOf(run)).not.toContain("isolated-workspace");
    expect(await fs.realpath(folderOf(run))).toBe(await fs.realpath(resolveManagedProjectWorkspaceDir({
      companyId: f.companyId, projectId: f.projectId })));
  });

  it("recognises only a project whose every workspace is a remote placeholder and whose managed base is not a checkout", async () => {
    const f = await seed("remote");
    const [row] = await db.select().from(projectWorkspaces).where(eq(projectWorkspaces.projectId, f.projectId));
    const read = (companyId = f.companyId) => isSourcelessRemoteManagedProject(db, { companyId, projectWorkspaceId: row!.id });
    expect(await read()).toBe(true);
    // Another company's reference is not this project's.
    expect(await read(randomUUID())).toBe(false);
    // A Git checkout placed in the managed base: the regular preparation applies.
    const base = resolveManagedProjectWorkspaceDir({ companyId: f.companyId, projectId: f.projectId });
    await fs.mkdir(base, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: base, stdio: "ignore" });
    expect(await read()).toBe(false);
    await fs.rm(path.join(base, ".git"), { recursive: true, force: true });
    expect(await read()).toBe(true);
    // A second workspace with a path or a repository: the project has a source.
    await db.insert(projectWorkspaces).values({ companyId: f.companyId, projectId: f.projectId, name: "Repository",
      sourceType: "git_repo", repoUrl: "https://example.test/repository.git" });
    expect(await read()).toBe(false);
  });
});
