import { isDeepStrictEqual } from "node:util";
import { and, eq, gt, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { agents, heartbeatRuns, type Db } from "@paperclipai/db";
import type { AiLimitBlock } from "@paperclipai/shared";
import { logger } from "../../middleware/logger.js";
import { parseObject } from "../../adapters/utils.js";
import { AI_CONNECTION_POOL_WAIT_RETRY_REASON } from "../../modules/run-dispatch/index.js";
import { agentFollowsChain, aiFallbackLimitBlock, isAiFallbackLimitStop, planAiFallback, type AiFallbackPlan } from "../ai-fallback-chain.js";
import {
  accountReadDueAt, AI_FALLBACK_USAGE_TTL_MS, forgetAccountUsage, HELD_ACCOUNT_READ_EVERY_MS, readAccountUsageForPlan,
} from "../ai-fallback-usage.js";
import { registerDeadlineWork } from "../deadline-work.js";
import type { createDeliveryWorkCoordinator } from "../delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "../delivery-work-notifications.js";
import { readHeldAccountFact } from "../held-account-notifications.js";
import type { UnansweredQuestionWake } from "../recovery/unanswered-agent-question.js";
import { HELD_CARDS_PER_PASS, heldCards, heldCardSendableAt, sendHeldCard, type HeldCard } from "./held-cards.js";
import { releaseProviderLimitWaits } from "./provider-limit-wait.js";

/**
 * STUDIO-0204: the work of a role whose AI fallback chain is out of allowance
 * waits for a time the provider announced hours or days before. The role may be
 * usable long before: an account was added, signed in again, opened to it, made
 * the default, or has usage or credits again. One pass, woken by every such
 * change and on a schedule while work is held, reads the accounts that are due
 * (once each for all roles, outside any transaction), judges each role with the
 * plan its next run would follow, and releases its retries only if a step can
 * be used. Otherwise the retries do not move. STUDIO-0205: the cards that wait
 * for such a role on another role's task are judged with them (held-cards.ts).
 *
 * A role without a chain, and the pools of a router, keep their own rules.
 */

type Agent = typeof agents.$inferSelect;
type Run = typeof heartbeatRuns.$inferSelect;
type Wait = Pick<Run, "id" | "status" | "errorCode" | "error" | "resultJson">;
type Held = { run: Pick<Run, "id" | "contextSnapshot" | "responsibleUserId">; agent: Agent; wait: Wait };

/** The pass and the start of a run judge the same way; were they ever to differ, a retry is not released twice in this time. */
const RELEASE_AGAIN_MS = AI_FALLBACK_USAGE_TTL_MS;
const RELEASE_REASON = "ai_account_available";
const RETRY_MS = 60_000;
const COALESCE_MS = 1_000;

/** The chain began this wait: every step was full, or the run stopped on a limit and its retry was scheduled straight away. */
function chainBegan(wait: Wait): boolean {
  if (wait.status === "failed") return isAiFallbackLimitStop(wait);
  return wait.errorCode === "provider_limit_wait"
    && parseObject(parseObject(wait.resultJson).providerLimitWait).aiFallbackChainFull === true;
}

/**
 * Also a wait for one account: it began before the chain was in use, or while
 * the role was on settings the chain did not know. On an account of the server
 * it is judged each time; on a host's own sign-in, which the chain does not
 * choose, once.
 */
function chainDecides(wait: Wait, contextSnapshot: unknown): boolean {
  if (chainBegan(wait)) return true;
  const limit = parseObject(parseObject(wait.resultJson).providerLimitWait);
  return wait.errorCode === "provider_limit_wait" && limit.quotaScope === undefined
    && (typeof limit.grantId === "string" || parseObject(contextSnapshot).providerLimitRecheck === undefined);
}

/**
 * The last step is the last resort: new work starts on it even when it reads
 * full, as long as no run stopped there. Held work does not try it: with no
 * credits left it would stop at once and be held again.
 */
function forHeldWork(plan: AiFallbackPlan | null): AiFallbackPlan | null {
  const last = plan ? plan.chain.steps.length - 1 : -1;
  const usage = plan?.usageState[last];
  if (!plan || plan.target !== last || usage?.state !== "no_credits" || usage.source !== "usage_read" || !usage.until) return plan;
  const until = new Date(usage.until);
  return { ...plan, target: null, blockedUntil: plan.blockedUntil.map((value, index) => index === last ? until : value) };
}

const STOPPED_AGENT = new Set(["paused", "terminated", "pending_approval"]);

async function heldWork(db: Db, now: Date): Promise<Held[]> {
  const wait = alias(heartbeatRuns, "held_account_wait_run");
  const rows = await db.select({
    run: { id: heartbeatRuns.id, contextSnapshot: heartbeatRuns.contextSnapshot, responsibleUserId: heartbeatRuns.responsibleUserId },
    agent: agents,
    wait: { id: wait.id, status: wait.status, errorCode: wait.errorCode, error: wait.error, resultJson: wait.resultJson },
  }).from(heartbeatRuns)
    .innerJoin(agents, and(eq(agents.id, heartbeatRuns.agentId), eq(agents.companyId, heartbeatRuns.companyId)))
    .innerJoin(wait, and(eq(wait.id, heartbeatRuns.retryOfRunId), eq(wait.companyId, heartbeatRuns.companyId)))
    .where(and(
      eq(heartbeatRuns.status, "scheduled_retry"),
      eq(heartbeatRuns.scheduledRetryReason, AI_CONNECTION_POOL_WAIT_RETRY_REASON),
      gt(heartbeatRuns.scheduledRetryAt, now),
      or(eq(wait.errorCode, "provider_limit_wait"), eq(wait.status, "failed")),
    ));
  return rows.filter(({ run, agent, wait }) => agentFollowsChain(agent) && chainDecides(wait, run.contextSnapshot));
}

/** When a retry this pass released a moment ago, and that was held again, may be released once more; 0 when at once. */
function releasableAt({ run, wait }: Held): number {
  const last = parseObject(parseObject(run.contextSnapshot).providerLimitRecheck);
  const at = last.reason === RELEASE_REASON && typeof last.requestedAt === "string" ? Date.parse(last.requestedAt) : Number.NaN;
  return Number.isFinite(at) ? at + (chainBegan(wait) ? RELEASE_AGAIN_MS : HELD_ACCOUNT_READ_EVERY_MS) : 0;
}

/** Reads the accounts of the plan that are due. True when one was read: the plan is then to be made again. */
async function readDueAccounts(db: Db, companyId: string, plan: AiFallbackPlan): Promise<boolean> {
  const due = new Map(plan.accounts.flatMap(account => account && accountReadDueAt({ companyId, ...account }) <= Date.now()
    ? [[`${account.connectionId}:${account.grantId}`, account] as const] : []));
  await Promise.all([...due.values()].map(account => readAccountUsageForPlan(db, { companyId, ...account })));
  return due.size > 0;
}

/** The block shown with a held retry follows what is known; nothing else of the retry changes. */
async function refreshBlock(db: Db, held: Held[], block: AiLimitBlock | null) {
  for (const { run, wait } of held) {
    if (!chainBegan(wait)) continue;
    if (isDeepStrictEqual(parseObject(run.contextSnapshot).aiLimitBlock ?? null, block)) continue;
    await db.update(heartbeatRuns)
      .set({ contextSnapshot: sql`coalesce(${heartbeatRuns.contextSnapshot}, '{}'::jsonb) || ${JSON.stringify({ aiLimitBlock: block })}::jsonb` })
      .where(and(eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.status, "scheduled_retry")));
  }
}

