// STUDIO-0126: a role woken on a task it is NOT assigned to, to answer a card or to unblock that task, runs without
// that task's execution workspace.
//
// Production, 30 Nov 2026, 19:21:38 UTC: the server's own manager card of an unanswered question ("No answer: …",
// recovery/unanswered-agent-question.ts) woke the CEO on TR-3487, a task of the Quality Manager set to
// isolated_workspace. The CEO's run e3f1aa87 resolved the TASK's workspace (isolated_workspace, git_worktree) from a
// base workspace that is not a git checkout, failed `workspace_validation_failed` before any engine started, and the
// CEO itself went to status `error`. The blocker-attention wakes (recovery/blocker-attention-wakes.ts, rules 2 and 3:
// the manager or the CEO, woken on the BLOCKED task of another role) carry the same risk.
//
// Such a responder answers its card or posts its decision; it does not execute the task. Its run is given the role's
// own default workspace (`agent_default`: its configured cwd, else its agent home) and none of the task's workspace
// bindings: no execution workspace to reuse, no project workspace, no task workspace settings or selection, and the
// task is never re-bound to the responder's workspace. The task's assignee, and any other run on the task, are
// unchanged.
//
// Recognised from the server's own state, the same way dispatch recognises them:
//   - a card wake (`interaction_pending` in the run context, which the card's first wake, its relaunch, its
//     redelivery and the manager card all carry): verifyNonAssigneeAddresseeInteractionWake, the card still pending,
//     addressed to the run's agent, on the run's task, and the agent is not the task's assignee;
//   - a blocker-attention wake: the run's wake request has the reason `blocker_attention`, was requested by the
//     system for this agent, the run context carries its `blockerAttentionWake` record for this task, and the agent is
//     not the task's assignee.
import { and, eq } from "drizzle-orm";
import { agentWakeupRequests, type Db } from "@paperclipai/db";
import { verifyNonAssigneeAddresseeInteractionWake } from "../../modules/run-dispatch/index.js";

/** recovery/blocker-attention-wakes.ts BLOCKER_ATTENTION_WAKE_REASON (not imported: that module pulls the issue service). */
const BLOCKER_ATTENTION_WAKE_REASON = "blocker_attention";

export type ResponderWakeKind = "card" | "blocker_attention";

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

/**
 * Why this run is a responder's run on a task it is not assigned to (see the header), or null: the run then keeps
 * the task's workspace as before.
 */
export async function readResponderWakeWithoutTaskWorkspace(db: Db, input: {
  companyId: string;
  issueId: string | null;
  agentId: string;
  assigneeAgentId: string | null;
  wakeupRequestId: string | null;
  contextSnapshot: Record<string, unknown>;
}): Promise<ResponderWakeKind | null> {
  if (!input.issueId || input.assigneeAgentId === input.agentId) return null;
  if (await verifyNonAssigneeAddresseeInteractionWake(db, { companyId: input.companyId, issueId: input.issueId,
    agentId: input.agentId, contextSnapshot: input.contextSnapshot })) return "card";
  const record = input.contextSnapshot.blockerAttentionWake;
  if (!input.wakeupRequestId || !record || typeof record !== "object" || Array.isArray(record)) return null;
  const targetIssueId = readNonEmptyString(input.contextSnapshot.issueId) ?? readNonEmptyString(input.contextSnapshot.taskId);
  if (targetIssueId !== input.issueId) return null;
  const [wake] = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.id, input.wakeupRequestId),
    eq(agentWakeupRequests.companyId, input.companyId),
    eq(agentWakeupRequests.agentId, input.agentId),
    eq(agentWakeupRequests.reason, BLOCKER_ATTENTION_WAKE_REASON),
    eq(agentWakeupRequests.requestedByActorType, "system"),
  )).limit(1);
  return wake ? "blocker_attention" : null;
}

