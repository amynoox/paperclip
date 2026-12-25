import { isDeepStrictEqual } from "node:util";
import { and, eq, gt, inArray, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db } from "@paperclipai/db";
import { agents, heartbeatRuns } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { AI_CONNECTION_POOL_WAIT_RETRY_REASON } from "../../modules/run-dispatch/index.js";
import { aiRuntimeConnectionBindingSchema, type AiLimitBlock } from "@paperclipai/shared";
import {
  agentHasProviderLimitEvidence, agentProviderLimitCooldown, runProviderLimitCredential, runProviderQuotaScope, type ProviderLimitCredential,
} from "../native-runtime/native-startup-retry.js";

/** Plain words for the work a scoped quota serves. */
function quotaScopeLabel(scope: string): string {
  return scope === ANTIGRAVITY_CLI_QUOTA_SCOPE ? "Swarms" : "Some requests for this agent";
}
import { aiConnectionService } from "../ai-connections.js";
import { ANTIGRAVITY_CLI_QUOTA_SCOPE } from "../antigravity-swarm-refusal.js";
import { parseObject } from "../../adapters/utils.js";
import { logActivity, publishActivity } from "../activity-log.js";
import { notifyScheduledRetryDispatch } from "../run-dispatch-notifications.js";
import type { ActivityPublication } from "../../types/activity-publication.js";
import { isNonAssigneeWorkspaceBusyRetry } from "../../modules/run-dispatch/index.js";
import {
  agentFollowsChain, aiFallbackLimitBlock, applyAiFallbackStep, earliestChainLimit, isAiFallbackLimitStop, planAiFallback,
  recordAiFallbackChainFull, recordAiFallbackPaidCredits, type AiFallbackPlan,
} from "../ai-fallback-chain.js";

type HeartbeatRun = typeof heartbeatRuns.$inferSelect;
type Agent = typeof agents.$inferSelect;

export interface ProviderLimitWaitDependencies {
  setRunStatusIfRunning: (runId: string, status: "cancelled", patch: {
    error: string; errorCode: string; finishedAt: Date; resultJson: Record<string, unknown>; contextSnapshot?: Record<string, unknown>;
  }) => Promise<{ updated: boolean; run?: HeartbeatRun | null }>;
  setWakeupStatus: (wakeupRequestId: string | null | undefined, status: "cancelled", patch: { finishedAt: Date; error: string }) => Promise<unknown>;
  appendRunEvent: (run: HeartbeatRun, event: {
    eventType: string; stream: "system"; level: "info" | "warn"; message: string; payload: Record<string, unknown>;
  }) => Promise<unknown>;
  scheduleBoundedRetryForRun: (run: HeartbeatRun, agent: Agent, opts: {
    now: Date; retryReason: string; wakeReason: string; maxAttempts: number; delayMs: number; aiLimitBlock?: AiLimitBlock | null;
  }) => Promise<{ outcome: string }>;
  releaseIssueExecutionAndPromote: (run: HeartbeatRun) => Promise<unknown>;
  finalizeAgentStatus: (agentId: string, outcome: "cancelled") => Promise<unknown>;
  /**
   * How the run's SSH environment signs the harness in, as run admission
   * decides it, or "undecided" when only later preparation knows the
   * environment (a low-trust task's own environment).
   */
  sshAuthentication?: (agent: Agent, run: HeartbeatRun) => Promise<SshAuthentication | "undecided">;
  /**
   * The provider quota the pending run would draw on (PROVIDER_QUOTA_SCOPE_CONTEXT_KEY),
   * decided read-only before dispatch; null is the credential's default quota.
   */
  providerQuotaScope?: (agent: Agent, run: HeartbeatRun) => Promise<string | null>;
}

/** How an SSH environment signs the harness in; null when no SSH environment applies. */
export type SshAuthentication = "host" | "managed" | null;

/**
 * When a run held for a move of its role starts again: at once after the first
 * move. STUDIO-0203: the runs of two people may want two different steps; moved
 * again and again at the same pace, neither would ever start, so each further
 * move spreads them a little more.
 */
export function moveRetryAt(run: Pick<HeartbeatRun, "scheduledRetryAttempt">, now: Date): Date {
  return new Date(now.getTime() + 1000 + Math.floor(Math.random() * 2000 * Math.min(run.scheduledRetryAttempt ?? 0, 10)));
}

