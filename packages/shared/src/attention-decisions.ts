import type { AttentionItem } from "./types/attention.js";

/**
 * STUDIO-0136: the one definition of "a decision that waits for the person
 * reading the feed". The server counts the feed with it (`decisionCount`, the
 * Inbox badge on the left bar and on the section rail) and the Inbox page lists
 * its decisions with it, so the badge and the list cannot drift.
 *
 * Observed on 3 Dec 2026: the Inbox badge showed 6 while the page showed 2
 * decision cards. The badge was `totalCount`, every row of the feed, and the
 * feed can also carry rows that are not the reader's decisions: a task in
 * review whose card is already in the feed, a blocked task whose blocker waits
 * on a card, failed runs, agent error and budget alerts, recovery actions, and
 * cards addressed to an agent that cannot run.
 *
 * A row is a decision for the reader when the reader answers it:
 *  - a pending approval, an open decision, a join request;
 *  - a pending card addressed to the reader or to nobody (the server has
 *    already left out cards addressed to another person);
 *  - a review with no one left to carry it (stalled), answered in the row.
 * Not a decision for the reader: a card addressed to an agent (it shows only
 * while that agent cannot run, and waits for the agent), a card the task's card
 * list does not serve as pending (its task is closed, or a stored card of the
 * task no longer reads), a review the feed
 * echoes for a card or an approval it already lists, blocker, failed-run,
 * budget, agent-error and recovery rows.
 */
export function isAttentionDecisionForViewer(
  item: Pick<AttentionItem, "sourceKind" | "inlineResolvable"> & {
    resolverAudience?: { addresseeAgentId?: string | null } | null;
    notAnswerableReason?: AttentionItem["notAnswerableReason"];
  },
): boolean {
  switch (item.sourceKind) {
    case "approval":
    case "decision":
    case "join_request":
      return true;
    case "issue_thread_interaction":
      // Bench of 3 Dec 2026: twelve pending cards of 14-15 Nov on open tasks read "This decision
      // is no longer available" and one read "Question expired when the issue closed"; they ask
      // no gesture of the reader, so they are not counted (notAnswerableReason, set by the server).
      return !item.resolverAudience?.addresseeAgentId && !item.notAnswerableReason;
    case "review":
      return item.inlineResolvable === true;
    default:
      return false;
  }
}
