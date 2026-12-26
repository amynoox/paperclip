import type { ExecutionContinuationEnvelope } from "@paperclipai/shared";
import { withoutModelHiddenRunIds } from "./model-facing-history.js";

/**
 * Longest encoded task history one start may carry, in characters. A task that
 * stays under it is delivered whole. The rest of the text of a start (role
 * instructions, task brief, hand-over) comes on top, and an engine may refuse
 * a text over its own limit: Codex takes 1,048,576 characters.
 */
export const MAX_CONTINUATION_HISTORY_CHARS = 400_000;
/** Share of the budget that recorded results may take when both parts are long. */
const EVIDENCE_SHARE = 0.3;
/** Share of a part's budget spent on one-line references to its older entries. */
const REFERENCE_SHARE = 0.25;
const EXCERPT_CHARS = 160;

type Envelope = ExecutionContinuationEnvelope;
/** A message whose body is printed elsewhere in the same text comes without it. */
type HistoryMessage = Omit<Envelope["messages"][number], "body"> & { body?: string };

/** The text form of continuation data, before its Markdown fence. */
export function encodeContinuationData(data: unknown): string {
  return (JSON.stringify(withoutModelHiddenRunIds(data), (_key, value) =>
    typeof value === "string" ? value.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "") : value,
  ) ?? "").replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
}

const encodedChars = (value: unknown) => encodeContinuationData(value).length + 1;

const excerpt = (text: string) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > EXCERPT_CHARS ? `${line.slice(0, EXCERPT_CHARS)}…` : line;
};

/**
 * Keep the newest entries whole, turn the older ones into references, and count
 * the oldest ones that not even a reference fits. The order never changes.
 */
function boundEntries<T>(entries: T[], budget: number, options: {
  reference: (entry: T) => unknown;
  /** Kept whole before any other entry: what a person wrote. */
  first?: (entry: T) => boolean;
}): { entries: unknown[]; shortened: number; left: number } {
  const whole = entries.map(encodedChars);
  if (whole.reduce((sum, chars) => sum + chars, 0) <= budget) return { entries, shortened: 0, left: 0 };
  const references = entries.map(options.reference);
  // An entry shorter than its own reference stays as it is.
  const short = references.map((reference, index) => Math.min(encodedChars(reference), whole[index]!));
  const newestFirst = entries.map((_entry, index) => index).reverse();
  const order = options.first
    ? [...newestFirst.filter((index) => options.first!(entries[index]!)), ...newestFirst.filter((index) => !options.first!(entries[index]!))]
    : newestFirst;
  const state = new Map<number, "whole" | "reference">();
  let used = 0;
  const wholeBudget = Math.floor(budget * (1 - REFERENCE_SHARE));
  for (const index of order) {
    if (used + whole[index]! > wholeBudget) {
      // The newest entries are one block: an older one never replaces a newer one that is too long.
      if (options.first?.(entries[index]!)) continue;
      break;
    }
    used += whole[index]!;
    state.set(index, "whole");
  }
  for (const index of order) {
    if (state.has(index)) continue;
    if (used + short[index]! > budget) continue;
    used += short[index]!;
    state.set(index, short[index] === whole[index] ? "whole" : "reference");
  }
  const kept = entries.flatMap((entry, index) => state.get(index) === "whole" ? [entry]
    : state.has(index) ? [references[index]] : []);
  return {
    entries: kept,
    shortened: [...state.values()].filter((value) => value === "reference").length,
    left: entries.length - kept.length,
  };
}

export interface BoundedContinuation {
  messages: unknown[];
  interactionOutcomes: unknown[];
  completedActions: unknown[] | undefined;
  /** Null when everything was delivered whole. */
  shortened: { messages: number; messagesNotListed: number; results: number; resultsNotListed: number } | null;
}

export function boundContinuationHistory(
  continuation: Pick<Envelope, "interactionOutcomes" | "completedActions" | "originCommentIds"> & { messages: HistoryMessage[] },
  maxChars: number = MAX_CONTINUATION_HISTORY_CHARS,
): BoundedContinuation {
  const { messages, interactionOutcomes, completedActions } = continuation;
  const chars = (values: unknown[] | undefined) => (values ?? []).reduce<number>((sum, value) => sum + encodedChars(value), 0);
  const messageChars = chars(messages);
  const evidenceChars = chars(interactionOutcomes) + chars(completedActions);
  if (messageChars + evidenceChars <= maxChars) return { messages, interactionOutcomes, completedActions, shortened: null };
  // Room that one part does not need goes to the other.
  const evidenceBudget = Math.max(Math.floor(maxChars * EVIDENCE_SHARE), maxChars - messageChars);
  const origins = new Set(continuation.originCommentIds);
  const boundedEvidence = boundEntries(interactionOutcomes ?? [], Math.max(0, evidenceBudget - chars(completedActions)), {
    reference: ({ result, ...entry }) => ({ ...entry, resultShortened: true, resultStart: excerpt(JSON.stringify(result) ?? "") }),
  });
  const boundedActions = boundEntries(completedActions ?? [], evidenceBudget, {
    reference: ({ result: _result, ...entry }) => ({ ...entry, resultShortened: true }),
  });
  const messageBudget = Math.max(0, maxChars - chars(boundedEvidence.entries) - chars(boundedActions.entries));
  const boundedMessages = boundEntries<HistoryMessage>(messages, messageBudget, {
    first: (message) => origins.has(message.id) || message.authorType === "user" && !message.createdByRunId,
    reference: ({ body, ...message }) => body === undefined ? message
      : { id: message.id, authorType: message.authorType, createdAt: message.createdAt, sourceTrust: message.sourceTrust, bodyShortened: true, bodyStart: excerpt(body) },
  });
  return {
    messages: boundedMessages.entries,
    interactionOutcomes: boundedEvidence.entries,
    completedActions: completedActions ? boundedActions.entries : completedActions,
    shortened: {
      messages: boundedMessages.shortened,
      messagesNotListed: boundedMessages.left,
      results: boundedEvidence.shortened + boundedActions.shortened,
      resultsNotListed: boundedEvidence.left + boundedActions.left,
    },
  };
}