/** Holds new work while the agent's provider account is out of allowance. */
export function createProviderLimitWait(db: Db, deps: ProviderLimitWaitDependencies) {
  const {
    setRunStatusIfRunning, setWakeupStatus, appendRunEvent, scheduleBoundedRetryForRun,
    releaseIssueExecutionAndPromote, finalizeAgentStatus,
  } = deps;

  async function paidCredits(run: HeartbeatRun, agent: Agent, plan: AiFallbackPlan, now: Date) {
    await recordAiFallbackPaidCredits(db, agent, plan, { runId: run.id, now })
      .catch((err: unknown) => logger.warn({ err, runId: run.id }, "failed to record the AI fallback paid credits state"));
  }

  async function notePaidCredits(run: HeartbeatRun, agent: Agent) {
    const now = new Date();
    const plan = await planAiFallback(db, agent, now, { responsibleUserId: run.responsibleUserId }).catch(() => null);
    if (plan) await paidCredits(run, agent, plan, now);
  }

  /** The role's step is a person's own account, not usable for this run, and the chain has another step for it. */
  async function onAnotherPersonsAccount(run: HeartbeatRun, agent: Agent): Promise<boolean> {
    if (parseObject(parseObject(agent.runtimeConfig).aiConnection).mode !== "delegated" || !agentFollowsChain(agent)) return false;
    const plan = await planAiFallback(db, agent, new Date(), { readUsage: false, responsibleUserId: run.responsibleUserId }).catch(() => null);
    return plan !== null && plan.blockedUntil[plan.current] === "unavailable" && plan.target !== null && plan.target !== plan.current;
  }

  /**
   * An agent whose provider account recently reported an exhausted allowance
   * would fail new work the same way. Before any workspace or provider work,
   * hold the wake until the reported reset and retry it then. A manual run, a
   * recovering run, a conversation turn, and pool routing (which selects
   * another account) still start, so an operator can always test a repair.
   */
  async function deferRunForProviderLimit(
    run: HeartbeatRun,
    agent: Agent,
    options: {
      resumingAdmittedRun: boolean; conversation: boolean;
      /** Set once dispatch has chosen the run's environment. */
      sshAuthentication?: SshAuthentication;
    },
  ): Promise<boolean> {
    if (options.resumingAdmittedRun) return false;
    if (parseObject(parseObject(agent.runtimeConfig).aiConnection).mode === "router") return false;
    const manual = run.invocationSource === "on_demand" && run.triggerDetail === "manual";
    if (!options.conversation && manual && await onAnotherPersonsAccount(run, agent)) {
      // STUDIO-0203: the role is on a personal account this person cannot use: the run would fail before any work.
      if (await moveAlongAiFallbackChain(run, agent, options, new Date()) === true) return true;
    }
    if (options.conversation || manual) {
      // These start whatever the chain says; on the last step they may still consume paid credits. Never delays them.
      void notePaidCredits(run, agent);
      return false;
    }
    const now = new Date();
    // STUDIO-0138: an agent with an AI fallback chain moves to the next step that
    // is not out of allowance before its work starts, and waits only when every
    // step is out of allowance.
    const chained = await moveAlongAiFallbackChain(run, agent, options, now);
    if (chained !== null) return chained;
    // The limit belongs to the credential it was reported on. A run that would
    // use another account, or whose limited account was revoked, is not held.
    // Most agents have no live limit, so resolving the account waits for one.
    let quotaScope: string | null = null;
    const cooldown = await agentHasProviderLimitEvidence(db, {
      companyId: run.companyId, agentId: run.agentId, runId: run.id, now,
    }).then(async limited => {
      if (!limited) return null;
      quotaScope = deps.providerQuotaScope ? await deps.providerQuotaScope(agent, run) : runProviderQuotaScope(run.contextSnapshot, run.runnerProfileJson);
      const ssh = options.sshAuthentication !== undefined ? options.sshAuthentication
        : deps.sshAuthentication ? await deps.sshAuthentication(agent, run) : null;
      // Dispatch checks again once the environment, and so the account, is known.
      if (ssh === "undecided") return null;
      return agentProviderLimitCooldown(db, {
        companyId: run.companyId, agentId: run.agentId, runId: run.id, now,
        credential: await agentProviderLimitCredential(db, agent, run.responsibleUserId, ssh),
        quotaScope,
      });
    }).catch((err: unknown) => {
      // Missing evidence must not stop work; the provider still reports its own limit.
      logger.warn({ err, runId: run.id }, "provider limit evidence unavailable before dispatch");
      return null;
    });
    if (!cooldown) return false;
    const resetAt = cooldown.resetAt.toISOString();
    const message = quotaScope !== null
      // A limit on a separate quota (such as Google's Antigravity CLI for swarms) holds only that kind of work.
      ? `${quotaScopeLabel(quotaScope)} are out of quota for now. Paperclip will try again after ${resetAt}; other work on this agent continues.`
      : cooldown.resetReported
      ? `This agent's provider usage limit has a reported reset at ${resetAt}. Work is held; a retry must recheck availability before starting work.`
      : `This agent's provider usage limit has no reported reset time. Work is held; a retry can recheck availability after ${resetAt}; the limit may still apply then.`;
    return holdRunUntil(run, agent, now, {
      retryAt: cooldown.resetAt, message, errorCode: "provider_limit_wait",
      reason: "Waiting for the agent's provider usage limit to reset",
      result: {
        providerLimitWait: {
          resetAt, resetReported: cooldown.resetReported, category: cooldown.category,
          sourceRunId: cooldown.sourceRunId, grantId: cooldown.grantId, actionUrl: `/agents/${agent.id}/runtime`,
          ...(quotaScope !== null ? { quotaScope } : {}),
        },
        retryAt: resetAt,
      },
      event: {
        scheduled: `Waiting to recheck the provider usage limit after ${resetAt} before starting work`,
        payload: { resetAt, resetReported: cooldown.resetReported, category: cooldown.category, sourceRunId: cooldown.sourceRunId },
      },
    });
  }

  /** Whether the role's settings are no longer those this start read. The mark of a chain just saved, which this start settles itself, is no change. */
  async function settingsChanged(agent: Agent): Promise<boolean> {
    const settings = (of: Pick<Agent, "adapterType" | "adapterConfig" | "runtimeConfig">) => {
      const { aiFallback, ...runtime } = parseObject(of.runtimeConfig);
      const { pendingApply: _pending, ...chain } = parseObject(aiFallback);
      return { adapterType: of.adapterType, adapterConfig: parseObject(of.adapterConfig), runtime, chain };
    };
    const [now] = await db.select({ adapterType: agents.adapterType, adapterConfig: agents.adapterConfig, runtimeConfig: agents.runtimeConfig })
      .from(agents).where(eq(agents.id, agent.id)).limit(1);
    return now !== undefined && !isDeepStrictEqual(settings(now), settings(agent));
  }

  /**
   * STUDIO-0138. Null when the chain does not decide: no chain in use, the
   * harness signs in with the SSH host's own login (or the environment is not
   * known yet), or the move could not be written. The usual wait then applies.
   * False when the current step is usable: the run starts, whatever limit its
   * account has on record. The chain judged that step, and a limit on another
   * model of the same account, or a passing saturation, is not a reason to hold
   * it. Otherwise the run is held: one second after a move, so it starts again
   * at once under the new settings, or until the chain's earliest reset when
   * every step is out of allowance. Safe on the second call once the environment
   * is known: a held run is no longer running, and a move checks the settings it
   * read.
   */
  async function moveAlongAiFallbackChain(
    run: HeartbeatRun, agent: Agent, options: { sshAuthentication?: SshAuthentication }, now: Date,
  ): Promise<boolean | null> {
    const plan = await planAiFallback(db, agent, now, { responsibleUserId: run.responsibleUserId }).catch((err: unknown) => {
      logger.warn({ err, runId: run.id }, "AI fallback chain unavailable before dispatch");
      return null;
    });
    if (!plan) return null;
    // On an SSH host that keeps its own sign-in the agent's selected account is
    // not used, so a move would change nothing and the chain cannot tell whether
    // the host's login is usable. Undecided: dispatch checks again once the
    // environment is known.
    let ssh: SshAuthentication | "undecided" = null;
    try {
      ssh = options.sshAuthentication !== undefined ? options.sshAuthentication
        : deps.sshAuthentication ? await deps.sshAuthentication(agent, run) : null;
    } catch (err) {
      logger.warn({ err, runId: run.id }, "SSH sign-in unknown before the AI fallback chain");
      ssh = "undecided";
    }
    const usableStepResult = ssh === "host" || ssh === "undecided" ? null : false;
    // STUDIO-0145: a chain just saved applies its step here, before the run starts, even on the step the agent matches.
    if (plan.target === plan.current && !plan.chain.pendingApply) {
      // STUDIO-0144: the agent stays on its step; on the last step it may consume paid credits.
      await paidCredits(run, agent, plan, now);
      return usableStepResult;
    }
    // STUDIO-0145: a chain a person just saved still applies there, as it does at the save with no live run.
    if (ssh === "undecided" || (ssh === "host" && !plan.chain.pendingApply)) return null;
    if (plan.target !== null) {
      if (!(await applyAiFallbackStep(db, agent, plan, { runId: run.id, now }))) {
        // STUDIO-0204: several held runs start together and another one made the move first, or a person changed the role:
        // this run plans again on the present settings instead of waiting for an account the role has left.
        if (await settingsChanged(agent)) {
          return holdRunUntil(run, agent, now, {
            retryAt: moveRetryAt(run, now), errorCode: "ai_fallback_move",
            message: "This agent's AI settings changed while the work was starting. It starts again at once.",
            reason: "The agent's AI settings changed while the work was starting",
            result: {},
            event: { scheduled: "The agent's AI settings changed; this work starts again at once", payload: {} },
          });
        }
        // The move did not happen: the agent waits as it would without a chain.
        if (plan.target !== plan.current) return null;
        // STUDIO-0145: already on the step the chain just saved: the run starts as it is.
        await paidCredits(run, agent, plan, now);
        return usableStepResult;
      }
      // STUDIO-0144: arriving on the last step is reported at once when it consumes paid credits.
      await paidCredits(run, agent, { ...plan, current: plan.target }, now);
      const step = plan.chain.steps[plan.target]!;
      const moved = { fromStep: plan.current + 1, toStep: plan.target + 1, engine: step.engine };
      // No reset time and no usage-limit code: this one-second wait is not a usage limit card.
      return holdRunUntil(run, agent, now, {
        retryAt: moveRetryAt(run, now), errorCode: "ai_fallback_move",
        message: `Paperclip moved this agent to step ${moved.toStep} of its AI fallback chain (${step.engine}). This work starts again at once.`,
        reason: "Moved to the next step of the agent's AI fallback chain",
        result: { aiFallbackMove: moved },
        event: { scheduled: `Moved to step ${moved.toStep} of the AI fallback chain; this work starts again at once`, payload: moved },
      });
    }
    const earliest = earliestChainLimit(plan);
    if (!earliest) return null;
    const resetAt = earliest.resetAt.toISOString();
    await recordAiFallbackChainFull(db, agent, plan, { runId: run.id, resetAt: earliest.resetAt, now })
      .catch((err: unknown) => logger.warn({ err, runId: run.id }, "failed to record the full AI fallback chain"));
    return holdRunUntil(run, agent, now, {
      retryAt: earliest.resetAt, errorCode: "provider_limit_wait",
      aiLimitBlock: await aiFallbackLimitBlock(db, agent, plan).catch(() => null),
      message: `Every account of this agent's AI fallback chain is out of allowance. The first one is expected to reset at ${resetAt}. Work is held; a retry must recheck availability before starting work.`,
      reason: "Waiting for the first account of the agent's AI fallback chain to reset",
      result: {
        providerLimitWait: {
          resetAt, resetReported: earliest.resetReported, category: "quota_exhausted",
          sourceRunId: earliest.sourceRunId, grantId: null, actionUrl: `/agents/${agent.id}/runtime`, aiFallbackChainFull: true,
        },
        retryAt: resetAt,
      },
      event: {
        scheduled: `Every step of the AI fallback chain is out of allowance; waiting to recheck after ${resetAt} before starting work`,
        payload: { resetAt, resetReported: earliest.resetReported, category: "quota_exhausted", sourceRunId: earliest.sourceRunId },
      },
    });
  }

  /**
   * Cancels the claimed run before any provider work and gives its wake one
   * retry at `retryAt`, or releases its task when that retry cannot be set.
   */
  async function holdRunUntil(run: HeartbeatRun, agent: Agent, now: Date, hold: {
    retryAt: Date; message: string; errorCode: string; reason: string; result: Record<string, unknown>;
    /** STUDIO-0204: shown with the wait: the account expected back first. */
    aiLimitBlock?: AiLimitBlock | null;
    event: { scheduled: string; payload: Record<string, unknown> };
  }): Promise<boolean> {
    const { message } = hold;
    // STUDIO-0204: a role called by a comment on a task that is another role's. Without this mark its retry would read as
    // a task that was given to someone else, and the call would be lost. Taken from the admission, not from the task as it is now.
    const context = parseObject(run.contextSnapshot);
    const nonAssignee = parseObject(run.runnerProfileJson).aiConnectionNonAssigneeCommentWake === true
      || isNonAssigneeWorkspaceBusyRetry(run.scheduledRetryReason, context);
    const cancelled = await setRunStatusIfRunning(run.id, "cancelled", {
      error: message, errorCode: hold.errorCode, finishedAt: now,
      resultJson: {
        executionRecovery: { kind: "ai_connection_wait", providerWorkStarted: false },
        ...hold.result,
        cancellation: {
          source: "control_plane", expected: true, initiator: { type: "system" },
          reason: hold.reason, recordedAt: now.toISOString(),
        },
      },
      ...(nonAssignee ? { contextSnapshot: { ...context, aiConnectionBusyDeferredWhileAssignee: false } } : {}),
    });
    if (!cancelled.updated) return true;
    const deferred = cancelled.run ?? run;
    // The cancellation is committed. From here the wake must either gain its
    // retry or release its task lock; diagnostics never decide that.
    let scheduled = false;
    try {
      // Scheduling is idempotent per source run, so one more attempt is safe.
      for (let attempt = 1; attempt <= 2 && !scheduled; attempt += 1) {
        try {
          // Each wait is one retry at the reset; evidence expires within a day.
          const retry = await scheduleBoundedRetryForRun(deferred, agent, {
            now, retryReason: AI_CONNECTION_POOL_WAIT_RETRY_REASON, wakeReason: "provider_limit_retry",
            maxAttempts: (run.scheduledRetryAttempt ?? 0) + 1,
            // A usage limit is rechecked one second after its reset; a chain move starts again after one second.
            delayMs: Math.max(1000, hold.retryAt.getTime() - now.getTime() + (hold.errorCode === "provider_limit_wait" ? 1000 : 0)),
            ...(hold.aiLimitBlock ? { aiLimitBlock: hold.aiLimitBlock } : {}),
          });
          scheduled = retry.outcome === "scheduled";
          if (!scheduled) break;
        } catch (err) {
          logger.warn({ err, runId: run.id, attempt }, "failed to schedule the provider limit retry");
        }
      }
      await appendRunEvent(deferred, {
        eventType: "lifecycle", stream: "system", level: scheduled ? "info" : "warn",
        message: scheduled
          ? hold.event.scheduled
          : "Waiting for provider availability; this wake could not schedule its recheck and released the task",
        payload: { ...hold.event.payload, retryScheduled: scheduled },
      }).catch((err: unknown) => logger.warn({ err, runId: run.id }, "failed to record the provider limit wait"));
      await setWakeupStatus(run.wakeupRequestId, "cancelled", { finishedAt: now, error: message })
        .catch((err: unknown) => logger.warn({ err, runId: run.id }, "failed to settle the provider limit wakeup"));
    } finally {
      try {
        if (!scheduled) await releaseIssueExecutionAndPromote(deferred);
      } finally {
        await finalizeAgentStatus(run.agentId, "cancelled");
      }
    }
    return true;
  }

  return { deferRunForProviderLimit };
}

