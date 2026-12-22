import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import os from "node:os";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { activityLog, agents, agentWakeupRequests, companies, createDb, environmentLeases, heartbeatRunEvents, heartbeatRuns,
  instanceUserRoles, issueComments, issueRecoveryActions, issueRelations, issueThreadInteractions, issues } from "@paperclipai/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { projectCompanyHolds } from "../modules/agent-lifecycle/adapters/company-policy.js";
import { createLifecycleStore } from "../modules/agent-lifecycle/adapters/postgres.js";
import { configureAgentLifecycle, createAgentLifecycle, createAgentLifecycleEffects } from "./agent-lifecycle.js";
import { createLifecycleDriver } from "./agent-lifecycle-driver.js";
import { currentProcessSpaceHash } from "./controller-process-identity.js";
import { getExecutionBlocker } from "./execution-blocker.js";
import { heartbeatService } from "./heartbeat.js";
import { persistHeartbeatRunProcessMetadata } from "./heartbeat/run-lifecycle.js";
import { recordedLocalExecutionStopped } from "./native-local-process-stop.js";
import { environmentService } from "./environments.js";
import { taskInterruptionPresentation } from "./task-interruption-presentation.js";
import { PAUSE_CUT_WORK_CONTINUED, PAUSE_CUT_WORK_KEPT, PAUSE_CUT_WORK_NOT_CONTINUED, PAUSE_CUT_WORK_REQUEST_FILED,
  continueRunsCutByPause, pauseLiftedOf } from "./pause-resume-continuation.js";

