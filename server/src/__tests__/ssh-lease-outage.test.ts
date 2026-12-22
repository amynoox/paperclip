import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, asc, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentWakeupRequests,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  environments,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueRecoveryActions,
  issueThreadInteractions,
  issues,
  projects,
  projectWorkspaces,
} from "@paperclipai/db";
import { registerServerAdapter, unregisterServerAdapter } from "../adapters/index.js";
import { parkEnvironmentProviderWaitInTx } from "../modules/run-dispatch/adapters/environment-provider-wait.js";
import { isPreparationWaitRetryReason, isResolvedInteractionContinuationWakeContext } from "../modules/run-dispatch/domain/wake-context.js";
import { EnvironmentProviderUnavailableError } from "../services/environment-provider-unavailable-error.js";
import {
  ENVIRONMENT_PROVIDER_WAIT,
  ENVIRONMENT_PROVIDER_WAIT_KEY,
  ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON,
  SSH_ENVIRONMENT_PROVIDER_WAIT,
  environmentProviderWaitFor,
  environmentProviderWaitRetry,
  readEnvironmentProviderWait,
} from "../services/environment-provider-wait.js";
import { heartbeatService } from "../services/heartbeat.js";
import { readSshLeaseOutageStart } from "../services/heartbeat/ssh-lease-outage-start.js";
import { isTransientWorkspacePreparationCode } from "../services/heartbeat/retries.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { issueService } from "../services/issues.js";
import { legacyExecutionNeedsReconciliation } from "../services/legacy-execution-recovery.js";
import { classifyContinuationFailure } from "../services/recovery/service.js";
import { getExecutionBlocker } from "../services/execution-blocker.js";
import { buildStrandedRecoveryEscalationNotice } from "../services/recovery/stranded-notice.js";
import { taskInterruptionPresentation } from "../services/task-interruption-presentation.js";
import { requestTaskRetry } from "../services/task-retry.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

// STUDIO-0079 (TR-2093, 20 Nov 2026): the office link to a worker machine was cut from 03:26 to 07:04. The ssh
// lease of its environment could not be acquired, and the task must wait for the machine instead of being blocked.
// The official provider wait lane (services/environment-provider-wait.ts) waits for it; for an ssh environment the
// wait starts at the first failure and lasts 12 h instead of 30 minutes.

// The ssh lease probe is the only thing replaced: every other step is the server's real path (the ssh driver's
// lease, the orchestrator's classification, the run's failure, the retry scheduler, the sweep). A failing probe
// throws the raw error `ssh` gave, passed through the real classifier of the probe.
const probe = vi.hoisted(() => ({ failure: null as null | (() => Error), calls: 0 }));
vi.mock("@paperclipai/adapter-utils/ssh", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@paperclipai/adapter-utils/ssh")>();
  return {
    ...actual,
    ensureSshWorkspaceReady: async (config: { remoteWorkspacePath: string }) => {
      probe.calls += 1;
      if (probe.failure) throw actual.withSshLeaseProbeFailureCause(probe.failure());
      return { remoteCwd: config.remoteWorkspacePath };
    },
  };
});

// TR-2093: the probe killed by its own 15 s timeout, nothing printed. The short-command launcher reports it so.
const killedByLocalTimeout = () => Object.assign(new Error("Process exited with code -1"),
  { code: null, killed: true, signal: "SIGTERM", stdout: "", stderr: "" });
const sshExit255 = (stderr: string) => () => Object.assign(new Error(stderr),
  { code: 255, killed: false, stdout: "", stderr: `${stderr}\n` });

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const environmentId = "6f1c1e8a-3f5b-4b55-9a2e-6f0f6b1b8f11";

