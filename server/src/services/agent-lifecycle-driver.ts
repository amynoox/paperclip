import { and, eq, inArray, or, sql } from "drizzle-orm";
import { pendingFailedNativeRetryCancellationCondition } from "./native-runtime/native-cancellation-request.js";
import { CANCELLABLE_HEARTBEAT_RUN_STATUSES } from "./heartbeat/recovery.js";
import { promoteDeferredWorkIntents } from "./work-intent-outbox.js";
import { replayWakesMissedDuringPause } from "./pause-missed-wakes.js";
import { continueRunsCutByPause, pauseLiftedOf } from "./pause-resume-continuation.js";
import { markEngineStopsUnprovenAtPause } from "./provider-stop-proof.js";
import { logger } from "../middleware/logger.js";
import { agents, companies, environments, heartbeatRuns, plugins, pluginCompanySettings, type Db } from "@paperclipai/db";
import { instanceSettingsService } from "./instance-settings.js";
import { pluginHasAgentEnvironments, pluginServesAgentEnvironment } from "./plugin-environment-driver.js";
import { heartbeatService } from "./heartbeat.js";
import { listInvalidOrgChainDescendantIds } from "./agent-invokability.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import type { LifecycleDriver } from "../modules/agent-lifecycle/index.js";
import { agentHarnessVerificationService } from "./agent-harness-verification.js";
import { agentInstanceSecretService } from "./agent-instance-secrets.js";
import { AGENT_LIFECYCLE_STOP_REASON, COMPANY_ARCHIVED_STOP_REASON } from "./governance-pause-stop.js";