/** One pass. Returns the retries it released, and when to look again: null when nothing is held. `wake` sends the held cards. */
export async function recheckHeldAccounts(db: Db, options: { signal?: AbortSignal; wake?: UnansweredQuestionWake } = {}): Promise<{ released: string[]; nextAt: number | null }> {
  const { wake } = options;
  const groups = new Map<string, { agent: Agent; responsibleUserId: string | null; held: Held[]; cards: HeldCard[] }>();
  const groupOf = ({ agent, run }: Held | HeldCard) => {
    const key = `${agent.id}:${run.responsibleUserId ?? ""}`;
    const group = groups.get(key) ?? { agent, responsibleUserId: run.responsibleUserId, held: [], cards: [] };
    groups.set(key, group);
    return group;
  };
  for (const held of await heldWork(db, new Date())) groupOf(held).held.push(held);
  if (wake) for (const card of await heldCards(db, new Date())) groupOf(card).cards.push(card);
  const released: string[] = [];
  let nextAt: number | null = null;
  const lookAt = (at: number) => { nextAt = Math.min(nextAt ?? Number.POSITIVE_INFINITY, at); };
  for (const { agent, responsibleUserId, held, cards } of groups.values()) {
    if (options.signal?.aborted) break;
    // A change nobody announced, such as a role that takes work again, is seen at the latest then.
    lookAt(Date.now() + HELD_ACCOUNT_READ_EVERY_MS);
    // Nothing is read or released for a role that starts no work.
    if (STOPPED_AGENT.has(agent.status)) continue;
    try {
      const judge = async () => forHeldWork(await planAiFallback(db, agent, new Date(), { readUsage: "last_known", responsibleUserId }));
      let plan = await judge();
      if (plan && await readDueAccounts(db, agent.companyId, plan)) plan = await judge();
      // No plan: settings changed by hand left the chain. The usual wait, for the account the role has, decides from here.
      if (!plan || plan.target !== null) {
        const decided = plan ? held : held.filter(({ wait }) => chainBegan(wait));
        const free = decided.filter(one => releasableAt(one) <= Date.now());
        for (const one of decided) if (releasableAt(one) > Date.now()) lookAt(releasableAt(one));
        released.push(...await releaseProviderLimitWaits(db, { companyId: agent.companyId, reason: RELEASE_REASON, runIds: free.map(({ run }) => run.id) }));
        let sent = 0;
        for (const card of cards) {
          const at = heldCardSendableAt(card, plan !== null, Date.now());
          if (at > Date.now()) lookAt(at);
          else if (sent === HELD_CARDS_PER_PASS) lookAt(Date.now() + AI_FALLBACK_USAGE_TTL_MS);
          else if (await sendHeldCard(db, wake!, card, new Date()).catch((err: unknown) => {
            // One card never keeps the others of its role waiting.
            logger.warn({ err, agentId: agent.id, interactionId: card.card.id }, "could not send a held question again");
            return false;
          })) sent += 1;
          else lookAt(Date.now() + HELD_ACCOUNT_READ_EVERY_MS);
        }
        continue;
      }
      for (const account of plan.accounts) if (account) lookAt(accountReadDueAt({ companyId: agent.companyId, ...account }));
      await refreshBlock(db, held, await aiFallbackLimitBlock(db, agent, plan));
    } catch (err) {
      // One role never keeps the others waiting; the next pass judges it again.
      logger.warn({ err, agentId: agent.id }, "could not judge the held work of an agent again");
      lookAt(Date.now() + RETRY_MS);
    }
  }
  return { released, nextAt };
}