describe("ssh outage on the provider wait lane: an ssh environment waits 12 h", () => {
  const now = new Date("2026-11-20T03:30:00.000Z");
  const failed = (provider: string | null) => ({ errorCode: "environment_provider_unavailable",
    resultJson: { environmentProvider: { environmentId, environmentName: "Infra server" },
      ...(provider ? { providerFailure: { provider, phase: "startup", retryability: "transient" } } : {}) } });
  const waiting = (provider: string | null, attempt: number, waitedMs: number) => {
    const first = environmentProviderWaitFor(failed(provider), new Date(now.getTime() - waitedMs))!;
    return { ...failed(provider), scheduledRetryReason: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON, scheduledRetryAttempt: attempt,
      contextSnapshot: { [ENVIRONMENT_PROVIDER_WAIT_KEY]: first } };
  };

  it("gives the 12 h ceiling to a failed ssh lease only, and carries it in the saved wait", () => {
    expect(SSH_ENVIRONMENT_PROVIDER_WAIT.ceilingMs).toBe(12 * HOUR);
    expect(environmentProviderWaitFor(failed("ssh"), now)).toEqual({ environmentId, environmentName: "Infra server",
      waitingSince: now.toISOString(), ceilingMs: 12 * HOUR });
    for (const provider of ["daytona", "e2b", "local", null]) {
      expect(environmentProviderWaitFor(failed(provider), now)).toEqual({ environmentId, environmentName: "Infra server",
        waitingSince: now.toISOString() });
    }
    // The saved wait keeps the ssh ceiling, and no other value.
    expect(readEnvironmentProviderWait({ [ENVIRONMENT_PROVIDER_WAIT_KEY]: { environmentId, waitingSince: now.toISOString(),
      ceilingMs: 12 * HOUR } })).toMatchObject({ ceilingMs: 12 * HOUR });
    expect(readEnvironmentProviderWait({ [ENVIRONMENT_PROVIDER_WAIT_KEY]: { environmentId, waitingSince: now.toISOString(),
      ceilingMs: 99 * HOUR } })).not.toHaveProperty("ceilingMs");
  });

  it("keeps an ssh wait past 30 minutes and up to 12 h, and ends it at 12 h; other providers keep 30 minutes", () => {
    expect(environmentProviderWaitRetry(waiting("ssh", 8, 31 * MINUTE), now)).toMatchObject({
      retryReason: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON, delayMs: 5 * MINUTE, maxAttempts: 9 + 138 });
    expect(environmentProviderWaitRetry(waiting("ssh", 140, 12 * HOUR - MINUTE), now)).toMatchObject({
      delayMs: MINUTE, maxAttempts: 142 });
    expect(environmentProviderWaitRetry(waiting("ssh", 141, 12 * HOUR), now)).toMatchObject({ maxAttempts: 141 });
    expect(environmentProviderWaitRetry(waiting("daytona", 8, 31 * MINUTE), now)).toMatchObject({ maxAttempts: 8 });
    expect(environmentProviderWaitRetry(waiting(null, 8, 31 * MINUTE), now)).toMatchObject({ maxAttempts: 8 });
  });

  // A person's "Retry now" spends an attempt without its delay, so the count can run far ahead of the time.
  it("lets the 12 h end an ssh wait and never the number of attempts; other providers keep their twelve", () => {
    for (const attempt of [0, 1, 148, 149, 150, 1_000]) {
      for (const leftMs of [12 * HOUR, HOUR, MINUTE, 1]) {
        const retry = environmentProviderWaitRetry(waiting("ssh", attempt, 12 * HOUR - leftMs), now)!;
        // What is left at the longest delay still fits after this attempt.
        expect((retry.maxAttempts - attempt - 1) * 5 * MINUTE).toBeGreaterThanOrEqual(leftMs);
        expect(retry.delayMs).toBeLessThanOrEqual(leftMs);
      }
      expect(environmentProviderWaitRetry(waiting("ssh", attempt, 12 * HOUR), now)).toMatchObject({ maxAttempts: attempt });
    }
    expect(environmentProviderWaitRetry(waiting("daytona", 12, 20 * MINUTE), now)).toMatchObject({ maxAttempts: 12 });
  });

  it("says 12 hours on the run and on the notice of an ssh environment, 30 minutes for the others", () => {
    const failure = (driver: string) => new EnvironmentProviderUnavailableError({ environmentId, environmentName: "Infra server",
      driver, evidence: { errorCode: "ETIMEDOUT" }, cause: new Error("probe") }).providerFailure.message;
    expect(failure("ssh")).toContain("if it stays unavailable for 12 hours, use Retry once it is available.");
    expect(failure("sandbox")).toContain("if it stays unavailable for 30 minutes, use Retry once it is available.");
    const notice = (provider: string | null) => JSON.stringify(buildStrandedRecoveryEscalationNotice({
      recoveryActionId: randomUUID(), recoveryCause: "environment_provider_unavailable", recoveryOwner: null,
      sourceRun: { id: randomUUID(), status: "failed", errorCode: "environment_provider_unavailable", providerFailureProvider: provider },
    }));
    expect(notice("ssh")).toContain("Paperclip kept retrying automatically for 12 hours");
    expect(notice("daytona")).toContain("Paperclip kept retrying automatically for 30 minutes");
    expect(notice(null)).toContain("Paperclip kept retrying automatically for 30 minutes");
  });

  it("counts the provider wait among the preparation waits, which carry an answered question and a person's Retry", () => {
    expect(isPreparationWaitRetryReason(ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON)).toBe(true);
    expect(isResolvedInteractionContinuationWakeContext({ interactionId: randomUUID(), interactionStatus: "accepted",
      mutation: "interaction", retryReason: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON })).toBe(true);
  });
});

const describePostgres = recoveryPostgresSupport.supported ? describe : describe.skip;
if (!recoveryPostgresSupport.supported) console.warn(`Skipping ssh lease outage tests: ${recoveryPostgresSupport.reason}`);