/**
 * The account the agent's next run would use, chosen by the same selection a
 * run makes when it starts.
 */
async function agentProviderLimitCredential(
  db: Db, agent: Agent, responsibleUserId: string | null, ssh: SshAuthentication,
): Promise<ProviderLimitCredential> {
  const saved = parseObject(agent.runtimeConfig).aiConnection;
  if (saved === undefined || saved === null) return { kind: "host" };
  // Run admission ignores the saved account when the harness uses the host's
  // own sign-in: an SSH host that keeps its login, or a preconfigured home.
  if (ssh === "host" || (ssh !== "managed" && agent.adapterType === "paperclip_runner"
    && parseObject(agent.adapterConfig).homeMode === "preconfigured")) return { kind: "host" };
  const parsed = aiRuntimeConnectionBindingSchema.safeParse(saved);
  if (!parsed.success || parsed.data.mode === "router") return { kind: "unresolved" };
  const binding = parsed.data;
  const config = parseObject(agent.adapterConfig);
  try {
    const selection = await aiConnectionService(db).select({
      companyId: agent.companyId, agentId: agent.id, userId: responsibleUserId, adapterType: agent.adapterType,
      model: config.model, runnerProvider: config.provider, acpxAgent: config.acpxAgent, binding,
    });
    return { kind: "grants", grantIds: [selection.grant.id] };
  } catch {
    // A run that cannot select an account fails on its own setup check. An
    // explicit binding still names the account that check would use.
    return binding.mode === "responsible_user" ? { kind: "unresolved" } : { kind: "grants", grantIds: [binding.grantId] };
  }
}