/** Runs the pass when an account changes, when work is newly held, and when an account is due to be read. */
export function registerHeldAccountRecheckWork(db: Db, coordinator: Pick<ReturnType<typeof createDeliveryWorkCoordinator>, "register">,
  canRun: () => boolean, wake: UnansweredQuestionWake) {
  let nextAt: number | null = null;
  return registerDeadlineWork(coordinator, DELIVERY_QUEUES.heldAccountRecheck, {
    retryMs: RETRY_MS,
    notificationCoalesceMs: COALESCE_MS,
    canRun,
    onSettled: (hints) => {
      for (const hint of hints ?? []) {
        const fact = readHeldAccountFact(hint);
        if (fact?.connectionId) forgetAccountUsage(fact.companyId, fact.connectionId);
      }
    },
    run: async (signal) => { ({ nextAt } = await recheckHeldAccounts(db, { signal, wake })); },
    next: async () => nextAt,
  });
}

/**
 * For a person who asks to retry now: what still holds this retry, or null when
 * the chain has a usable step or does not decide the wait. The accounts are
 * read when their last read is not fresh; the retry is not touched.
 */
export async function standingAiLimit(db: Db, run: Pick<Run, "companyId" | "agentId" | "retryOfRunId" | "contextSnapshot" | "responsibleUserId">): Promise<AiLimitBlock | null> {
  if (!run.retryOfRunId) return null;
  const [row] = await db.select({
    agent: agents,
    wait: { id: heartbeatRuns.id, status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode, error: heartbeatRuns.error, resultJson: heartbeatRuns.resultJson },
  }).from(heartbeatRuns).innerJoin(agents, eq(agents.id, heartbeatRuns.agentId))
    .where(and(eq(heartbeatRuns.companyId, run.companyId), eq(heartbeatRuns.id, run.retryOfRunId), eq(heartbeatRuns.agentId, run.agentId))).limit(1);
  // Only a wait the chain itself began: one for a single account may be about a sign-in the chain does not know.
  if (!row || !agentFollowsChain(row.agent) || !chainBegan(row.wait)) return null;
  const plan = forHeldWork(await planAiFallback(db, row.agent, new Date(), { responsibleUserId: run.responsibleUserId }));
  return plan ? aiFallbackLimitBlock(db, row.agent, plan) : null;
}