// STUDIO-0074: production, 18-20 Nov 2026. A manual pause cut the runs of a role (run 5f24df87: legacy, cancelled
// `agent_paused`, pauseStop manual, a recorded process that is gone, one local lease released). Each cut run left its
// hold, and after the resume a person had to ask again on every task. The owner decided that the resume of a role
// continues the runs its pause cut.
// Each case pauses the role through the real lifecycle (command, store, worker, driver), writes the cut run as
// production recorded it, then resumes the role through the same lifecycle: the worker makes the role ready and calls
// the driver's ready hook. No case writes an `agent.resumed` activity entry: the person comes from the resume command.
describe("the runs a pause cut, when the role resumes", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let work: ReturnType<typeof configureAgentLifecycle>;
  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("pause-resume-continuation-");
    db = createDb(temporary.connectionString);
    work = configureAgentLifecycle(db, createLifecycleDriver(db, {} as never));
  });
  afterAll(async () => { await work?.stop(); await temporary?.cleanup(); });

  const GONE_PID = 2_000_000_000;
  const HOUR = 3600_000;
  const PERSON = { userId: "board", source: "local_implicit" };
  const TRACES = [PAUSE_CUT_WORK_CONTINUED, PAUSE_CUT_WORK_KEPT, PAUSE_CUT_WORK_NOT_CONTINUED, PAUSE_CUT_WORK_REQUEST_FILED];
  type CutOptions = {
    lease?: "local" | "ssh";
    finishedMinutesAgo?: number;
    /** A run the pause cut before it started: no process, no lease, no hold. */
    neverStarted?: boolean;
    holds?: string[];
    /** Replaces the pause's cancellation record. */
    resultJson?: Record<string, unknown>;
    errorCode?: string;
    /** The stage the run had reached when the pause cut it (production: `settled`, or `dispatching`). */
    stage?: string;
    /** The process group is recorded too, as for a run over ssh. */
    group?: boolean;
    /** No process was ever recorded on the run. */
    noProcess?: boolean;
    /** The environment of the cut run is not released yet: the resume follows the pause closely. */
    leaseNotReleased?: boolean;
    /** STUDIO-0130: with `neverStarted`, a hold holds the task all the same (production, 2 Dec 2026). */
    held?: boolean;
    /** With `neverStarted`: an execution-start event recorded on the run all the same (it launched, no identity written). */
    launchEvent?: string;
  };
  const pauseStop = (at: Date, holds: string[] = ["manual"]) => ({
    cancellation: { reason: "Cancelled due to agent pause", source: "control_plane", expected: true,
      initiator: { type: "system" }, recordedAt: at.toISOString() },
    pauseStop: { holds, companyPauseReason: null }, stopReason: "paused",
    effectiveTimeoutSec: 0, timeoutConfigured: false, timeoutFired: false, timeoutSource: null });
  const state = async (agentId: string) => (await db.select().from(agents).where(eq(agents.id, agentId)))[0]!;
  /** The agent is busy elsewhere: an admitted run stays queued instead of launching a provider. */
  const busy = (f: { companyId: string; agentId: string }) => db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, status: "running" });
  const idle = (f: { agentId: string }) => db.delete(heartbeatRuns).where(and(eq(heartbeatRuns.agentId, f.agentId), eq(heartbeatRuns.status, "running")));

  /** One task of the role, with the run the pause cut on it and what that run left behind. */
  async function cutTask(f: { companyId: string; agentId: string }, options: CutOptions & { taskStatus?: string } = {}) {
    const issueId = randomUUID(), cutRunId = randomUUID();
    const finishedAt = new Date(Date.now() - (options.finishedMinutesAgo ?? 13 * 60) * 60_000);
    await db.insert(issues).values({ id: issueId, companyId: f.companyId, title: "Cut by a pause", status: options.taskStatus ?? "todo",
      assigneeAgentId: f.agentId });
    const [cut] = await db.insert(heartbeatRuns).values({ id: cutRunId, companyId: f.companyId, agentId: f.agentId,
      invocationSource: "automation", triggerDetail: "system",
      status: "cancelled", runtimeMode: "legacy", executionStage: options.stage ?? "settled", errorCode: options.errorCode ?? "agent_paused",
      error: "Cancelled due to agent pause", contextSnapshot: { issueId }, finishedAt,
      ...(options.neverStarted ? {} : { startedAt: new Date(finishedAt.getTime() - 356_000),
        ...(options.noProcess ? {} : { processPid: GONE_PID, ...(options.group ? { processGroupId: GONE_PID } : {}) }) }),
      resultJson: options.resultJson ?? pauseStop(finishedAt, options.holds) }).returning();
    if (options.neverStarted && !options.held) return { issueId, cut: cut!, hold: null };
    const [hold] = await db.insert(issueRecoveryActions).values({ companyId: f.companyId, sourceIssueId: issueId,
      kind: "active_run_watchdog", cause: "legacy_execution_requires_reconciliation", fingerprint: `legacy-execution:${cutRunId}`,
      status: "resolved", outcome: "blocked", ownerType: "board", nextAction: "Automatic recovery stopped.",
      evidence: { runId: cutRunId, automaticRecovery: { policy: "preserve_without_replay_v1", runId: cutRunId, replay: "blocked", actionOutcome: "unknown" } } }).returning();
    if (options.neverStarted) {
      // As production recorded it: a few lifecycle events, no lease, no process; a launch event only when asked.
      for (const [seq, message] of [[1, "run queued"], [2, "run cancelled"]] as const)
        await db.insert(heartbeatRunEvents).values({ companyId: f.companyId, agentId: f.agentId, runId: cutRunId, seq,
          eventType: "lifecycle", stream: "system", level: "info", message });
      if (options.launchEvent) await db.insert(heartbeatRunEvents).values({ companyId: f.companyId, agentId: f.agentId,
        runId: cutRunId, seq: 3, eventType: options.launchEvent, stream: "system", level: "info", message: "launch" });
      return { issueId, cut: cut!, hold: hold! };
    }
    const environment = await environmentService(db).ensureLocalEnvironment(f.companyId);
    const provider = options.lease ?? "local";
    await db.insert(environmentLeases).values({ companyId: f.companyId, environmentId: environment.id, heartbeatRunId: cutRunId, issueId,
      provider, ...(provider === "local" ? {} : { providerLeaseId: `${provider}://worker@mac-worker:22/w/${cutRunId}`, cleanupStatus: "success" }),
      status: options.leaseNotReleased ? "active" : "expired", leasePolicy: "ephemeral",
      releasedAt: options.leaseNotReleased ? null : new Date(finishedAt.getTime() + 70_000),
      metadata: { agentId: f.agentId, driver: provider } });
    await db.insert(heartbeatRunEvents).values({ companyId: f.companyId, agentId: f.agentId, runId: cutRunId, seq: 1,
      eventType: "native.process_identity_recorded", stream: "system", level: "info", message: "identity" });
    return { issueId, cut: cut!, hold: hold! };
  }
  /** A role, paused through the lifecycle fourteen hours ago, and the run that pause cut on its task. */
  async function fixture(options: CutOptions & { taskStatus?: string } = {}) {
    const companyId = randomUUID(), agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Pause resume", issuePrefix: `R${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Dev", role: "engineer",
      adapterType: "claude_local", status: "idle", runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } } });
    await createAgentLifecycle(db).pauseAgent(agentId);
    await work.process(agentId);
    expect(await state(agentId)).toMatchObject({ lifecycleState: "paused", lifecycleHolds: ["manual"] });
    await db.update(agents).set({ pausedAt: new Date(Date.now() - 14 * HOUR) }).where(eq(agents.id, agentId));
    const task = await cutTask({ companyId, agentId }, options);
    await busy({ companyId, agentId });
    return { companyId, agentId, ...task };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  /** The resume route's command, then the lifecycle worker: the role becomes ready and the ready hook runs. */
  async function roleResumes(f: { agentId: string }, by: { userId: string; source: string } | null = PERSON) {
    await createAgentLifecycle(db).resumeAgent(f.agentId, "user", by ?? undefined);
    await work.process(f.agentId);
    expect((await state(f.agentId)).lifecycleState).toBe("ready");
  }
  /** The delay of the pause's proof has passed for the cut run. */
  async function proofArrives(f: { cut: { id: string } }) {
    const proven = new Date(Date.now() - 13 * HOUR);
    await db.update(heartbeatRuns).set({ finishedAt: proven }).where(eq(heartbeatRuns.id, f.cut.id));
    await db.update(environmentLeases).set({ releasedAt: proven }).where(eq(environmentLeases.heartbeatRunId, f.cut.id));
  }
  /** A question card on the task that only a person may answer. */
  const decisionPending = (f: { companyId: string; issueId: string }) => db.insert(issueThreadInteractions).values({
    companyId: f.companyId, issueId: f.issueId, kind: "request_confirmation", continuationPolicy: "none", payload: {},
    effectiveResolverPolicy: "human_only" } as never);
  /** The role is paused again, through the lifecycle. */
  async function pausedAgain(f: { companyId: string; agentId: string }) {
    await idle(f);
    await createAgentLifecycle(db).pauseAgent(f.agentId);
    await work.process(f.agentId);
    expect((await state(f.agentId)).lifecycleState).toBe("paused");
    await busy(f);
  }
  /**
   * The company's status changes and its policy is projected on the role. A company pause or archive restarts the
   * role's pause, which sets its start to now: the cases keep the start fourteen hours ago, before the cut run.
   */
  async function companyIs(f: { companyId: string; agentId: string }, status: "paused" | "active" | "archived") {
    await db.update(companies).set({ status }).where(eq(companies.id, f.companyId));
    await projectCompanyHolds(db, createAgentLifecycleEffects(), f.companyId);
    await work.process(f.agentId);
    if (status !== "active") await db.update(agents).set({ pausedAt: new Date(Date.now() - 14 * HOUR) }).where(eq(agents.id, f.agentId));
  }
  type Task = { companyId: string; agentId: string; issueId: string; cut: { id: string } };
  const traces = (f: Task) => db.select().from(activityLog).where(and(eq(activityLog.companyId, f.companyId),
    eq(activityLog.entityType, "issue"), eq(activityLog.entityId, f.issueId), inArray(activityLog.action, TRACES)))
    .orderBy(asc(activityLog.createdAt));
  const traceList = async (f: Task) => (await traces(f)).map(entry => entry.details?.reason ? `${entry.action}:${entry.details.reason}` : entry.action);
  const wakes = (f: Task) => db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.companyId));
  /** The requests this resume filed for the task (not the wake their dispatch writes). */
  const retries = async (f: Task) => (await wakes(f)).filter(wake => wake.payload?.issueId === f.issueId
    && wake.idempotencyKey?.startsWith("task-retry:pause-resume:"));
  const continuations = async (f: Task) => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.companyId)))
    .filter(run => run.contextSnapshot?.previousRunId === f.cut.id);
  async function expectContinued(f: Task, person = PERSON) {
    const started = await continuations(f);
    expect(started, JSON.stringify((await wakes(f)).map(wake => ({ status: wake.status, wait: wake.payload?.executionWait })))).toHaveLength(1);
    expect(started[0]).toMatchObject({ agentId: f.agentId, status: "queued",
      contextSnapshot: { previousRunId: f.cut.id, explicitUserContinuation: { previousRunId: f.cut.id } } });
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
    const recorded = await traces(f);
    expect(recorded.map(entry => entry.action)).toEqual([PAUSE_CUT_WORK_REQUEST_FILED, PAUSE_CUT_WORK_CONTINUED]);
    // Every entry names the system as its author, and in its details who asked and how that person was signed in.
    for (const entry of recorded) expect(entry).toMatchObject({ actorType: "system", actorId: "pause-resume",
      details: { interruptedRunId: f.cut.id, resumedByUserId: person.userId, actorSource: person.source } });
    expect(recorded[1]!.details).toMatchObject({ continuationRunId: started[0]!.id });
    // The request is the Retry of the person who asked to resume.
    expect(await retries(f)).toMatchObject([{ requestedByActorType: "user", requestedByActorId: person.userId,
      payload: { taskRetry: { actorId: person.userId, actorSource: person.source } } }]);
  }
  /** Nothing started and nothing was filed: one entry on the task says why. */
  async function expectRefused(f: Task, reason: string, details: Record<string, unknown> = {}) {
    expect(await continuations(f)).toHaveLength(0);
    expect(await traceList(f)).toEqual([`${PAUSE_CUT_WORK_NOT_CONTINUED}:${reason}`]);
    expect((await traces(f))[0]!.details).toMatchObject({ interruptedRunId: f.cut.id, ...details });
    expect(await retries(f)).toHaveLength(0);
  }
  /** The request is filed and waits: nothing started, the hold still holds the task. */
  async function expectKept(f: Task & { hold: { id: string } | null }, reason: string, wait: string) {
    expect(await continuations(f)).toHaveLength(0);
    expect(await traceList(f)).toEqual([PAUSE_CUT_WORK_REQUEST_FILED, `${PAUSE_CUT_WORK_KEPT}:${reason}`]);
    expect((await traces(f))[1]!.details).toMatchObject({ interruptedRunId: f.cut.id, wait, actorSource: PERSON.source });
    expect(await retries(f)).toMatchObject([{ status: "deferred_issue_execution" }]);
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toMatchObject({ recoveryActionId: f.hold!.id });
  }
  /** Not a run this resume has to look at: no entry, no request, nothing started. */
  async function expectNotLookedAt(f: Task) {
    expect(await continuations(f)).toHaveLength(0);
    expect(await traces(f)).toHaveLength(0);
    expect(await retries(f)).toHaveLength(0);
  }

  describe("continues by itself", () => {
    it("the run of production: a local lease, a recorded process that is gone", async () => {
      const f = await fixture();
      await roleResumes(f);
      await expectContinued(f);
      // The person comes from the resume command, saved with it: no later write is read, so nothing can race.
      expect(pauseLiftedOf((await state(f.agentId)).lifecycleOperation)).toMatchObject({ requestedBy: PERSON });
      expect(await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.companyId), eq(activityLog.action, "agent.resumed")))).toHaveLength(0);
    });

    it("the same run over an ssh lease, on the stop proof the pause itself accepted", async () => {
      const f = await fixture({ lease: "ssh" });
      await roleResumes(f);
      await expectContinued(f);
    });

    // The eight runs a pause cut in production from 17 to 20 Nov 2026, as read in the database: all legacy, cancelled
    // `agent_paused`, their lease expired and released. Seven ran for routed roles under a local lease: a process
    // recorded, no process group, no acknowledged cancellation, the pause marker on four of them only, two cut while
    // `dispatching`. One ran over ssh: process and group recorded, the cancellation acknowledged, no pause marker.
    const withoutMarker = (extra: Record<string, unknown> = {}) => {
      const { pauseStop: _marker, ...cancelled } = pauseStop(new Date());
      return { ...cancelled, ...extra };
    };
    it.each<[string, CutOptions]>([
      ["a routed role under a local lease, settled, without the pause marker", { resultJson: withoutMarker() }],
      ["a routed role under a local lease, cut while dispatching, with the pause marker", { stage: "dispatching" }],
      ["a routed role under a local lease, cut while dispatching, without the pause marker", { stage: "dispatching", resultJson: withoutMarker() }],
      ["a role over ssh, process and group recorded, the cancellation acknowledged, without the pause marker",
        { lease: "ssh", group: true, resultJson: withoutMarker({ executionCancellation: { state: "acknowledged" } }) }],
    ])("a form production recorded: %s", async (_form, options) => {
      const f = await fixture(options);
      await roleResumes(f);
      await expectContinued(f);
    });

    // A fresh attempt asks for more than a process that is gone: the stop recorded for the identity the spawn wrote
    // (explicit-native-continuation.ts, `freshIntent`). On the form of production that record holds: the identity is
    // written with the process, and a missing process group matches a missing one.
    it("the recorded stop a fresh attempt asks for holds on the form of production", async () => {
      const f = await fixture();
      const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
      const pid = child.pid!;
      await once(child, "exit");
      await db.delete(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, f.cut.id));
      // The spawn's own writer: the process, no group, and the identity event, in one write.
      await persistHeartbeatRunProcessMetadata(db, f.cut.id, { pid, processGroupId: null,
        startedAt: new Date(Date.now() - 13 * HOUR).toISOString(), targetKind: "local" });
      const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.cut.id));
      expect(run).toMatchObject({ processPid: pid, processGroupId: null });
      expect(await recordedLocalExecutionStopped(db, run!)).toBe(true);
      // And the resume continues that run all the same.
      await roleResumes(f);
      await expectContinued(f);
    });

    it("a resume made with a person's board key, recorded as such", async () => {
      const f = await fixture();
      const key = { userId: `operator-${randomUUID()}`, source: "board_key" };
      await db.insert(instanceUserRoles).values({ userId: key.userId, role: "instance_admin" });
      await roleResumes(f, key);
      await expectContinued(f, key);
    });

    it("a person who resumes again while the role is already resuming is still the one who asked", async () => {
      const f = await fixture();
      const store = createLifecycleStore(db, createAgentLifecycleEffects());
      // The first resume is committed; the role is resuming. The same person clicks again before it is ready.
      await store.change(f.agentId, "resume", { reason: "user", requestedBy: PERSON });
      expect(await state(f.agentId)).toMatchObject({ lifecycleState: "resuming", lifecycleOperation: { resumeRequestedBy: PERSON } });
      await store.change(f.agentId, "resume", { reason: "user", requestedBy: PERSON });
      expect(await state(f.agentId)).toMatchObject({ lifecycleState: "resuming", lifecycleOperation: { resumeRequestedBy: PERSON } });
      await work.process(f.agentId);
      expect((await state(f.agentId)).lifecycleState).toBe("ready");
      await expectContinued(f);
    });

    // STUDIO-0130: production, 2 Dec 2026. A pause of all roles cut five queued runs of the Game Integrator that had
    // never launched (legacy, cancelled `agent_paused`, stopReason `paused`, no start, no process, no lease, only
    // lifecycle events), yet held: the resume's Retry waited for ever on `process_identity_missing`. Nothing ran, so
    // there is nothing to prove: the work starts at the resume. The lifecycle's own stop record is read the same way.
    it.each<[string, CutOptions]>([
      ["the pause route's cancellation (agent_paused)", {}],
      ["the lifecycle's stop of a pause", { errorCode: "cancelled", resultJson: { ...pauseStop(new Date()),
        cancellation: { reason: "Agent lifecycle stop requested", source: "control_plane", expected: true, initiator: { type: "system" } } } }],
    ])("a queued run the pause cut before it ever launched, held all the same: the work starts at the resume (%s)", async (_form, options) => {
      const f = await fixture({ neverStarted: true, held: true, ...options });
      expect(f.hold).not.toBeNull();
      expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toMatchObject({ recoveryActionId: f.hold!.id });
      await roleResumes(f);
      await expectContinued(f);
    });

    // STUDIO-0141: production, 3 Dec 2026 (TR-3402). Run dcffb5c6 worked and the pause cut it; run 2193d8b2, created
    // two seconds after it, was cancelled `issue_disposition_repair_superseded` a minute later, never started. The
    // resume took 2193d8b2 for the agent's latest run on the task, wrote nothing, and the hold blocked the task.
    it("a run created just after the cut run and retired before it started does not hide it", async () => {
      const f = await fixture();
      const cutEnded = (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.cut.id)))[0]!;
      const retiredAt = new Date(cutEnded.finishedAt!.getTime() - 20 * 60_000);
      await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, invocationSource: "automation",
        triggerDetail: "system", status: "cancelled", runtimeMode: "legacy", errorCode: "issue_disposition_repair_superseded",
        contextSnapshot: { issueId: f.issueId }, createdAt: new Date(cutEnded.createdAt.getTime() + 2000),
        finishedAt: retiredAt, updatedAt: retiredAt });
      await roleResumes(f);
      await expectContinued(f);
    });

    // The official attempt reading (taskAttemptCondition) passes over four codes; any other code retired before it
    // started, and ended before the cut run did, does not hide the cut run either.
    it("a run retired before it started with another code, before the cut run ended, does not hide it", async () => {
      const f = await fixture();
      const cutEnded = (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.cut.id)))[0]!;
      const retiredAt = new Date(cutEnded.finishedAt!.getTime() - 20 * 60_000);
      await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, invocationSource: "automation",
        triggerDetail: "system", status: "cancelled", runtimeMode: "legacy", errorCode: "cancelled",
        contextSnapshot: { issueId: f.issueId }, createdAt: new Date(cutEnded.createdAt.getTime() + 2000),
        finishedAt: retiredAt, updatedAt: retiredAt });
      await roleResumes(f);
      await expectContinued(f);
    });

    it("more suppressed repairs than one read takes, all newer than the cut run, do not hide it", async () => {
      // A long pause: the stranded-work repair of the held task is suppressed again and again before any dispatch.
      const f = await fixture();
      await db.insert(heartbeatRuns).values(Array.from({ length: 25 }, (_, index) => ({ companyId: f.companyId, agentId: f.agentId,
        issueId: f.issueId, scopeKind: "issue" as const, invocationSource: "automation", triggerDetail: "system", status: "cancelled",
        runtimeMode: "legacy" as const, errorCode: "legacy_disposition_repair_suppressed", contextSnapshot: { issueId: f.issueId },
        createdAt: new Date(f.cut.createdAt.getTime() + (index + 1) * 1_000),
        finishedAt: new Date(f.cut.createdAt.getTime() + (index + 1) * 1_000) })));
      await roleResumes(f);
      await expectContinued(f);
    });

    it("a run retired before it started, after the cut run ended, stays the latest: nothing is continued", async () => {
      const f = await fixture();
      const cutEnded = (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.cut.id)))[0]!;
      await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, invocationSource: "automation",
        triggerDetail: "system", status: "cancelled", runtimeMode: "legacy", errorCode: "cancelled",
        contextSnapshot: { issueId: f.issueId }, createdAt: new Date(cutEnded.createdAt.getTime() + 2000),
        finishedAt: new Date(), updatedAt: new Date() });
      await roleResumes(f);
      await expectNotLookedAt(f);
    });

    // STUDIO-0141 (b): production, 4 Dec 2026, 06:31:16 (TR-5278). The replay of the wakes lost to the pause woke the
    // role on a task held by its cut run; the wake was only recorded as skipped behind the hold, and the resume filed
    // the Retry a minute later. The replay leaves such a task to the resume.
    const lostWake = (f: Task, minutesAgo: number) => db.insert(agentWakeupRequests).values({ companyId: f.companyId,
      agentId: f.agentId, source: "automation", triggerDetail: "system", reason: "agent.not_invokable", status: "skipped", payload: { issueId: f.issueId }, finishedAt: new Date(Date.now() - minutesAgo * 60_000) } as never);
    const replayed = async (f: Task) => (await wakes(f)).filter(wake => wake.requestedByActorId === "pause-missed-wakes");
    it("a wake lost during the pause on a task its cut run holds is left to the resume: no skipped wake, one Retry", async () => {
      const f = await fixture();
      await db.update(heartbeatRuns).set({ createdAt: new Date(Date.now() - 13.5 * HOUR) }).where(eq(heartbeatRuns.id, f.cut.id));
      await lostWake(f, 1);
      await roleResumes(f);
      await expectContinued(f);
      expect(await replayed(f)).toHaveLength(0);
    });

    it("a wake lost during the pause on a task nothing holds is still replayed", async () => {
      const f = await fixture({ neverStarted: true });
      await db.update(heartbeatRuns).set({ createdAt: new Date(Date.now() - 13.5 * HOUR) }).where(eq(heartbeatRuns.id, f.cut.id));
      await lostWake(f, 1);
      const calls: Array<Record<string, unknown>> = [];
      const { replayWakesMissedDuringPause } = await import("./pause-missed-wakes.js");
      const out = await replayWakesMissedDuringPause(db, { companyId: f.companyId, agentId: f.agentId,
        wakeup: async (_agentId, opts) => { calls.push(opts.payload); } });
      expect(out.woken).toBe(1);
      expect(calls).toMatchObject([{ issueId: f.issueId, mutation: "pause_lifted" }]);
    });

    it("every task the pause cut, in one resume", async () => {
      const f = await fixture();
      const second = { ...f, ...await cutTask(f) }, third = { ...f, ...await cutTask(f, { lease: "ssh" }) };
      await roleResumes(f);
      for (const task of [f, second, third]) await expectContinued(task);
    });

    it("once: the ready hook called again, then a whole new pause and resume, start nothing more", async () => {
      const f = await fixture();
      await roleResumes(f);
      await createLifecycleDriver(db, {} as never).onReady!(await state(f.agentId) as never);
      // The role then ran the continuation to its end.
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(and(eq(heartbeatRuns.agentId, f.agentId), eq(heartbeatRuns.status, "queued")));
      await idle(f);
      await createAgentLifecycle(db).pauseAgent(f.agentId);
      await work.process(f.agentId);
      expect((await state(f.agentId)).lifecycleState).toBe("paused");
      await busy(f);
      await roleResumes(f);
      expect(await continuations(f)).toHaveLength(1);
      expect(await traceList(f)).toEqual([PAUSE_CUT_WORK_REQUEST_FILED, PAUSE_CUT_WORK_CONTINUED]);
    });

    // The Retry reads the agent's latest attempt on the task (task-retry.ts, taskAttemptCondition): a run retired
    // before it started is not an attempt. The resume reads the task the same way, so such a run, created after the
    // cut run, does not make it pass the task over.
    it("a run created after the cut and retired before it started does not hide the run the pause cut", async () => {
      const f = await fixture();
      await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, invocationSource: "automation",
        triggerDetail: "system", status: "cancelled", errorCode: "issue_disposition_repair_superseded",
        error: "Superseded before it started", contextSnapshot: { issueId: f.issueId },
        createdAt: new Date(f.cut.createdAt.getTime() + 1_000), finishedAt: new Date(f.cut.finishedAt!.getTime() + 60_000) });
      await roleResumes(f);
      await expectContinued(f);
    });
  });

  describe("files the request and keeps it, and says when it starts", () => {
    /** A program that is not the cut run's engine and keeps running until it is told to stop. */
    function otherProgram(leadsItsGroup = false) {
      const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore", detached: leadsItsGroup });
      let exited = false;
      const gone = once(child, "exit").then(() => { exited = true; });
      // May be asked twice: the second time the program is already gone.
      return { pid: child.pid!, stop: async () => { if (!exited) child.kill("SIGKILL"); await gone; } };
    }
    /** The deferred-receipt work looks at every kept request again (heartbeat/deferred-receipt-work.ts, about every 30 s). */
    const keptRequestsAreLookedAtAgain = (f: { companyId: string }) => heartbeatService(db).resumeExecutionWaitComments({ companyId: f.companyId });
    const systemNotes = async (f: { issueId: string }) => (await db.select().from(issueComments).where(eq(issueComments.issueId, f.issueId)))
      .filter(comment => comment.authorType === "system" && comment.body.includes("has not started again yet"));
    /**
     * What the spawn of the cut run recorded (run-lifecycle.ts, persistHeartbeatRunProcessMetadata): the number, the
     * group, and the birth time of the engine, on the run and in its identity event, in this process space.
     */
    async function spawnRecorded(f: { companyId: string; agentId: string; cut: { id: string } }, recorded: { pid: number; group: number | null; bornAt: Date }) {
      await db.update(heartbeatRuns).set({ processPid: recorded.pid, processGroupId: recorded.group, processStartedAt: recorded.bornAt,
        processHostHash: currentProcessSpaceHash() }).where(eq(heartbeatRuns.id, f.cut.id));
      await db.insert(heartbeatRunEvents).values({ companyId: f.companyId, agentId: f.agentId, runId: f.cut.id, seq: 2,
        eventType: "native.process_identity_recorded", stream: "system", level: "info", message: "identity",
        payload: { targetKind: "local", hostname: os.hostname(), processPid: recorded.pid, processGroupId: recorded.group,
          processStartedAt: recorded.bornAt.toISOString() } });
    }

    // The number a cut run recorded can be given to another program later (the numbers wrapped). The spawn recorded
    // the engine's birth time with its number: a program alive under that number and born later is not that engine.
    it.each([["the process", false], ["the process and its group", true]] as const)(
      "the recorded number now belongs to another program, born later than the recorded engine (%s): the work starts", async (_what, group) => {
        const f = await fixture();
        const other = otherProgram(group);
        try {
          await spawnRecorded(f, { pid: other.pid, group: group ? other.pid : null, bornAt: new Date(Date.now() - 14 * HOUR) });
          await roleResumes(f);
          await expectContinued(f);
        } finally { await other.stop(); }
      });

    it("the recorded number belongs to the recorded engine, still alive: the request is kept, and starts once it is gone", async () => {
      const other = otherProgram();
      try {
        const f = await fixture();
        // The product's own writer, on a live program: it reads that program's birth time and records it.
        await db.delete(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, f.cut.id));
        await persistHeartbeatRunProcessMetadata(db, f.cut.id, { pid: other.pid, processGroupId: null,
          startedAt: new Date().toISOString(), targetKind: "local" });
        await roleResumes(f);
        await expectKept(f, "stop_not_proven", "process_running");
        await keptRequestsAreLookedAtAgain(f);
        expect(await continuations(f)).toHaveLength(0);
        await other.stop();
        await keptRequestsAreLookedAtAgain(f);
        expect(await continuations(f)).toHaveLength(1);
        expect(await traceList(f)).toEqual([PAUSE_CUT_WORK_REQUEST_FILED, `${PAUSE_CUT_WORK_KEPT}:stop_not_proven`, PAUSE_CUT_WORK_CONTINUED]);
      } finally { await other.stop().catch(() => undefined); }
    });

    // The pause cuts a run while its adapter is starting the engine: the engine is born just after the run's end
    // and is recorded then. It is the run's engine all the same, and it is alive: nothing may start beside it.
    it("an engine started just after its run was cut is alive and recorded: the request is kept", async () => {
      const f = await fixture();
      const engine = otherProgram();
      try {
        await db.delete(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, f.cut.id));
        await persistHeartbeatRunProcessMetadata(db, f.cut.id, { pid: engine.pid, processGroupId: null,
          startedAt: new Date().toISOString(), targetKind: "local" });
        const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.cut.id));
        expect(run!.processStartedAt!.getTime()).toBeGreaterThan(run!.finishedAt!.getTime());
        await roleResumes(f);
        await expectKept(f, "stop_not_proven", "process_running");
      } finally { await engine.stop(); }
    });

    // A number in use with nothing recorded about the engine that had it (an older row): nothing proves it changed hands.
    it("a number in use and no recorded identity for it: the request is kept", async () => {
      const f = await fixture();
      const other = otherProgram();
      try {
        await db.update(heartbeatRuns).set({ processPid: other.pid }).where(eq(heartbeatRuns.id, f.cut.id));
        await roleResumes(f);
        await expectKept(f, "stop_not_proven", "process_running");
      } finally { await other.stop(); }
    });

    // The leader of the recorded group is gone and a program it started still runs under the group's number. The
    // birth time of the leader cannot be read, so nothing says the number changed hands: the stop is not proven.
    it("the leader of the recorded group is gone but one of its programs still runs: the request is kept, and starts once the group is empty", async () => {
      const leader = spawn("sh", ["-c", "sleep 120 & exit 0"], { stdio: "ignore", detached: true });
      const group = leader.pid!;
      await once(leader, "exit");
      const groupRuns = () => { try { process.kill(-group, 0); return true; } catch { return false; } };
      try {
        expect(groupRuns()).toBe(true);
        const f = await fixture();
        // The engine led its group and is gone; its number and its birth time are on record.
        await spawnRecorded(f, { pid: group, group, bornAt: new Date(Date.now() - 14 * HOUR) });
        await roleResumes(f);
        await expectKept(f, "stop_not_proven", "process_running");
        process.kill(-group, "SIGKILL");
        await vi.waitFor(() => expect(groupRuns()).toBe(false), { timeout: 10_000, interval: 50 });
        await keptRequestsAreLookedAtAgain(f);
        expect(await continuations(f)).toHaveLength(1);
      } finally { try { process.kill(-group, "SIGKILL"); } catch { /* the group is already empty */ } }
    });

    // The resume follows the pause closely: the environment of the cut run is not released yet.
    it("the local environment of the cut run is not released yet: the request is kept, and starts once it is", async () => {
      const f = await fixture({ leaseNotReleased: true });
      await roleResumes(f);
      await expectKept(f, "stop_not_proven", "local_cleanup");
      await db.update(environmentLeases).set({ status: "expired", releasedAt: new Date() }).where(eq(environmentLeases.heartbeatRunId, f.cut.id));
      await keptRequestsAreLookedAtAgain(f);
      const started = await continuations(f);
      expect(started).toHaveLength(1);
      expect(await traceList(f)).toEqual([PAUSE_CUT_WORK_REQUEST_FILED, `${PAUSE_CUT_WORK_KEPT}:stop_not_proven`, PAUSE_CUT_WORK_CONTINUED]);
    });

    it("a request kept for more than thirty minutes writes one note on the task, which says what it waits for", async () => {
      const f = await fixture({ leaseNotReleased: true });
      await roleResumes(f);
      await expectKept(f, "stop_not_proven", "local_cleanup");
      // Before thirty minutes: nothing is said.
      await keptRequestsAreLookedAtAgain(f);
      expect(await systemNotes(f)).toHaveLength(0);
      await db.update(agentWakeupRequests).set({ createdAt: new Date(Date.now() - 31 * 60_000) })
        .where(and(eq(agentWakeupRequests.companyId, f.companyId), eq(agentWakeupRequests.status, "deferred_issue_execution")));
      for (let look = 0; look < 3; look += 1) await keptRequestsAreLookedAtAgain(f);
      const notes = await systemNotes(f);
      expect(notes).toHaveLength(1);
      expect(notes[0]!.body).toContain(f.cut.id);
      expect(notes[0]!.body).toContain("local_cleanup");
      expect((await traceList(f)).filter(entry => entry === `${PAUSE_CUT_WORK_KEPT}:still_waiting_for_stop_proof`)).toHaveLength(1);
      // It is still kept, and starts once the environment is released.
      await db.update(environmentLeases).set({ status: "expired", releasedAt: new Date() }).where(eq(environmentLeases.heartbeatRunId, f.cut.id));
      await keptRequestsAreLookedAtAgain(f);
      expect(await continuations(f)).toHaveLength(1);
    });

    // Not a form of production: a started run on which no process was ever recorded (a test bench whose engine never
    // reported its process). Nothing proves its stop, so nothing starts; the request is kept and the task says why.
    it("a started run with no recorded process: the request is kept, the wait names the missing proof", async () => {
      const f = await fixture({ noProcess: true });
      await roleResumes(f);
      await expectKept(f, "stop_not_proven", "process_identity_missing");
    });

    // The gate cannot confirm that the previous attempt stopped before it started work: here a legacy run whose
    // recorded adapter is not a conversation adapter (explicit-native-continuation.ts, `previous_execution_unverified`).
    // The request is kept as for any stop not proven, and after thirty minutes the task says what it waits for.
    it("a legacy cut run whose recorded adapter is not a conversation adapter: the request is kept, and the task says so after thirty minutes", async () => {
      const f = await fixture();
      await db.insert(heartbeatRunEvents).values({ companyId: f.companyId, agentId: f.agentId, runId: f.cut.id, seq: 2,
        eventType: "adapter.invoke", stream: "system", level: "info", message: "invoke", payload: { adapterType: "process" } });
      await roleResumes(f);
      await expectKept(f, "stop_not_proven", "previous_execution_unverified");
      await db.update(agentWakeupRequests).set({ createdAt: new Date(Date.now() - 31 * 60_000) })
        .where(and(eq(agentWakeupRequests.companyId, f.companyId), eq(agentWakeupRequests.status, "deferred_issue_execution")));
      for (let look = 0; look < 2; look += 1) await keptRequestsAreLookedAtAgain(f);
      const notes = await systemNotes(f);
      expect(notes).toHaveLength(1);
      expect(notes[0]!.body).toContain(f.cut.id);
      expect(notes[0]!.body).toContain("previous_execution_unverified");
      expect(await continuations(f)).toHaveLength(0);
    });

    // STUDIO-0130: a run that did launch keeps the proof it needs, even when no start and no identity were written on it.
    it.each([["a process start", "native.process_start_requested"], ["an adapter invocation", "adapter.invoke"]])(
      "a run the pause cut without a recorded start but with %s recorded: the request is kept, the wait names the missing proof", async (_what, launchEvent) => {
        const f = await fixture({ neverStarted: true, held: true, launchEvent });
        await roleResumes(f);
        await expectKept(f, "stop_not_proven", "process_identity_missing");
      });

    // STUDIO-0130: the requests production already keeps for such runs settle by themselves at the first look after
    // the fix, without any gesture. The request is kept here by the gate itself, on a launch event; once that event is
    // gone the run is exactly the production row (never launched), and the kept request is in production's state:
    // filed, kept, its wait `process_identity_missing`.
    it("a request already kept on process_identity_missing for a run the pause cut before any launch starts at its next look", async () => {
      const f = await fixture({ neverStarted: true, held: true, launchEvent: "native.process_start_requested" });
      await roleResumes(f);
      await expectKept(f, "stop_not_proven", "process_identity_missing");
      expect((await retries(f))[0]!.payload?.executionWait).toMatchObject({ reason: "process_identity_missing" });
      await db.delete(heartbeatRunEvents).where(and(eq(heartbeatRunEvents.runId, f.cut.id), eq(heartbeatRunEvents.seq, 3)));
      await keptRequestsAreLookedAtAgain(f);
      const started = await continuations(f);
      expect(started).toHaveLength(1);
      expect(started[0]).toMatchObject({ status: "queued", contextSnapshot: { previousRunId: f.cut.id } });
      expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
      expect(await traceList(f)).toEqual([PAUSE_CUT_WORK_REQUEST_FILED, `${PAUSE_CUT_WORK_KEPT}:stop_not_proven`, PAUSE_CUT_WORK_CONTINUED]);
      // Looked at again: one run continues the cut run, not two.
      await keptRequestsAreLookedAtAgain(f);
      expect(await continuations(f)).toHaveLength(1);
    });

    it("a run whose stop is not proven: nothing starts until the proof comes", async () => {
      const f = await fixture({ lease: "ssh", finishedMinutesAgo: 5 });
      await roleResumes(f);
      await expectKept(f, "stop_not_proven", "remote_cleanup");
      // The delay of the pause's proof passes; the deferred-receipt pass dispatches the kept request.
      const proven = new Date(Date.now() - 13 * HOUR);
      await db.update(heartbeatRuns).set({ finishedAt: proven }).where(eq(heartbeatRuns.id, f.cut.id));
      await db.update(environmentLeases).set({ releasedAt: proven }).where(eq(environmentLeases.heartbeatRunId, f.cut.id));
      await heartbeatService(db).resumeExecutionWaitComments({ companyId: f.companyId });
      const started = await continuations(f);
      expect(started).toHaveLength(1);
      expect(await traceList(f)).toEqual([PAUSE_CUT_WORK_REQUEST_FILED, `${PAUSE_CUT_WORK_KEPT}:stop_not_proven`, PAUSE_CUT_WORK_CONTINUED]);
      expect((await traces(f))[2]!.details).toMatchObject({ continuationRunId: started[0]!.id, resumedByUserId: "board", actorSource: "local_implicit" });
    });

    it("a new pause before the proof: the pause cancels the kept request, and the next resume files it again", async () => {
      const f = await fixture({ lease: "ssh", finishedMinutesAgo: 5 });
      await roleResumes(f);
      await expectKept(f, "stop_not_proven", "remote_cleanup");
      await idle(f);
      await createAgentLifecycle(db).pauseAgent(f.agentId);
      await work.process(f.agentId);
      // STUDIO-0125: the new pause no longer waits for the proof of a run the earlier pause cut (it ended before this
      // pause began): it completes at once. The work of that run still waits for the proof before it continues (below).
      expect((await state(f.agentId)).lifecycleState).toBe("paused");
      const proven = new Date(Date.now() - 13 * HOUR);
      await db.update(heartbeatRuns).set({ finishedAt: proven }).where(eq(heartbeatRuns.id, f.cut.id));
      await db.update(environmentLeases).set({ releasedAt: proven }).where(eq(environmentLeases.heartbeatRunId, f.cut.id));
      await db.execute(sql`update agents set lifecycle_operation = lifecycle_operation - 'retryAt' where id = ${f.agentId}`);
      await work.process(f.agentId);
      expect((await state(f.agentId)).lifecycleState).toBe("paused");
      await busy(f);
      // The proof is there, but the role is paused again: nothing starts.
      await heartbeatService(db).resumeExecutionWaitComments({ companyId: f.companyId });
      expect(await continuations(f)).toHaveLength(0);
      // The new pause cancelled the kept request. The next resume files it again, and it starts.
      const [keptRequest] = await retries(f);
      expect(keptRequest).toMatchObject({ status: "cancelled" });
      await roleResumes(f);
      expect(await continuations(f), JSON.stringify((await wakes(f)).map(wake => ({ key: wake.idempotencyKey?.slice(0, 24), status: wake.status,
        error: wake.error, wait: wake.payload?.executionWait })))).toHaveLength(1);
      expect(await retries(f)).toHaveLength(2);
      expect(await traceList(f)).toEqual([PAUSE_CUT_WORK_REQUEST_FILED, `${PAUSE_CUT_WORK_KEPT}:stop_not_proven`,
        PAUSE_CUT_WORK_REQUEST_FILED, PAUSE_CUT_WORK_CONTINUED]);
      expect((await traces(f))[2]!.details).toMatchObject({ replacesRetryRequestId: keptRequest!.id });
    });

    it("a kept request overtaken by a person's message: one run continues the cut run, not two", async () => {
      const f = await fixture({ lease: "ssh", finishedMinutesAgo: 5 });
      await roleResumes(f);
      await expectKept(f, "stop_not_proven", "remote_cleanup");
      const proven = new Date(Date.now() - 13 * HOUR);
      await db.update(heartbeatRuns).set({ finishedAt: proven }).where(eq(heartbeatRuns.id, f.cut.id));
      await db.update(environmentLeases).set({ releasedAt: proven }).where(eq(environmentLeases.heartbeatRunId, f.cut.id));
      // Before any pass dispatches the kept request, a person writes on the task.
      const commentId = randomUUID();
      await db.insert(issueComments).values({ id: commentId, companyId: f.companyId, issueId: f.issueId, authorType: "user",
        authorUserId: "board", body: "Go on." });
      await heartbeatService(db).wakeup(f.agentId, { source: "automation", triggerDetail: "system", reason: "issue_commented",
        requestedByActorType: "user", requestedByActorId: "board",
        payload: { issueId: f.issueId, commentId }, contextSnapshot: { issueId: f.issueId, wakeCommentId: commentId } });
      await heartbeatService(db).resumeExecutionWaitComments({ companyId: f.companyId });
      await heartbeatService(db).resumeQueuedRuns();
      const onTask = (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.companyId)))
        .filter(run => run.contextSnapshot?.issueId === f.issueId && run.id !== f.cut.id);
      expect(onTask.map(run => run.status), JSON.stringify((await wakes(f)).map(wake => ({ reason: wake.reason, status: wake.status,
        error: wake.error, wait: wake.payload?.executionWait })))).toEqual(["queued"]);
      expect(await continuations(f)).toHaveLength(1);
    });

    it("a task where a person's decision is pending", async () => {
      const f = await fixture();
      await decisionPending(f);
      await roleResumes(f);
      await expectKept(f, "waiting_for_person", "decision_pending");
      // The ready hook called again for the same ready state does not take its own kept request for a person's.
      await createLifecycleDriver(db, {} as never).onReady!(await state(f.agentId) as never);
      await expectKept(f, "waiting_for_person", "decision_pending");
      // The note of thirty minutes is about a stop that is not proven: a request that waits for a person gets none.
      await db.update(agentWakeupRequests).set({ createdAt: new Date(Date.now() - 31 * 60_000) })
        .where(and(eq(agentWakeupRequests.companyId, f.companyId), eq(agentWakeupRequests.status, "deferred_issue_execution")));
      for (let look = 0; look < 2; look += 1) await keptRequestsAreLookedAtAgain(f);
      expect(await systemNotes(f)).toHaveLength(0);
      expect(await traceList(f)).not.toContain(`${PAUSE_CUT_WORK_KEPT}:still_waiting_for_stop_proof`);
    });

    // A person who presses Retry goes past a question the task had asked. Nobody pressed this one: the question holds it.
    it.each([
      ["a question the cut run asked", "ask_user_questions", 0],
      ["a question older than the cut run", "ask_user_questions", 20 * HOUR],
      ["a confirmation older than the cut run", "request_confirmation", 20 * HOUR],
    ] as const)("%s is pending: nothing starts before the answer, then one run goes on", async (_name, kind, age) => {
      const f = await fixture();
      await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, f.issueId));
      const [card] = await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.issueId, kind,
        continuationPolicy: "wake_assignee", createdByAgentId: f.agentId, sourceRunId: f.cut.id, createdAt: new Date(Date.now() - age),
        payload: kind === "ask_user_questions" ? { version: 1, questions: [{ id: "q1", prompt: "Which one?", selectionMode: "single",
          required: true, options: [{ id: "o1", label: "This one" }] }] } : {} } as never).returning();
      await roleResumes(f);
      await expectKept(f, "waiting_for_person", "decision_pending");
      await keptRequestsAreLookedAtAgain(f);
      expect(await continuations(f)).toHaveLength(0);
      const [task] = await db.select().from(issues).where(eq(issues.id, f.issueId));
      expect(JSON.stringify(await taskInterruptionPresentation(db, task as never))).toContain(
        kind === "ask_user_questions" ? '"userAction":"question"' : "waiting for a pending approval or question");
      // The person answers: the card's own wake, then the next look at the kept request.
      await db.update(issueThreadInteractions).set({ status: kind === "ask_user_questions" ? "answered" : "accepted",
        resolvedByUserId: "board", resolvedAt: new Date(), result: kind === "ask_user_questions"
          ? { version: 1, answers: [{ questionId: "q1", optionIds: ["o1"] }] } : { version: 1, outcome: "accepted" } } as never)
        .where(eq(issueThreadInteractions.id, card!.id));
      await heartbeatService(db).wakeup(f.agentId, { source: "automation", triggerDetail: "system", reason: "issue_commented",
        requestedByActorType: "user", requestedByActorId: "board",
        payload: { issueId: f.issueId, mutation: "interaction", interactionId: card!.id, interactionKind: kind, sourceRunId: f.cut.id },
        contextSnapshot: { issueId: f.issueId, taskId: f.issueId, wakeReason: "issue_commented", interactionId: card!.id,
          interactionKind: kind, sourceRunId: f.cut.id } });
      await keptRequestsAreLookedAtAgain(f);
      await heartbeatService(db).resumeQueuedRuns();
      const onTask = (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.companyId)))
        .filter(run => run.contextSnapshot?.issueId === f.issueId && run.id !== f.cut.id);
      expect(onTask.map(run => run.status), JSON.stringify((await wakes(f)).map(wake => ({ reason: wake.reason, status: wake.status,
        error: wake.error, wait: wake.payload?.executionWait })))).toEqual(["queued"]);
      expect(await continuations(f)).toHaveLength(1);
    });

    it("a kept request whose task its owner then blocks: nothing starts while it is blocked, and the task says so once", async () => {
      const f = await fixture({ lease: "ssh", finishedMinutesAgo: 5 });
      await roleResumes(f);
      await expectKept(f, "stop_not_proven", "remote_cleanup");
      await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, f.issueId));
      await proofArrives(f);
      await heartbeatService(db).resumeExecutionWaitComments({ companyId: f.companyId });
      await heartbeatService(db).resumeExecutionWaitComments({ companyId: f.companyId });
      expect(await continuations(f)).toHaveLength(0);
      expect(await traceList(f)).toEqual([PAUSE_CUT_WORK_REQUEST_FILED, `${PAUSE_CUT_WORK_KEPT}:stop_not_proven`, `${PAUSE_CUT_WORK_KEPT}:task_blocked`]);
      // Its owner reopens the task: the kept request starts.
      await db.update(issues).set({ status: "todo" }).where(eq(issues.id, f.issueId));
      await heartbeatService(db).resumeExecutionWaitComments({ companyId: f.companyId });
      expect(await continuations(f)).toHaveLength(1);
      expect((await traceList(f)).at(-1)).toBe(PAUSE_CUT_WORK_CONTINUED);
    });

    it("a kept request whose task then gets a blocker: nothing starts", async () => {
      const f = await fixture({ lease: "ssh", finishedMinutesAgo: 5 });
      await roleResumes(f);
      await expectKept(f, "stop_not_proven", "remote_cleanup");
      const blockerId = randomUUID();
      await db.insert(issues).values({ id: blockerId, companyId: f.companyId, title: "Blocker", status: "todo" });
      await db.insert(issueRelations).values({ companyId: f.companyId, issueId: blockerId, relatedIssueId: f.issueId, type: "blocks" });
      await proofArrives(f);
      await heartbeatService(db).resumeExecutionWaitComments({ companyId: f.companyId });
      expect(await continuations(f)).toHaveLength(0);
      expect(await traceList(f)).toEqual([PAUSE_CUT_WORK_REQUEST_FILED, `${PAUSE_CUT_WORK_KEPT}:stop_not_proven`,
        `${PAUSE_CUT_WORK_KEPT}:blocked_by_dependency`]);
    });

    it("a kept request a person cancelled: the next resume does not file it again", async () => {
      const f = await fixture();
      await decisionPending(f);
      await roleResumes(f);
      await expectKept(f, "waiting_for_person", "decision_pending");
      // A person cancels the kept request while a new pause is starting: cancelled since that pause began, but not by it.
      await pausedAgain(f);
      const [kept] = await retries(f);
      await db.update(agentWakeupRequests).set({ status: "cancelled", error: "Cancelled by the board", finishedAt: new Date() })
        .where(eq(agentWakeupRequests.id, kept!.id));
      await roleResumes(f);
      expect(await retries(f)).toHaveLength(1);
      expect(await continuations(f)).toHaveLength(0);
      expect(await traceList(f)).toEqual([PAUSE_CUT_WORK_REQUEST_FILED, `${PAUSE_CUT_WORK_KEPT}:waiting_for_person`]);
    });

    it("a request a pause cancelled is looked at by the resume of that pause only", async () => {
      const f = await fixture();
      await decisionPending(f);
      await roleResumes(f);
      await expectKept(f, "waiting_for_person", "decision_pending");
      // A new pause cancels the kept request; nobody asks for its resume.
      await pausedAgain(f);
      expect(await retries(f)).toMatchObject([{ status: "cancelled" }]);
      await roleResumes(f, null);
      const afterSecond = [PAUSE_CUT_WORK_REQUEST_FILED, `${PAUSE_CUT_WORK_KEPT}:waiting_for_person`,
        `${PAUSE_CUT_WORK_NOT_CONTINUED}:resumed_without_a_person`];
      expect(await traceList(f)).toEqual(afterSecond);
      // A third pause, resumed by a person: the request the second pause cancelled is not this pause's.
      await pausedAgain(f);
      await roleResumes(f);
      expect(await traceList(f)).toEqual(afterSecond);
      expect(await retries(f)).toHaveLength(1);
      expect(await continuations(f)).toHaveLength(0);
    });
  });

  describe("files nothing, and says why on the task", () => {
    it("a blocked task", async () => {
      const f = await fixture({ taskStatus: "blocked" });
      await roleResumes(f);
      await expectRefused(f, "task_blocked");
      // The ready hook called again for the same ready state writes no second entry.
      await createLifecycleDriver(db, {} as never).onReady!(await state(f.agentId) as never);
      await expectRefused(f, "task_blocked");
    });

    it("a task with an unresolved blocker", async () => {
      const f = await fixture();
      const blockerId = randomUUID();
      await db.insert(issues).values({ id: blockerId, companyId: f.companyId, title: "Blocker", status: "todo" });
      await db.insert(issueRelations).values({ companyId: f.companyId, issueId: blockerId, relatedIssueId: f.issueId, type: "blocks" });
      await roleResumes(f);
      await expectRefused(f, "blocked_by_dependency");
    });

    it("a task a person already asked to continue: the message kept during the pause starts it, once", async () => {
      const f = await fixture();
      const commentId = randomUUID();
      await db.insert(issueComments).values({ id: commentId, companyId: f.companyId, issueId: f.issueId, authorType: "user",
        authorUserId: "board", body: "Resume: the fleet is ready." });
      await expect(heartbeatService(db).wakeup(f.agentId, { source: "automation", triggerDetail: "system",
        reason: "issue_reopened_via_comment", requestedByActorType: "user", requestedByActorId: "board",
        payload: { issueId: f.issueId, commentId }, contextSnapshot: { issueId: f.issueId, wakeCommentId: commentId } }))
        .rejects.toThrow(/not invokable/);
      await roleResumes(f);
      expect(await traceList(f)).toEqual([`${PAUSE_CUT_WORK_NOT_CONTINUED}:already_requested_by_person`]);
      expect(await retries(f)).toHaveLength(0);
      await heartbeatService(db).resumeQueuedRuns();
      expect(await continuations(f)).toHaveLength(1);
    });

    it("a task that nothing holds: a reconciled run, and a run the pause cut before it started", async () => {
      const reconciled = await fixture();
      await db.update(issueRecoveryActions).set({ evidence: { runId: reconciled.cut.id } }).where(eq(issueRecoveryActions.id, reconciled.hold!.id));
      expect(await getExecutionBlocker(db, reconciled.companyId, reconciled.issueId)).toBeNull();
      await roleResumes(reconciled);
      await expectRefused(reconciled, "not_held");
      const queued = await fixture({ neverStarted: true });
      await roleResumes(queued);
      await expectRefused(queued, "not_held");
    });

    it("a resume no person asked for", async () => {
      const f = await fixture();
      await roleResumes(f, null);
      await expectRefused(f, "resumed_without_a_person");
      expect((await traces(f))[0]!.details).not.toHaveProperty("resumedByUserId");
    });

    it("the company's resume, even after a person resumed the role in an earlier pause", async () => {
      const f = await fixture();
      await roleResumes(f);
      await expectContinued(f);
      // The company is paused: a new pause of the role, which cuts a run on another task. Then the company resumes.
      await idle(f);
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(and(eq(heartbeatRuns.agentId, f.agentId), eq(heartbeatRuns.status, "queued")));
      await db.update(companies).set({ status: "paused" }).where(eq(companies.id, f.companyId));
      await projectCompanyHolds(db, createAgentLifecycleEffects(), f.companyId);
      await work.process(f.agentId);
      expect(await state(f.agentId)).toMatchObject({ lifecycleState: "paused", lifecycleHolds: ["company_paused"] });
      await db.update(agents).set({ pausedAt: new Date(Date.now() - 14 * HOUR) }).where(eq(agents.id, f.agentId));
      const later = { ...f, ...await cutTask(f, { holds: ["company_paused"] }) };
      await busy(f);
      await db.update(companies).set({ status: "active" }).where(eq(companies.id, f.companyId));
      await projectCompanyHolds(db, createAgentLifecycleEffects(), f.companyId);
      await work.process(f.agentId);
      expect((await state(f.agentId)).lifecycleState).toBe("ready");
      // Nobody asked for this resume: the person of the earlier pause is not reused.
      await expectRefused(later, "resumed_without_a_person");
      expect(pauseLiftedOf((await state(f.agentId)).lifecycleOperation)).toMatchObject({ requestedBy: null });
    });

    it("a company pause that lands while the role is resuming: the new pause forgets who asked before it", async () => {
      const f = await fixture();
      // The person's resume is committed, and the company is paused before the role is ready.
      await createLifecycleStore(db, createAgentLifecycleEffects()).change(f.agentId, "resume", { reason: "user", requestedBy: PERSON });
      expect(await state(f.agentId)).toMatchObject({ lifecycleState: "resuming", lifecycleOperation: { resumeRequestedBy: PERSON } });
      await idle(f);
      await db.update(companies).set({ status: "paused" }).where(eq(companies.id, f.companyId));
      await projectCompanyHolds(db, createAgentLifecycleEffects(), f.companyId);
      await work.process(f.agentId);
      expect(await state(f.agentId)).toMatchObject({ lifecycleState: "paused", lifecycleHolds: ["company_paused"] });
      await db.update(agents).set({ pausedAt: new Date(Date.now() - 14 * HOUR) }).where(eq(agents.id, f.agentId));
      await busy(f);
      await db.update(companies).set({ status: "active" }).where(eq(companies.id, f.companyId));
      await projectCompanyHolds(db, createAgentLifecycleEffects(), f.companyId);
      await work.process(f.agentId);
      expect((await state(f.agentId)).lifecycleState).toBe("ready");
      await expectRefused(f, "resumed_without_a_person");
    });

    it("a person's resume that left the role paused, then a pause on purpose: that person is not reused", async () => {
      const f = await fixture();
      // The role is held by its own pause and by the company's.
      await companyIs(f, "paused");
      expect(await state(f.agentId)).toMatchObject({ lifecycleState: "paused", lifecycleHolds: ["manual", "company_paused"] });
      // A person resumes: recorded, but the company's pause keeps the role paused.
      await createAgentLifecycle(db).resumeAgent(f.agentId, "user", PERSON);
      expect(await state(f.agentId)).toMatchObject({ lifecycleState: "paused", lifecycleHolds: ["company_paused"],
        lifecycleOperation: { resumeRequestedBy: PERSON } });
      // Someone pauses the role again on purpose.
      await createAgentLifecycle(db).pauseAgent(f.agentId);
      expect((await state(f.agentId)).lifecycleOperation).not.toHaveProperty("resumeRequestedBy");
      // The company resumes, then an agent's resume lifts the last hold.
      await companyIs(f, "active");
      expect((await state(f.agentId)).lifecycleState).toBe("paused");
      await roleResumes(f, null);
      await expectRefused(f, "resumed_without_a_person");
    });

    it("a resume that names nobody, and a hold a policy adds, also drop the person on record", async () => {
      const byAgent = await fixture();
      await companyIs(byAgent, "paused");
      await createAgentLifecycle(db).resumeAgent(byAgent.agentId, "user", PERSON);
      expect((await state(byAgent.agentId)).lifecycleOperation).toMatchObject({ resumeRequestedBy: PERSON });
      // An agent's resume, while the company still holds the role, names nobody.
      await createAgentLifecycle(db).resumeAgent(byAgent.agentId, "user", undefined);
      expect((await state(byAgent.agentId)).lifecycleOperation).not.toHaveProperty("resumeRequestedBy");
      await companyIs(byAgent, "active");
      expect((await state(byAgent.agentId)).lifecycleState).toBe("ready");
      await expectRefused(byAgent, "resumed_without_a_person");

      const byPolicy = await fixture();
      await companyIs(byPolicy, "paused");
      await createAgentLifecycle(db).resumeAgent(byPolicy.agentId, "user", PERSON);
      // The company is archived: its policy adds a hold to the paused role.
      await companyIs(byPolicy, "archived");
      expect(await state(byPolicy.agentId)).toMatchObject({ lifecycleState: "paused", lifecycleHolds: ["company_archived"] });
      expect((await state(byPolicy.agentId)).lifecycleOperation).not.toHaveProperty("resumeRequestedBy");
      await companyIs(byPolicy, "active");
      expect((await state(byPolicy.agentId)).lifecycleState).toBe("ready");
      await expectRefused(byPolicy, "resumed_without_a_person");

      // A resume that names nobody and itself lifts the last hold does not inherit the person on record.
      const lifting = await fixture();
      await companyIs(lifting, "paused");
      await createAgentLifecycle(db).resumeAgent(lifting.agentId, "user", PERSON);
      expect(await state(lifting.agentId)).toMatchObject({ lifecycleHolds: ["company_paused"], lifecycleOperation: { resumeRequestedBy: PERSON } });
      await db.update(companies).set({ status: "active" }).where(eq(companies.id, lifting.companyId));
      await createAgentLifecycle(db).resumeAgent(lifting.agentId, "company_paused");
      await work.process(lifting.agentId);
      expect((await state(lifting.agentId)).lifecycleState).toBe("ready");
      await expectRefused(lifting, "resumed_without_a_person");
    });

    it("a resume made with a key whose person may not change the task: the product's own check keeps the request", async () => {
      const f = await fixture();
      await roleResumes(f, { userId: `stranger-${randomUUID()}`, source: "board_key" });
      expect(await continuations(f)).toHaveLength(0);
      expect(await traceList(f)).toEqual([PAUSE_CUT_WORK_REQUEST_FILED, `${PAUSE_CUT_WORK_KEPT}:retry_authority_denied`]);
    });

    it("a resume signed in by a source the Retry does not accept", async () => {
      const f = await fixture();
      await roleResumes(f, { userId: "board", source: "mcp_oauth" });
      await expectRefused(f, "resume_source_not_allowed", { actorSource: "mcp_oauth", resumedByUserId: "board" });
    });
  });

  describe("does not look at", () => {
    it("a run a budget pause cut, which has its own continuation", async () => {
      const f = await fixture({ holds: ["budget"] });
      await roleResumes(f);
      await expectNotLookedAt(f);
    });

    it("a run that was not cut by a pause", async () => {
      const at = new Date(Date.now() - 13 * HOUR).toISOString();
      const f = await fixture({ errorCode: "issue_reassigned",
        resultJson: { cancellation: { reason: "Cancelled because the task was reassigned", source: "control_plane",
          expected: true, initiator: { type: "system" }, recordedAt: at }, stopReason: "cancelled" } });
      await roleResumes(f);
      await expectNotLookedAt(f);
    });

    it("a run cut before the pause that is lifted", async () => {
      const f = await fixture({ finishedMinutesAgo: 20 * 60 });
      await roleResumes(f);
      await expectNotLookedAt(f);
    });

    it("a ready state that follows no pause", async () => {
      const companyId = randomUUID(), agentId = randomUUID();
      await db.insert(companies).values({ id: companyId, name: "Pause resume", issuePrefix: `R${companyId.slice(0, 6)}` });
      await db.insert(agents).values({ id: agentId, companyId, name: "Dev", role: "engineer", adapterType: "claude_local", status: "idle" });
      const f = { companyId, agentId, ...await cutTask({ companyId, agentId }) };
      expect(pauseLiftedOf((await state(agentId)).lifecycleOperation)).toBeNull();
      await createLifecycleDriver(db, {} as never).onReady!(await state(agentId) as never);
      await expectNotLookedAt(f);
    });

    it("a task on which the role already ran after the cut, a task handed to another role, a closed task", async () => {
      const ranSince = await fixture();
      await db.insert(heartbeatRuns).values({ companyId: ranSince.companyId, agentId: ranSince.agentId, status: "succeeded",
        contextSnapshot: { issueId: ranSince.issueId }, startedAt: new Date(Date.now() - 60_000), finishedAt: new Date() });
      await roleResumes(ranSince);
      await expectNotLookedAt(ranSince);
      const handedOver = await fixture();
      const otherId = randomUUID();
      await db.insert(agents).values({ id: otherId, companyId: handedOver.companyId, name: "Other", role: "engineer",
        adapterType: "claude_local", status: "idle" });
      await db.update(issues).set({ assigneeAgentId: otherId }).where(eq(issues.id, handedOver.issueId));
      await roleResumes(handedOver);
      await expectNotLookedAt(handedOver);
      const closed = await fixture({ taskStatus: "done" });
      await roleResumes(closed);
      await expectNotLookedAt(closed);
    });
  });

  it("files no request when its record cannot be written, and fails loudly", async () => {
    const f = await fixture();
    const second = { ...f, ...await cutTask(f, { taskStatus: "blocked" }) };
    const lifted = { readyOperationId: randomUUID(), pausedAt: new Date(Date.now() - 14 * HOUR), requestedBy: PERSON };
    const sweep = continueRunsCutByPause(db, { companyId: f.companyId, agentId: f.agentId, ...lifted,
      resumeTaskRetry: (companyId, requestId) => heartbeatService(db).resumeTaskRetry(companyId, requestId),
      record: async () => { throw new Error("activity log unavailable"); } });
    await expect(sweep).rejects.toThrow(/failed for 2 task\(s\)/);
    for (const task of [f, second]) await expectNotLookedAt(task);
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toMatchObject({ recoveryActionId: f.hold!.id });
  });
});