export type ProviderLimitWaitRelease =
  /** The agent's AI connection changed, so its next run may use another account. */
  | "ai_connection_changed"
  /** An account was revoked or removed, so limits reported on it no longer apply. */
  | "ai_connection_revoked"
  /** Someone replied on the task; the reply rechecks the wait now. */
  | "user_reply"
  /** STUDIO-0204: the agent's chain was judged again and has a step it can use. */
  | "ai_account_available";

/**
 * Makes waiting provider limit retries due now, so each rechecks availability
 * through the normal dispatch path. The recheck reads only saved evidence and
 * holds the run again, with no provider work, when the same account is still
 * out of allowance. A user reply also rechecks a connection pool wait.
 *
 * STUDIO-0204: when an account changes, the waits of an agent with a chain are
 * left to held-account-recheck.ts, which releases them only if a step can be
 * used. A retry scheduled straight from the run that stopped waits like any other.
 */
export async function releaseProviderLimitWaits(db: Db, input: {
  companyId: string;
  reason: ProviderLimitWaitRelease;
  agentId?: string;
  /** A specific waiting retry. */
  runId?: string;
  /** STUDIO-0204: these waiting retries only. */
  runIds?: readonly string[];
  /** Only waits whose limit was reported on one of these grants. */
  grantIds?: readonly string[];
  actor?: { actorType: "user" | "agent" | "system" | "plugin"; actorId: string };
  publications?: ActivityPublication[];
  now?: Date;
}): Promise<string[]> {
  if (input.grantIds && input.grantIds.length === 0 || input.runIds && input.runIds.length === 0) return [];
  const now = input.now ?? new Date();
  const waitRun = alias(heartbeatRuns, "provider_limit_wait_run");
  const candidates = (await db
    .select({
      id: heartbeatRuns.id,
      agentId: heartbeatRuns.agentId,
      issueId: sql<string | null>`${heartbeatRuns.contextSnapshot} ->> 'issueId'`,
      limitGrantId: sql<string | null>`${waitRun.resultJson} #>> '{providerLimitWait,grantId}'`,
      sourceRunId: sql<string | null>`${waitRun.resultJson} #>> '{providerLimitWait,sourceRunId}'`,
      chainFull: sql<boolean>`coalesce(${waitRun.resultJson} #>> '{providerLimitWait,aiFallbackChainFull}', 'false') = 'true'`,
      wait: { id: waitRun.id, status: waitRun.status, errorCode: waitRun.errorCode, error: waitRun.error, resultJson: waitRun.resultJson },
      agent: { adapterType: agents.adapterType, runtimeConfig: agents.runtimeConfig },
    })
    .from(heartbeatRuns)
    .innerJoin(agents, eq(agents.id, heartbeatRuns.agentId))
    .innerJoin(waitRun, and(eq(waitRun.id, heartbeatRuns.retryOfRunId), eq(waitRun.companyId, heartbeatRuns.companyId)))
    .where(and(
      eq(heartbeatRuns.companyId, input.companyId),
      eq(heartbeatRuns.status, "scheduled_retry"),
      eq(heartbeatRuns.scheduledRetryReason, AI_CONNECTION_POOL_WAIT_RETRY_REASON),
      gt(heartbeatRuns.scheduledRetryAt, now),
      ...(input.agentId ? [eq(heartbeatRuns.agentId, input.agentId)] : []),
      ...(input.runId ? [eq(heartbeatRuns.id, input.runId)] : []),
      ...(input.runIds ? [inArray(heartbeatRuns.id, [...input.runIds])] : []),
      or(
        // A pool wait rechecks only on a reply; an account change cannot free a pool.
        inArray(waitRun.errorCode, input.reason === "user_reply" ? ["provider_limit_wait", "ai_connection_pool_exhausted"] : ["provider_limit_wait"]),
        eq(waitRun.status, "failed"),
      ),
    ))).filter(({ wait, agent, chainFull }) => {
    // STUDIO-0204: a retry scheduled straight from the failed run waits only when that run stopped on a usage limit.
    const stopped = wait.status === "failed" && isAiFallbackLimitStop(wait);
    if (wait.status === "failed" && !stopped) return false;
    const accountChanged = input.reason === "ai_connection_changed" || input.reason === "ai_connection_revoked";
    return !(accountChanged && (chainFull || stopped) && agentFollowsChain(agent));
  });
  let released = candidates;
  if (input.grantIds) {
    // Waits saved before the grant was recorded on them name their evidence run.
    const sourceOf = (row: (typeof candidates)[number]) => row.sourceRunId ?? (row.wait.status === "failed" ? row.wait.id : null);
    const sourceRunIds = candidates.flatMap(row => {
      const sourceRunId = row.limitGrantId ? null : sourceOf(row);
      return sourceRunId && UUID.test(sourceRunId) ? [sourceRunId] : [];
    });
    const sources = sourceRunIds.length === 0 ? [] : await db
      .select({ id: heartbeatRuns.id, contextSnapshot: heartbeatRuns.contextSnapshot }).from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, input.companyId), inArray(heartbeatRuns.id, sourceRunIds)));
    const sourceGrant = new Map(sources.map(source => {
      const credential = runProviderLimitCredential(source.contextSnapshot);
      return [source.id, credential.kind === "grants" ? credential.grantIds[0] : null] as const;
    }));
    released = candidates.filter(row => {
      const grantId = row.limitGrantId ?? sourceGrant.get(sourceOf(row) ?? "");
      return Boolean(grantId && input.grantIds!.includes(grantId));
    });
  }
  if (released.length === 0) return [];
  const recheck = { reason: input.reason, requestedAt: now.toISOString() };
  // Inside a caller's transaction its publications commit with it; otherwise
  // this release publishes its own after its commit.
  const publications = input.publications ?? [];
  const releasedIds = await db.transaction(async tx => {
    // Dispatch learns of the due retries before they are written, so drain and
    // sleep account for them; the notice commits only with the write.
    await notifyScheduledRetryDispatch(tx, { companyId: input.companyId });
    const updated = await tx.update(heartbeatRuns)
      .set({
        scheduledRetryAt: now,
        // STUDIO-0204: no account holds it any more.
        contextSnapshot: sql`(coalesce(${heartbeatRuns.contextSnapshot}, '{}'::jsonb) - 'aiLimitBlock') || ${JSON.stringify({ scheduledRetryAt: now.toISOString(), providerLimitRecheck: recheck })}::jsonb`,
        updatedAt: now,
      })
      .where(and(
        eq(heartbeatRuns.companyId, input.companyId),
        inArray(heartbeatRuns.id, released.map(row => row.id)),
        eq(heartbeatRuns.status, "scheduled_retry"),
        gt(heartbeatRuns.scheduledRetryAt, now),
      ))
      .returning({ id: heartbeatRuns.id });
    if (updated.length === 0) return [];
    const updatedIds = new Set(updated.map(row => row.id));
    for (const row of released.filter(candidate => updatedIds.has(candidate.id))) {
      await logActivity(tx as unknown as Db, {
        companyId: input.companyId,
        actorType: input.actor?.actorType ?? "system",
        actorId: input.actor?.actorId ?? "provider-limit-wait",
        agentId: row.agentId,
        runId: row.id,
        action: "issue.scheduled_retry_retry_now",
        entityType: row.issueId ? "issue" : "heartbeat_run",
        entityId: row.issueId ?? row.id,
        details: { source: "provider_limit_recheck", reason: input.reason },
      }, publications);
    }
    return [...updatedIds];
  });
  if (!input.publications) publications.forEach(publishActivity);
  return releasedIds;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