describePostgres("ssh lease outage on the real run path (TR-2093)", () => {
  const ADAPTER = "ssh_lease_outage_test";
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>> | null = null;
  let workspaceCwd!: string;
  const oldHome = process.env.PAPERCLIP_HOME;
  let home!: string;
  const executedRunIds: string[] = [];

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("paperclip-ssh-lease-outage-");
    db = createDb(temporary.connectionString);
    home = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-lease-outage-home-"));
    process.env.PAPERCLIP_HOME = home;
    heartbeat = heartbeatService(db);
    workspaceCwd = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-lease-outage-"));
    registerServerAdapter({
      type: ADAPTER, supportsLocalAgentJwt: false,
      execute: async (input) => {
        executedRunIds.push(input.runId);
        await db.update(issues).set({ status: "done" }).where(eq(issues.id, String(input.context.issueId)));
        return { exitCode: 0, signal: null, timedOut: false, resultJson: {} };
      },
      testEnvironment: async () => ({ adapterType: ADAPTER, status: "pass", checks: [], testedAt: new Date().toISOString() }),
    });
  }, 240_000);

  afterEach(async () => {
    probe.failure = null;
    probe.calls = 0;
    executedRunIds.length = 0;
    await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date() })
      .where(sql`${heartbeatRuns.status} in ('running', 'queued', 'scheduled_retry')`);
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
  });

  afterAll(async () => {
    await heartbeat?.drainActiveRunExecutions();
    unregisterServerAdapter(ADAPTER);
    if (workspaceCwd) await fs.rm(workspaceCwd, { recursive: true, force: true });
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
    if (oldHome === undefined) delete process.env.PAPERCLIP_HOME; else process.env.PAPERCLIP_HOME = oldHome;
    if (home) await fs.rm(home, { recursive: true, force: true });
  });

  type Fixture = { companyId: string; agentId: string; issueId: string; environmentId: string };

  async function seed(input: { remoteManagedProject?: boolean } = {}): Promise<Fixture> {
    await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
    const companyId = randomUUID(), projectId = randomUUID(), projectWorkspaceId = randomUUID();
    const agentId = randomUUID(), issueId = randomUUID(), sshEnvironmentId = randomUUID();
    const issuePrefix = `S${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const now = new Date();
    await db.insert(companies).values({ id: companyId, name: "Ssh outage fixture", issuePrefix,
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: "responsible-user" });
    await db.insert(authUsers).values({ id: "responsible-user", name: "Responsible user", email: "ssh-outage@example.test", createdAt: now, updatedAt: now })
      .onConflictDoNothing();
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member" });
    await db.insert(projects).values({ id: projectId, companyId, name: "Infra project" });
    await db.insert(projectWorkspaces).values({ id: projectWorkspaceId, companyId, projectId, name: "Primary workspace",
      ...(input.remoteManagedProject ? { sourceType: "remote_managed" } : { sourceType: "local_path", cwd: workspaceCwd }), isPrimary: true });
    // An infrastructure server: an ssh environment, the default of the role.
    await db.insert(environments).values({ id: sshEnvironmentId, name: `Infra server ${sshEnvironmentId.slice(0, 8)}`, driver: "ssh", status: "active",
      config: { host: "infra-test.invalid", username: "infra-role", remoteWorkspacePath: workspaceCwd } });
    await db.insert(agents).values({ id: agentId, companyId, name: "Infra Manager", role: "engineer", status: "idle",
      adapterType: ADAPTER, adapterConfig: {}, runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      defaultEnvironmentId: sshEnvironmentId, permissions: {} });
    await db.insert(issues).values({ id: issueId, companyId, title: "Infra task", status: "in_progress", priority: "medium",
      responsibleUserId: "responsible-user", assigneeAgentId: agentId, projectId, projectWorkspaceId, issueNumber: 1, identifier: `${issuePrefix}-1` });
    return { companyId, agentId, issueId, environmentId: sshEnvironmentId };
  }

  const runsOf = (f: Fixture) => db.select().from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.companyId, f.companyId), eq(heartbeatRuns.agentId, f.agentId)))
    .orderBy(asc(heartbeatRuns.createdAt), asc(heartbeatRuns.id));
  const issueOf = async (f: Fixture) => (await db.select().from(issues).where(eq(issues.id, f.issueId)))[0]!;
  const actionsOf = (f: Fixture) => db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, f.issueId));
  const scheduledOf = async (f: Fixture) => (await runsOf(f)).filter((run) => run.status === "scheduled_retry");

  async function start(f: Fixture, wakeReason = "issue_assigned") {
    const run = await heartbeat.invoke(f.agentId, "assignment", { issueId: f.issueId, wakeReason }, "system");
    expect(run).not.toBeNull();
    await heartbeat.drainActiveRunExecutions();
    return (await heartbeat.getRun(run!.id))!;
  }

  // The retry that is waiting comes due, as it would in real time, and runs.
  async function promote(f: Fixture) {
    const scheduled = await scheduledOf(f);
    expect(scheduled).toHaveLength(1);
    await heartbeat.promoteDueScheduledRetries(new Date(scheduled[0]!.scheduledRetryAt!.getTime() + 1_000));
    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();
    return (await heartbeat.getRun(scheduled[0]!.id))!;
  }

  // The wait starts at the first failed lease: no fast transient retry before it, and no failure spent.
  async function expectWaitStarted(f: Fixture) {
    const scheduled = await scheduledOf(f);
    expect(scheduled).toHaveLength(1);
    const wait = scheduled[0];
    expect(wait).toMatchObject({ scheduledRetryReason: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON, scheduledRetryAttempt: 1 });
    expect(wait!.contextSnapshot).toMatchObject({ executionRetryAccounting: { failureRetries: 0 } });
    expect(wait!.contextSnapshot?.[ENVIRONMENT_PROVIDER_WAIT_KEY]).toMatchObject({ environmentId: f.environmentId, ceilingMs: 12 * HOUR });
    return wait!;
  }

  // Move every run of the role back in time, with the start of its provider wait, as if that much time had passed.
  async function age(f: Fixture, minutes: number) {
    await db.execute(sql`update heartbeat_runs set
      created_at = created_at - make_interval(mins => ${minutes}),
      started_at = started_at - make_interval(mins => ${minutes}),
      finished_at = finished_at - make_interval(mins => ${minutes}),
      scheduled_retry_at = scheduled_retry_at - make_interval(mins => ${minutes})
      where company_id = ${f.companyId} and agent_id = ${f.agentId}`);
    for (const run of await runsOf(f)) {
      const wait = run.contextSnapshot?.[ENVIRONMENT_PROVIDER_WAIT_KEY] as { waitingSince?: string } | undefined;
      if (!wait?.waitingSince) continue;
      await db.update(heartbeatRuns).set({ contextSnapshot: { ...run.contextSnapshot, [ENVIRONMENT_PROVIDER_WAIT_KEY]: { ...wait,
        waitingSince: new Date(Date.parse(wait.waitingSince) - minutes * MINUTE).toISOString() } } }).where(eq(heartbeatRuns.id, run.id));
    }
  }

  it("TR-2093: the lease fails for more than 30 minutes, then the link returns; the run starts by itself, the issue is never blocked", async () => {
    const f = await seed();
    probe.failure = killedByLocalTimeout;
    const first = await start(f);
    expect(first).toMatchObject({ status: "failed", errorCode: "environment_provider_unavailable" });
    expect(first.error).toContain("(ssh)");
    expect(first.resultJson).toMatchObject({ providerFailure: { provider: "ssh", phase: "startup", providerCode: "ETIMEDOUT", retryability: "transient" },
      environmentProvider: { environmentId: f.environmentId } });
    await expectWaitStarted(f);

    // Eight attempts in the wait, each due after its delay; the delay grows and then stays at five minutes.
    const delays: number[] = [];
    let previous = (await runsOf(f)).filter((run) => run.status === "failed").at(-1)!;
    for (let attempt = 1; attempt <= 8; attempt += 1) {
      const [retry] = await scheduledOf(f);
      expect(retry).toMatchObject({ retryOfRunId: previous.id, scheduledRetryReason: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON, scheduledRetryAttempt: attempt });
      expect(retry!.contextSnapshot).toMatchObject({ executionRetryAccounting: { failureRetries: 0 } });
      // Read again: the rows were moved back in time since `previous` was read.
      const predecessor = (await heartbeat.getRun(previous.id))!;
      delays.push(Math.round((retry!.scheduledRetryAt!.getTime() - predecessor.finishedAt!.getTime()) / 10_000) * 10);
      // Between two attempts the issue is at work, held by the waiting retry, and the sweep leaves it alone.
      expect(await issueOf(f)).toMatchObject({ status: "in_progress", executionRunId: retry!.id });
      await heartbeat.reconcileStrandedAssignedIssues({ companyId: f.companyId });
      expect((await issueOf(f)).status).toBe("in_progress");
      expect(await actionsOf(f)).toHaveLength(0);
      previous = await promote(f);
      expect(previous).toMatchObject({ id: retry!.id, status: "failed", errorCode: "environment_provider_unavailable" });
      // Time passes: five minutes per attempt, forty in all.
      await age(f, 5);
    }
    expect(delays).toEqual([30, 60, 120, 240, 300, 300, 300, 300]);
    expect(executedRunIds).toHaveLength(0);
    // Past the official 30 minutes, the wait of an ssh environment goes on.
    const [stillWaiting] = await scheduledOf(f);
    const wait = readEnvironmentProviderWait(stillWaiting!.contextSnapshot)!;
    expect(Date.now() - Date.parse(wait.waitingSince)).toBeGreaterThan(ENVIRONMENT_PROVIDER_WAIT.ceilingMs);
    expect(stillWaiting).toMatchObject({ scheduledRetryAttempt: 9 });

    // The link returns: the retry that is due acquires the lease and the engine runs, once.
    probe.failure = null;
    const done = await promote(f);
    expect(done).toMatchObject({ status: "succeeded", scheduledRetryReason: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON, scheduledRetryAttempt: 9 });
    expect(executedRunIds).toEqual([done.id]);
    expect(probe.calls).toBe(10);
    expect((await issueOf(f)).status).toBe("done");
    expect(await actionsOf(f)).toHaveLength(0);
    expect(await scheduledOf(f)).toHaveLength(0);
  }, 300_000);

  it("a run woken by something else during the outage does not restart the clock", async () => {
    const f = await seed();
    probe.failure = killedByLocalTimeout;
    const first = await start(f);
    // The waiting retry is cancelled before it starts (a gate).
    const cancelWaitingRetry = async () => {
      await db.update(heartbeatRuns).set({ status: "cancelled", errorCode: "issue_waiting_for_response", finishedAt: new Date() })
        .where(and(eq(heartbeatRuns.companyId, f.companyId), eq(heartbeatRuns.status, "scheduled_retry")));
      await db.update(issues).set({ executionRunId: null, executionLockedAt: null, executionAgentNameKey: null }).where(eq(issues.id, f.issueId));
    };
    await cancelWaitingRetry();
    // A run that had started and was cancelled (a pause) sits in the middle: it says nothing about the link.
    const cancelledAt = new Date();
    await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, invocationSource: "automation", triggerDetail: "system",
      status: "cancelled", errorCode: "agent_paused", createdAt: cancelledAt, startedAt: cancelledAt, finishedAt: cancelledAt,
      contextSnapshot: { issueId: f.issueId, taskId: f.issueId } });
    // Six hours later a comment wakes the role: a new run, not a retry of the first one. It fails on the lease too, and
    // its wait counts from the first failure.
    await age(f, 6 * 60);
    const woken = await start(f, "issue_commented");
    expect(woken).toMatchObject({ status: "failed", errorCode: "environment_provider_unavailable", retryOfRunId: null });
    const outageStart = async () => (await heartbeat.getRun(first.id))!.finishedAt!;
    const wait = readEnvironmentProviderWait((await expectWaitStarted(f)).contextSnapshot)!;
    expect(wait.waitingSince).toBe((await outageStart()).toISOString());
    // Again 12 h 05 after the first failure: same outage, so nothing more is queued.
    await cancelWaitingRetry();
    await age(f, 6 * 60 + 5);
    const late = await start(f, "issue_commented");
    expect(late).toMatchObject({ status: "failed", errorCode: "environment_provider_unavailable", retryOfRunId: null });
    expect((await readSshLeaseOutageStart(db, late)).getTime()).toBe((await outageStart()).getTime());
    expect(await scheduledOf(f)).toHaveLength(0);
  }, 180_000);

  it("while it waits, the task shows a retry scheduled by the system, with the ssh failure, and no hold", async () => {
    const f = await seed();
    probe.failure = killedByLocalTimeout;
    await start(f);
    const waiting = await issueOf(f);
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
    // What the task reads during the wait itself: when the next try is due, a Retry, and the failed environment by name.
    const [environment] = await db.select().from(environments).where(eq(environments.id, f.environmentId));
    for (const attempt of [1, 2]) {
      const [retry] = await scheduledOf(f);
      expect(retry).toMatchObject({ scheduledRetryReason: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON, scheduledRetryAttempt: attempt });
      const presentation = await taskInterruptionPresentation(db, waiting);
      expect(presentation).toMatchObject({ state: "retry_scheduled", responsibility: "system", canRetry: true,
        nextRetryAt: retry!.scheduledRetryAt!.toISOString(),
        providerFailure: { provider: "ssh", phase: "startup", retryability: "transient", message: expect.stringContaining(environment!.name) } });
      expect(presentation).not.toHaveProperty("retryWait");
      expect(await issueService(db).getCurrentScheduledRetry(f.issueId)).toMatchObject({ runId: retry!.id, status: "scheduled_retry",
        scheduledRetryAttempt: attempt, waitingForEnvironmentDriver: "ssh" });
      await promote(f);
    }
  }, 180_000);

  it("a person's Retry during the wait asks the machine at once, even behind an earlier waiter of the same environment", async () => {
    const f = await seed();
    probe.failure = killedByLocalTimeout;
    await start(f);
    const wait = await expectWaitStarted(f);
    // Another task has waited for the same machine for longer: it is the one that probes.
    await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, invocationSource: "automation",
      triggerDetail: "system", status: "scheduled_retry", scheduledRetryReason: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON,
      scheduledRetryAttempt: 3, scheduledRetryAt: new Date(Date.now() + 5 * MINUTE),
      contextSnapshot: { [ENVIRONMENT_PROVIDER_WAIT_KEY]: { environmentId: f.environmentId, environmentName: null,
        waitingSince: new Date(Date.now() - 50 * MINUTE).toISOString(), ceilingMs: 12 * HOUR } } });
    // By itself the due retry stays parked behind it.
    await heartbeat.promoteDueScheduledRetries(new Date(wait.scheduledRetryAt!.getTime() + 1_000));
    expect((await heartbeat.getRun(wait.id))!.status).toBe("scheduled_retry");
    expect(probe.calls).toBe(1);
    // The machine is back and a person says so.
    probe.failure = null;
    expect(await heartbeat.retryScheduledRetryNow({ issueId: f.issueId, actor: { actorType: "user", actorId: "responsible-user" } }))
      .toMatchObject({ outcome: "promoted" });
    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();
    expect(await heartbeat.getRun(wait.id)).toMatchObject({ status: "succeeded" });
    expect(executedRunIds).toEqual([wait.id]);
  }, 180_000);

  it.each([
    { project: "a project with its own directory", remoteManagedProject: false },
    { project: "a remote-managed project", remoteManagedProject: true },
  ])("the Board's Retry during the outage fails on the lease too, and its run keeps being retried ($project)", async ({ remoteManagedProject }) => {
    const f = await seed({ remoteManagedProject });
    // A first run failed for a reason that is not the network (a refused key): nothing is retried.
    probe.failure = sshExit255("infra-role@203.0.113.20: Permission denied (publickey).");
    const first = await start(f);
    expect(first).toMatchObject({ status: "failed", errorCode: "setup_failed" });
    expect(await scheduledOf(f)).toHaveLength(0);
    // The key is repaired, a person clicks Retry, and the link drops at that moment.
    probe.failure = killedByLocalTimeout;
    const receipt = await requestTaskRetry({ db, companyId: f.companyId, issueId: f.issueId, actorId: "responsible-user",
      actorSource: "local_implicit", observedRunId: first.id, idempotencyKey: randomUUID() });
    expect(receipt).toMatchObject({ accepted: true });
    await heartbeat.resumeTaskRetry(f.companyId, receipt.requestId!);
    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();
    const retried = (await runsOf(f)).filter((run) => run.status === "failed" && run.id !== first.id);
    expect(retried).toHaveLength(1);
    expect(retried[0]).toMatchObject({ errorCode: "environment_provider_unavailable" });
    // The person's run is retried like any other: one retry is scheduled behind it.
    const scheduled = await scheduledOf(f);
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]).toMatchObject({ retryOfRunId: retried[0]!.id, scheduledRetryReason: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON });
    expect((await issueOf(f)).status).toBe("in_progress");
    // What such a run needs once it has its lease is the same as for any retried run. A project with its own directory
    // would need a Git checkout for the Retry's isolated workspace, so the rest is proven on a remote-managed project,
    // whose task directory each later run reuses: it is waited out like any other, and starts when the link returns.
    if (!remoteManagedProject) return;
    const second = await promote(f);
    expect(second).toMatchObject({ status: "failed", errorCode: "environment_provider_unavailable" });
    expect((await scheduledOf(f))[0]).toMatchObject({ scheduledRetryReason: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON, scheduledRetryAttempt: 2 });
    probe.failure = null;
    const worked = await promote(f);
    expect(worked).toMatchObject({ status: "succeeded" });
    expect(executedRunIds).toEqual([worked.id]);
    expect((await issueOf(f)).status).toBe("done");
  }, 180_000);

  it("the continuation of an answered question fails on the lease: it takes the wait at once and still carries the question", async () => {
    const f = await seed();
    probe.failure = killedByLocalTimeout;
    const interactionId = randomUUID();
    // The question exists and a person accepted it: the server keeps its reference on the run only then.
    await db.insert(issueThreadInteractions).values({
      id: interactionId, companyId: f.companyId, issueId: f.issueId, status: "accepted", kind: "request_confirmation",
      continuationPolicy: "wake_assignee", payload: { version: 1, prompt: "Restart the service now?" },
    } as never);
    // The wake the server sends when a question is answered (routes/issues.ts).
    const run = await heartbeat.wakeup(f.agentId, {
      source: "automation", triggerDetail: "system", reason: "issue_commented",
      payload: { issueId: f.issueId, interactionId, interactionKind: "request_confirmation", interactionStatus: "accepted",
        sourceCommentId: null, sourceRunId: null, mutation: "interaction" },
      idempotencyKey: `interaction:${interactionId}:accepted`,
      requestedByActorType: "user", requestedByActorId: "responsible-user",
      // The context of a continuation the server recognises as the answer to a question
      // (isResolvedInteractionContinuationWakeContext): the mark is in the context too.
      contextSnapshot: { issueId: f.issueId, taskId: f.issueId, interactionId, interactionKind: "request_confirmation",
        interactionStatus: "accepted", sourceCommentId: null, sourceRunId: null, wakeReason: "issue_commented",
        mutation: "interaction", source: "issue.interaction.accept" },
    });
    expect(run).not.toBeNull();
    await heartbeat.drainActiveRunExecutions();
    const failed = (await heartbeat.getRun(run!.id))!;
    expect(failed).toMatchObject({ status: "failed", errorCode: "environment_provider_unavailable" });
    expect(isResolvedInteractionContinuationWakeContext(failed.contextSnapshot)).toBe(true);
    const [retry] = await scheduledOf(f);
    // Neither the interaction lane and its two attempts, nor a fast retry that would lose the question: the wait.
    expect(retry).toMatchObject({ retryOfRunId: failed.id, scheduledRetryReason: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON, scheduledRetryAttempt: 1 });
    expect(retry!.contextSnapshot).toMatchObject({ mutation: "interaction", interactionId, interactionStatus: "accepted",
      retryReason: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON });
    expect(isResolvedInteractionContinuationWakeContext(retry!.contextSnapshot)).toBe(true);
    const [retryWake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, retry!.wakeupRequestId!));
    expect(retryWake!.payload).toMatchObject({ mutation: "interaction", interactionId, interactionStatus: "accepted",
      retryReason: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON });
    // A third and a fourth failure: still the wait, past the interaction lane's two attempts.
    await promote(f);
    await promote(f);
    const third = await promote(f);
    expect(third.status).toBe("failed");
    const [fourth] = await scheduledOf(f);
    expect(fourth).toMatchObject({ scheduledRetryReason: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON, scheduledRetryAttempt: 4 });
    expect(isResolvedInteractionContinuationWakeContext(fourth!.contextSnapshot)).toBe(true);
    expect((await issueOf(f)).status).toBe("in_progress");
    expect(await actionsOf(f)).toHaveLength(0);
  }, 180_000);

  it.each([
    ["a connection that times out", sshExit255("ssh: connect to host 203.0.113.20 port 22: Connection timed out"), "ETIMEDOUT"],
    ["a link cut during the key exchange", sshExit255("kex_exchange_identification: read: Connection reset by peer"), "ECONNRESET"],
    ["a name that cannot be resolved for now", sshExit255("ssh: Could not resolve hostname infra-role: Temporary failure in name resolution"), "EAI_AGAIN"],
  ] as Array<[string, () => Error, string]>)("takes the same wait for %s", async (_name, failure, code) => {
    const f = await seed();
    probe.failure = failure;
    const first = await start(f);
    expect(first).toMatchObject({ status: "failed", errorCode: "environment_provider_unavailable" });
    expect(first.resultJson).toMatchObject({ providerFailure: { provider: "ssh", providerCode: code } });
    await expectWaitStarted(f);
  }, 180_000);

  it.each([
    ["a refused key", sshExit255("infra-role@203.0.113.20: Permission denied (publickey).")],
    ["an unknown host", sshExit255("ssh: Could not resolve hostname infra-role: Name or service not known")],
    ["a changed host key", sshExit255("Host key verification failed.")],
  ] as Array<[string, () => Error]>)("%s is no outage: no wait, and the sweep blocks the task", async (_name, failure) => {
    const f = await seed();
    probe.failure = failure;
    const first = await start(f);
    expect(first).toMatchObject({ status: "failed", errorCode: "setup_failed" });
    expect(await scheduledOf(f)).toHaveLength(0);
    await heartbeat.reconcileStrandedAssignedIssues({ companyId: f.companyId });
    await heartbeat.drainActiveRunExecutions();
    expect((await issueOf(f)).status).toBe("blocked");
    expect((await actionsOf(f))[0]).toMatchObject({ kind: "stranded_assigned_issue", status: "active" });
  }, 180_000);

  it("past 12 h the wait stops, says so on the run, and queues nothing more", async () => {
    const f = await seed();
    probe.failure = killedByLocalTimeout;
    await start(f);
    await expectWaitStarted(f);
    // Twelve hours and one minute have passed since the wait began.
    await age(f, 12 * 60 + 1);
    const last = await promote(f);
    expect(last).toMatchObject({ status: "failed", errorCode: "environment_provider_unavailable", scheduledRetryAttempt: 1 });
    expect(await scheduledOf(f)).toHaveLength(0);
    expect(environmentProviderWaitRetry(last, new Date())).toMatchObject({ maxAttempts: 1 });
    const events = await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, last.id));
    expect(events.some((event) => String(event.message).includes("Bounded retry exhausted after 1 scheduled attempts"))).toBe(true);
  }, 180_000);

  // Independent review of 0035512b: the continuation of an accepted plan was escalated at the exhaustion of the
  // interaction lane; in the outage lane it ended `retry_exhausted` and nobody was told (a role resumes after an
  // approval, and the machine stays cut for more than 12 h). On the provider wait lane the same escalation holds
  // (retries.ts, reportRetryExhausted).
  it("past 12 h, the continuation of an accepted plan is escalated: the issue is blocked for the Board and the plan card says so", async () => {
    const f = await seed();
    probe.failure = killedByLocalTimeout;
    const interactionId = randomUUID();
    await db.insert(issueThreadInteractions).values({
      id: interactionId, companyId: f.companyId, issueId: f.issueId, status: "accepted", kind: "request_confirmation",
      continuationPolicy: "wake_assignee",
      payload: { version: 1, prompt: "Approve the plan?", target: { type: "issue_document", key: "plan" } },
    } as never);
    const run = await heartbeat.wakeup(f.agentId, {
      source: "automation", triggerDetail: "system", reason: "issue_commented",
      payload: { issueId: f.issueId, interactionId, interactionKind: "request_confirmation", interactionStatus: "accepted",
        sourceCommentId: null, sourceRunId: null, mutation: "interaction" },
      idempotencyKey: `interaction:${interactionId}:accepted`,
      requestedByActorType: "user", requestedByActorId: "responsible-user",
      contextSnapshot: { issueId: f.issueId, taskId: f.issueId, interactionId, interactionKind: "request_confirmation",
        interactionStatus: "accepted", sourceCommentId: null, sourceRunId: null, wakeReason: "issue_commented",
        mutation: "interaction", source: "issue.interaction.accept" },
    });
    await heartbeat.drainActiveRunExecutions();
    expect((await heartbeat.getRun(run!.id))!).toMatchObject({ status: "failed", errorCode: "environment_provider_unavailable" });
    expect((await scheduledOf(f))[0]).toMatchObject({ scheduledRetryReason: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON });
    await promote(f);
    // Within the 12 h nothing is escalated: the lane waits.
    expect((await issueOf(f)).status).toBe("in_progress");
    expect(await actionsOf(f)).toHaveLength(0);
    await age(f, 12 * 60 + 1);
    const last = await promote(f);
    expect(last).toMatchObject({ status: "failed", errorCode: "environment_provider_unavailable" });
    expect(isResolvedInteractionContinuationWakeContext(last.contextSnapshot)).toBe(true);
    expect(await scheduledOf(f)).toHaveLength(0);
    // The exhaustion is escalated, as the interaction lane did: blocked, a Board action, and the card of the plan.
    await expect.poll(async () => (await issueOf(f)).status, { timeout: 30_000 }).toBe("blocked");
    expect(await actionsOf(f)).toEqual([expect.objectContaining({ status: "active", ownerType: "board" })]);
    const [interaction] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, interactionId));
    expect(JSON.stringify(interaction!.result)).toContain("needs_attention");
    expect(JSON.stringify(interaction!.result)).toContain(last.id);
  }, 180_000);

  // What the general case becomes past 12 h: the exhausted run ends the wait, and the issue is blocked by the block of
  // stranded work (escalateStrandedAssignedIssue) with its Board action, the one place STUDIO-0083 wakes the role's
  // direct manager from. The official action at the end of a provider wait is the system's; that stays for the others.
  it("past 12 h, a run that carries no answered question ends exhausted and the issue is blocked with the Board action of stranded work", async () => {
    const f = await seed();
    probe.failure = killedByLocalTimeout;
    await start(f);
    await expectWaitStarted(f);
    await promote(f);
    expect((await issueOf(f)).status).toBe("in_progress");
    await age(f, 12 * 60 + 1);
    const last = await promote(f);
    expect(await scheduledOf(f)).toHaveLength(0);
    const events = await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, last.id));
    expect(events.some((event) => String(event.message).includes("Bounded retry exhausted"))).toBe(true);
    await expect.poll(async () => (await issueOf(f)).status, { timeout: 30_000 }).toBe("blocked");
    expect(await actionsOf(f)).toEqual([expect.objectContaining({ kind: "stranded_assigned_issue", status: "active", ownerType: "board",
      wakePolicy: expect.objectContaining({ type: "board_escalation" }) })]);
    // The assigned-work sweep, which continues other Board blocks by itself, leaves this one to the person. It looks once
    // the ended run has settled (90 s: SETTLING_GRACE_MS, services/recovery/assigned-work-invariant.ts).
    await age(f, 2);
    expect(await heartbeat.checkAssignedWorkInvariant({ companyId: f.companyId, issueId: f.issueId })).toMatchObject({ outcome: "left_to_hold_owner" });
    expect((await runsOf(f)).filter((run) => run.status !== "failed")).toEqual([]);
    // The normal Retry still works: the machine is back, the person's run starts and the task goes on.
    const presentation = await taskInterruptionPresentation(db, await issueOf(f));
    expect(presentation).toMatchObject({ state: "failed", canRetry: true, observedRunId: last.id });
    probe.failure = null;
    const receipt = await requestTaskRetry({ db, companyId: f.companyId, issueId: f.issueId, actorId: "responsible-user",
      actorSource: "local_implicit", observedRunId: last.id, idempotencyKey: randomUUID() });
    expect(receipt).toMatchObject({ accepted: true });
    await heartbeat.resumeTaskRetry(f.companyId, receipt.requestId!);
    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();
    expect((await runsOf(f)).at(-1)).toMatchObject({ status: "succeeded" });
    expect((await issueOf(f)).status).toBe("done");
  }, 180_000);

  // The run keeps the code of STUDIO-0052 instead of a new one. Seven places of the server already know that
  // code; a new code forgotten in one of them would put a Board hold back in the middle of a cut. This case
  // walks an ssh outage through each of them.
  it("an ssh outage passes each of the seven places that know the code environment_provider_unavailable", async () => {
    const f = await seed();
    probe.failure = killedByLocalTimeout;
    const first = await start(f);
    // 1. failRunSetup gives the run the code of the transient provider failure (run-completion.ts).
    expect(first).toMatchObject({ status: "failed", errorCode: "environment_provider_unavailable" });
    expect(first.resultJson).toMatchObject({ executionRecovery: { kind: "bootstrap", providerWorkStarted: false } });
    // 2. isTransientWorkspacePreparationCode (failed-preparation-retry.ts): the failure is retried at all.
    expect(isTransientWorkspacePreparationCode(first.errorCode)).toBe(true);
    expect((await scheduledOf(f))[0]).toMatchObject({ retryOfRunId: first.id });
    // 3 and 4. The retry of an answered question's continuation: for an ssh outage the provider wait owns it
    // (run-completion.ts, interactionOwnsRetry), so the interaction lane's own list is not on this path. The case
    // "the continuation of an answered question" proves it; other providers keep that lane.
    // 5. legacyExecutionNeedsReconciliation (legacy-execution-recovery.ts): no Board hold for a failure
    // before any provider work.
    expect(legacyExecutionNeedsReconciliation(first)).toBe(false);
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
    await heartbeat.reconcileStrandedAssignedIssues({ companyId: f.companyId });
    expect((await issueOf(f)).status).toBe("in_progress");
    expect(await actionsOf(f)).toHaveLength(0);

    // Past the bound the wait stops; what follows is the path the code has today.
    await expectWaitStarted(f);
    await age(f, 12 * 60 + 1);
    const last = await promote(f);
    expect(await scheduledOf(f)).toHaveLength(0);
    // 6. NON_RETRYABLE_CONTINUATION_ERROR_CODES (recovery/service.ts): the sweep does not start its own
    // generic continuation on top of the spent wait.
    expect(classifyContinuationFailure(last)).toMatchObject({ kind: "non_retryable", errorCode: "environment_provider_unavailable" });
    await heartbeat.reconcileStrandedAssignedIssues({ companyId: f.companyId });
    await heartbeat.drainActiveRunExecutions();
    expect((await runsOf(f)).map((run) => run.status)).toEqual(["failed", "failed"]);
    expect((await issueOf(f)).status).toBe("blocked");
    expect((await actionsOf(f))[0]).toMatchObject({ kind: "stranded_assigned_issue", status: "active" });
    // 7. The notice of that code (recovery/stranded-notice.ts), not a generic one, with the wait of an ssh environment.
    const notices = (await db.select().from(issueComments).where(eq(issueComments.issueId, f.issueId))).filter((row) => row.authorType === "system");
    expect(notices.some((row) => row.body.includes("Retry the task once the provider is available"))).toBe(true);
    expect(JSON.stringify(notices.map((row) => [row.body, row.presentation]))).toContain("Environment provider was temporarily unavailable");
    expect(JSON.stringify(notices.map((row) => [row.body, row.presentation]))).toContain("kept retrying automatically for 12 hours");
  }, 240_000);

  // The server is upgraded while an ssh outage is under way: the retry that waits was written by the version before.
  it("a retry that was already waiting at the upgrade joins the wait, on the same clock and with no failure spent", async () => {
    const f = await seed();
    probe.failure = killedByLocalTimeout;
    const first = await start(f);
    const { [ENVIRONMENT_PROVIDER_WAIT_KEY]: _wait, ...context } = (await expectWaitStarted(f)).contextSnapshot!;
    const formerReason = "ssh_lease_outage_wait";
    await db.update(heartbeatRuns).set({ scheduledRetryReason: formerReason, scheduledRetryAttempt: 6,
      contextSnapshot: { ...context, retryReason: formerReason, wakeReason: "ssh_lease_outage_retry" } })
      .where(and(eq(heartbeatRuns.companyId, f.companyId), eq(heartbeatRuns.status, "scheduled_retry")));
    await age(f, 40);
    const former = await promote(f);
    expect(former).toMatchObject({ status: "failed", errorCode: "environment_provider_unavailable", scheduledRetryReason: formerReason });
    const next = await expectWaitStarted(f);
    expect(next.retryOfRunId).toBe(former.id);
    expect(readEnvironmentProviderWait(next.contextSnapshot)!.waitingSince).toBe((await heartbeat.getRun(first.id))!.finishedAt!.toISOString());
    expect(isResolvedInteractionContinuationWakeContext({ interactionId: randomUUID(), interactionStatus: "accepted",
      mutation: "interaction", retryReason: formerReason })).toBe(true);
    probe.failure = null;
    expect((await promote(f)).status).toBe("succeeded");
  }, 180_000);

  it("an old outage of the role on another issue does not shorten this one", async () => {
    const f = await seed();
    const [other] = await db.insert(issues).values({ companyId: f.companyId, title: "Another infra task", status: "in_progress",
      assigneeAgentId: f.agentId, issueNumber: 2 }).returning();
    const longAgo = new Date(Date.now() - 13 * 60 * MINUTE);
    await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, invocationSource: "automation", triggerDetail: "system",
      status: "failed", errorCode: "environment_provider_unavailable", createdAt: longAgo, startedAt: longAgo, finishedAt: longAgo,
      resultJson: { providerFailure: { provider: "ssh" }, executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
      contextSnapshot: { issueId: other!.id, taskId: other!.id } });
    probe.failure = killedByLocalTimeout;
    const first = await start(f);
    expect((await readSshLeaseOutageStart(db, first)).getTime()).toBe(first.finishedAt!.getTime());
    expect((await expectWaitStarted(f)).retryOfRunId).toBe(first.id);
  }, 180_000);

  it("a run that got its lease ends the outage: the next one has its own 12 h", async () => {
    const f = await seed();
    probe.failure = killedByLocalTimeout;
    await start(f);
    probe.failure = null;
    const worked = await promote(f);
    expect(worked.status).toBe("succeeded");
    await age(f, 13 * 60);
    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, f.issueId));
    probe.failure = killedByLocalTimeout;
    const again = await start(f, "issue_commented");
    expect(again).toMatchObject({ status: "failed", errorCode: "environment_provider_unavailable" });
    expect((await readSshLeaseOutageStart(db, again)).getTime()).toBe(again.finishedAt!.getTime());
    expect((await expectWaitStarted(f)).retryOfRunId).toBe(again.id);
  }, 180_000);

  it("an old failure of another provider under the same code is not part of the ssh outage", async () => {
    const f = await seed();
    // Thirteen hours ago the same task failed on a sandbox provider (HTTP 502): the same code, another wait.
    const longAgo = new Date(Date.now() - 13 * 60 * MINUTE);
    await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, invocationSource: "automation", triggerDetail: "system",
      status: "failed", errorCode: "environment_provider_unavailable", createdAt: longAgo, startedAt: longAgo, finishedAt: longAgo,
      resultJson: { providerFailure: { provider: "daytona", httpStatus: 502 }, executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
      contextSnapshot: { issueId: f.issueId, taskId: f.issueId } });
    probe.failure = killedByLocalTimeout;
    const startedAt = Date.now();
    const first = await start(f, "issue_commented");
    expect(first).toMatchObject({ status: "failed", errorCode: "environment_provider_unavailable" });
    expect((await scheduledOf(f))[0]).toMatchObject({ retryOfRunId: first.id, scheduledRetryAttempt: 1 });
    // The ssh outage began with this run, not thirteen hours ago: its wait has its own 12 h.
    const wait = readEnvironmentProviderWait((await expectWaitStarted(f)).contextSnapshot)!;
    expect(Date.parse(wait.waitingSince)).toBeGreaterThanOrEqual(startedAt - 1_000);
    expect(wait.ceilingMs).toBe(12 * HOUR);
  }, 180_000);

  it("one minute before 12 h the wait still retries", async () => {
    const f = await seed();
    probe.failure = killedByLocalTimeout;
    await start(f);
    await expectWaitStarted(f);
    await age(f, 12 * 60 - 1);
    const last = await promote(f);
    expect(last.status).toBe("failed");
    expect((await scheduledOf(f))[0]).toMatchObject({ retryOfRunId: last.id, scheduledRetryReason: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON,
      scheduledRetryAttempt: 2 });
  }, 180_000);

  it("a person who pressed Retry now many times during the cut does not end the wait before 12 h", async () => {
    const f = await seed();
    probe.failure = killedByLocalTimeout;
    await start(f);
    const wait = await expectWaitStarted(f);
    // Eleven hours in, one hour left; the attempts a person asked for came on top of those that were due.
    await age(f, 11 * 60);
    await db.update(heartbeatRuns).set({ scheduledRetryAttempt: 149, scheduledRetryAt: new Date(Date.now() + 5 * MINUTE) })
      .where(eq(heartbeatRuns.id, wait.id));
    for (const attempt of [149, 150]) {
      const [retry] = await scheduledOf(f);
      expect(retry).toMatchObject({ scheduledRetryReason: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON, scheduledRetryAttempt: attempt });
      expect(await heartbeat.retryScheduledRetryNow({ issueId: f.issueId, actor: { actorType: "user", actorId: "responsible-user" } }))
        .toMatchObject({ outcome: "promoted" });
      await heartbeat.resumeQueuedRuns();
      await heartbeat.drainActiveRunExecutions();
      expect(await heartbeat.getRun(retry!.id)).toMatchObject({ status: "failed", errorCode: "environment_provider_unavailable" });
    }
    expect((await issueOf(f)).status).toBe("in_progress");
    expect(await actionsOf(f)).toHaveLength(0);
    // The link returns in the last hour: the role starts again by itself.
    probe.failure = null;
    expect(await promote(f)).toMatchObject({ status: "succeeded", scheduledRetryAttempt: 151 });
    expect((await issueOf(f)).status).toBe("done");
  }, 180_000);

  // One waiter per environment probes; the others are parked behind it until its ceiling. For an ssh environment
  // that ceiling is the saved 12 h. The dispatcher parks inside its claim transaction (run-dispatch/adapters/postgres.ts).
  it("parks the later waiter of an ssh environment past 30 minutes, and not that of another provider", async () => {
    const f = await seed();
    const now = new Date();
    async function waiter(waitedMinutes: number, ceilingMs?: number) {
      const waitingSince = new Date(now.getTime() - waitedMinutes * MINUTE).toISOString();
      const [row] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, invocationSource: "automation",
        triggerDetail: "system", status: "scheduled_retry", scheduledRetryReason: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON,
        scheduledRetryAttempt: 3, scheduledRetryAt: now, createdAt: new Date(now.getTime() - 2 * MINUTE),
        contextSnapshot: { issueId: f.issueId, [ENVIRONMENT_PROVIDER_WAIT_KEY]: { environmentId: f.environmentId, environmentName: null,
          waitingSince, ...(ceilingMs ? { ceilingMs } : {}) } } }).returning();
      return row!;
    }
    await waiter(50, 12 * HOUR);
    const later = await waiter(40, 12 * HOUR);
    expect(await db.transaction(async (tx) => parkEnvironmentProviderWaitInTx(tx as never, later, now))).toBe(true);
    await db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.companyId, f.companyId));
    await waiter(50);
    const official = await waiter(40);
    expect(await db.transaction(async (tx) => parkEnvironmentProviderWaitInTx(tx as never, official, now))).toBe(false);
  }, 180_000);
});