export function createLifecycleDriver(db: Db, manager: PluginWorkerManager): LifecycleDriver {
  const { verify } = agentHarnessVerificationService(db, manager);
  const heartbeat = heartbeatService(db, { pluginWorkerManager: manager });

  async function resolveAgentEnvironment(agent: { id: string; companyId: string }) {
    const [placement] = await db.select({ environmentId: agents.defaultEnvironmentId }).from(agents)
      .where(and(eq(agents.id, agent.id), eq(agents.companyId, agent.companyId)));
    const environmentId = placement?.environmentId ?? (await instanceSettingsService(db).get()).defaultEnvironmentId;
    const [environment] = environmentId ? await db.select().from(environments).where(eq(environments.id, environmentId)) : [];
    return environment;
  }

  return {
    async onReady(agent) {
      // studio.25 assembly: each step in its own try. Nothing calls onReady again for this ready state (the lifecycle
      // worker calls it once and ignores its error), so an error of one step must not skip the next ones.
      const failed = (step: string, error: unknown) => logger.error(
        { err: error, companyId: agent.companyId, agentId: agent.id, step }, "agent ready: a step failed, the next steps still run");
      try {
        await db.transaction(tx => promoteDeferredWorkIntents(tx, { companyId: agent.companyId, trigger: "pause_lifted" }));
      } catch (error) { failed("promote_deferred_work_intents", error); }
      try {
        await heartbeat.resumeQueuedRunsForAgent(agent.companyId, agent.id);
      } catch (error) { failed("resume_queued_runs", error); }
      // STUDIO-0028: wakes refused during the pause (not only people's
      // comments) reach the agent once, per task it still owns.
      try {
        await replayWakesMissedDuringPause(db, { companyId: agent.companyId, agentId: agent.id,
          wakeup: (agentId, opts) => heartbeat.wakeup(agentId, opts) });
      } catch (error) { failed("replay_wakes_missed_during_pause", error); }
      // STUDIO-0076: a task that waits on a declared wait starts once; its owner's wake can be lost to the pause.
      try {
        await heartbeat.wakeDeclaredWaitsAfterPause({ companyId: agent.companyId, agentId: agent.id });
      } catch (error) { failed("wake_declared_waits_after_pause", error); }
      // STUDIO-0074: when this ready state follows a pause, the runs that pause cut continue by themselves, through
      // the Retry of the person who asked to resume. Last, so that a person's message kept during the pause is
      // already back in the queue. A ready state that follows no pause (first setup) does nothing here.
      try {
        const lifted = pauseLiftedOf(agent.lifecycleOperation);
        if (lifted) await continueRunsCutByPause(db, { companyId: agent.companyId, agentId: agent.id, ...lifted,
          resumeTaskRetry: (companyId, requestId) => heartbeat.resumeTaskRetry(companyId, requestId) });
      } catch (error) { failed("continue_runs_cut_by_pause", error); }
    },
    async requiredPluginIds(agent) {
      const selected = agent.lifecycleRequiredPluginIds;
      const installed = await db.select().from(plugins).where(inArray(plugins.status, ["ready", "error", "installed", "upgrade_pending"]));
      const disabled = await db.select({ pluginId: pluginCompanySettings.pluginId }).from(pluginCompanySettings)
        .where(and(eq(pluginCompanySettings.companyId, agent.companyId), eq(pluginCompanySettings.enabled, false)));
      const candidates = installed.filter(plugin => !disabled.some(row => row.pluginId === plugin.id) &&
        plugin.manifestJson.agentLifecycle && plugin.manifestJson.capabilities.includes("agents.lifecycle.manage"));
      const environment = await resolveAgentEnvironment(agent);
      if (selected !== null) {
        const added = candidates.filter(plugin => pluginServesAgentEnvironment(plugin, environment) && !selected.includes(plugin.id));
        return [...selected, ...added.map(plugin => plugin.id)];
      }
      return candidates.filter(plugin => !pluginHasAgentEnvironments(plugin) || pluginServesAgentEnvironment(plugin, environment)).map(plugin => plugin.id);
    },
    async runPlugin(agent, pluginId) {
      const [plugin] = await db.select().from(plugins).where(eq(plugins.id, pluginId));
      const [settings] = await db.select().from(pluginCompanySettings).where(and(
        eq(pluginCompanySettings.pluginId, pluginId), eq(pluginCompanySettings.companyId, agent.companyId)));
      if (settings?.enabled === false || !plugin || plugin.status !== "ready" || !plugin.manifestJson.agentLifecycle || !plugin.manifestJson.capabilities.includes("agents.lifecycle.manage")) {
        throw Object.assign(new Error("A required lifecycle plugin is unavailable"), { code: "required_plugin_unavailable" });
      }
      const operationId = agent.lifecycleOperation!.id;
      const secrets = agentInstanceSecretService(db);
      const instanceSecrets = ["preparing", "resuming"].includes(agent.lifecycleState)
        ? await secrets.read({ companyId: agent.companyId, agentId: agent.id, pluginId }) : {};
      const environment = await resolveAgentEnvironment(agent);
      const environmentDriverKey = pluginServesAgentEnvironment(plugin, environment) && typeof environment?.config?.driverKey === "string"
        ? environment.config.driverKey : undefined;
      const request = { companyId: agent.companyId, agentId: agent.id, operationId, version: agent.lifecycleVersion, phase: agent.lifecycleState,
        ...(environmentDriverKey ? { environmentDriverKey } : {}), instanceSecrets };
      const result = await manager.call(plugin.id, "agentLifecycle", request, 30_000);
      if (!result || result.operationId !== operationId || result.version !== agent.lifecycleVersion || !["complete", "pending"].includes(result.status)) {
        throw Object.assign(new Error("Invalid lifecycle result"), { code: "invalid_lifecycle_result" });
      }
      if (result.instanceSecrets !== undefined) await secrets.apply(request, pluginId, result.instanceSecrets, agent.lifecycleOperation?.leaseOwner);
      return result.status;
    },
    async runHost(agent) {
      if (agent.lifecycleState === "verifying") return verify(agent);
      if (["pausing", "terminating", "cleaning_up"].includes(agent.lifecycleState)) {
        const ids = agent.lifecycleState === "pausing" ? [agent.id]
          : [agent.id, ...listInvalidOrgChainDescendantIds(agent.id,
            await db.select().from(agents).where(eq(agents.companyId, agent.companyId)))];
        const reason = agent.lifecycleHolds?.includes("company_archived")
          ? COMPANY_ARCHIVED_STOP_REASON : AGENT_LIFECYCLE_STOP_REASON;
        // Record what this pause stopped the runs for, so a budget resume
        // continues only the work its own budget stopped, never a manual pause.
        if (agent.lifecycleState === "pausing") {
          // The cause recorded when the pause started survives a resume that
          // already removed the holds before this Stop ran.
          const cause = agent.lifecycleOperation?.pauseCause;
          const pauseStop = sql`jsonb_build_object('pauseStop', jsonb_build_object(
            'holds', ${JSON.stringify(cause?.holds ?? agent.lifecycleHolds ?? [])}::jsonb,
            'companyPauseReason', ${cause ? sql`${cause.companyPauseReason}::text`
              : sql`(select ${companies.pauseReason} from ${companies} where ${companies.id} = ${agent.companyId})`}))`;
          await db.update(heartbeatRuns).set({
            resultJson: sql`coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) || ${pauseStop}`,
          }).where(and(eq(heartbeatRuns.companyId, agent.companyId), eq(heartbeatRuns.agentId, agent.id),
            or(inArray(heartbeatRuns.status, [...CANCELLABLE_HEARTBEAT_RUN_STATUSES]), pendingFailedNativeRetryCancellationCondition()),
            sql`not (coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) ? 'pauseStop')`));
        }
        // STUDIO-0043: a pause's stop proof accepts a cut ssh run (agent-execution-stop.ts).
        const blocker = await heartbeat.agentInvocationStopBlocker(ids, reason,
          { preservePauseDeferred: agent.lifecycleState === "pausing", pauseStop: agent.lifecycleState === "pausing",
            ...(agent.lifecycleOperation?.id ? { trigger: `lifecycle:${agent.lifecycleOperation.id}` } : {}) });
        if (blocker) return { pending: blocker };
        // STUDIO-0097: the pause concludes; a steered run it cut without a proof of its engine's stop is marked,
        // and said once on its task. The claimed agent carries the time this pause began: nothing is read for it.
        if (agent.lifecycleState === "pausing") await markEngineStopsUnprovenAtPause(db, agent, agent.pausedAt ?? null);
      }
      return "complete";
    },
  };
}
