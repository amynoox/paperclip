import type { Db } from "@paperclipai/db";
import { agents, heartbeatRuns } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { AI_CONNECTION_POOL_WAIT_RETRY_REASON } from "../../modules/run-dispatch/index.js";
import { agentProviderLimitCooldown } from "../native-runtime/native-startup-retry.js";
import { parseObject } from "../../adapters/utils.js";
import {
  applyAiFallbackStep, earliestChainReset, planAiFallback, recordAiFallbackChainFull, recordAiFallbackPaidCredits,
  type AiFallbackPlan,
} from "../ai-fallback-chain.js";

type HeartbeatRun = typeof heartbeatRuns.$inferSelect;
type Agent = typeof agents.$inferSelect;

export interface ProviderLimitWaitDependencies {
  setRunStatusIfRunning: (runId: string, status: "cancelled", patch: {
    error: string; errorCode: string; finishedAt: Date; resultJson: Record<string, unknown>;
  }) => Promise<{ updated: boolean; run?: HeartbeatRun | null }>;
  setWakeupStatus: (wakeupRequestId: string | null | undefined, status: "cancelled", patch: { finishedAt: Date; error: string }) => Promise<unknown>;
  appendRunEvent: (run: HeartbeatRun, event: {
    eventType: string; stream: "system"; level: "warn"; message: string; payload: Record<string, unknown>;
  }) => Promise<unknown>;
  scheduleBoundedRetryForRun: (run: HeartbeatRun, agent: Agent, opts: {
    now: Date; retryReason: string; wakeReason: string; maxAttempts: number; delayMs: number;
  }) => Promise<{ outcome: string }>;
  releaseIssueExecutionAndPromote: (run: HeartbeatRun) => Promise<unknown>;
  finalizeAgentStatus: (agentId: string, outcome: "cancelled") => Promise<unknown>;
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
    const plan = await planAiFallback(db, agent, now).catch(() => null);
    if (plan) await paidCredits(run, agent, plan, now);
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
    options: { resumingAdmittedRun: boolean; conversation: boolean },
  ): Promise<boolean> {
    if (options.resumingAdmittedRun) return false;
    if (parseObject(parseObject(agent.runtimeConfig).aiConnection).mode === "router") return false;
    if (options.conversation || (run.invocationSource === "on_demand" && run.triggerDetail === "manual")) {
      // These start whatever the chain says; on the last step they may still consume paid credits. Never delays them.
      void notePaidCredits(run, agent);
      return false;
    }
    const now = new Date();
    // STUDIO-0138: an agent with an AI fallback chain waits only when every step is out of allowance.
    const plan = await planAiFallback(db, agent, now).catch((err: unknown) => {
      logger.warn({ err, runId: run.id }, "AI fallback chain unavailable before dispatch");
      return null;
    });
    if (plan) {
      // STUDIO-0145: a chain just saved applies its step here, before the run starts, even on the step the agent matches.
      if (plan.target === plan.current && !plan.chain.pendingApply) {
        await paidCredits(run, agent, plan, now);
        return false;
      }
      if (plan.target !== null) {
        if (await applyAiFallbackStep(db, agent, plan, { runId: run.id, now })) {
          // Arriving on the last step: reported at once when it consumes paid credits.
          await paidCredits(run, agent, { ...plan, current: plan.target }, now);
          // The run was claimed under the previous settings; it starts again at once under the new ones.
          return deferUntil(run, agent, now, {
            resetAt: new Date(now.getTime() + 1000), resetReported: true, category: "ai_fallback", sourceRunId: run.id,
            message: `Paperclip moved this agent to step ${plan.target + 1} of its AI fallback chain (${plan.chain.steps[plan.target]!.engine}). This work starts again at once.`,
          });
        }
        // Already on the step the chain just saved: the run starts as it is.
        if (plan.target === plan.current) {
          await paidCredits(run, agent, plan, now);
          return false;
        }
        // The move did not happen: the agent waits as it would without a chain.
      } else {
        const resetAt = earliestChainReset(plan);
        if (resetAt) {
          await recordAiFallbackChainFull(db, agent, plan, { runId: run.id, resetAt, now })
            .catch((err: unknown) => logger.warn({ err, runId: run.id }, "failed to record the full AI fallback chain"));
          return deferUntil(run, agent, now, {
            resetAt, resetReported: true, category: "quota_exhausted", sourceRunId: plan.limits[0]?.sourceRunId ?? null,
            message: `Every account of this agent's AI fallback chain is out of allowance. The first one is expected to reset at ${resetAt.toISOString()}. Paperclip will start this work then.`,
          });
        }
      }
    }
    const cooldown = await agentProviderLimitCooldown(db, {
      companyId: run.companyId, agentId: run.agentId, runId: run.id, now,
    }).catch((err: unknown) => {
      // Missing evidence must not stop work; the provider still reports its own limit.
      logger.warn({ err, runId: run.id }, "provider limit evidence unavailable before dispatch");
      return null;
    });
    if (!cooldown) return false;
    return deferUntil(run, agent, now, {
      ...cooldown,
      message: `The provider usage limit for this agent is expected to reset at ${cooldown.resetAt.toISOString()}${
        cooldown.resetReported ? "" : " (no reset time was reported, so Paperclip waits one hour)"
      }. Paperclip will start this work then.`,
    });
  }

  async function deferUntil(run: HeartbeatRun, agent: Agent, now: Date, cooldown: {
    resetAt: Date; resetReported: boolean; category: string; sourceRunId: string | null; message: string;
  }): Promise<boolean> {
    const resetAt = cooldown.resetAt.toISOString();
    const message = cooldown.message;
    const cancelled = await setRunStatusIfRunning(run.id, "cancelled", {
      error: message, errorCode: "provider_limit_wait", finishedAt: now,
      resultJson: {
        executionRecovery: { kind: "ai_connection_wait", providerWorkStarted: false },
        providerLimitWait: {
          resetAt, resetReported: cooldown.resetReported, category: cooldown.category,
          sourceRunId: cooldown.sourceRunId, actionUrl: `/agents/${agent.id}/runtime`,
        },
        cancellation: {
          source: "control_plane", expected: true, initiator: { type: "system" },
          reason: "Waiting for the agent's provider usage limit to reset", recordedAt: now.toISOString(),
        },
        retryAt: resetAt,
      },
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
            delayMs: Math.max(1000, cooldown.resetAt.getTime() - now.getTime() + 1000),
          });
          scheduled = retry.outcome === "scheduled";
          if (!scheduled) break;
        } catch (err) {
          logger.warn({ err, runId: run.id, attempt }, "failed to schedule the provider limit retry");
        }
      }
      await appendRunEvent(deferred, {
        eventType: "lifecycle", stream: "system", level: "warn",
        message: scheduled
          ? `Waiting for the provider usage limit to reset at ${resetAt} before starting work`
          : `The provider usage limit resets at ${resetAt}; this wake could not schedule its retry and released the task`,
        payload: { resetAt, resetReported: cooldown.resetReported, category: cooldown.category, sourceRunId: cooldown.sourceRunId, retryScheduled: scheduled },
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
