import type { ExecutionContinuationEnvelope } from "@paperclipai/shared";
import { boundContinuationHistory, encodeContinuationData, MAX_CONTINUATION_HISTORY_CHARS, type BoundedContinuation } from "./continuation-history-bound.js";
import { joinPromptSections, selectInitialCommunicationGuidance, selectPaperclipPromptSections } from "./server-utils.js";

/** The Codex app-server refuses a turn whose text is longer (MAX_USER_INPUT_TEXT_CHARS). */
export const CODEX_MAX_TURN_INPUT_CHARS = 1_048_576;

/** Character counts only. Nothing here quotes the text they come from. */
export interface StartInputSize {
  totalChars: number;
  components: {
    instructions: number;
    comments: number;
    interactionResults: number;
    completedActions: number;
    taskText: number;
    guidanceAndHandoff: number;
    other: number;
  };
  counts: { comments: number; interactionResults: number; completedActions: number };
  shortened: BoundedContinuation["shortened"];
}

const encoded = (value: unknown) => value === undefined ? 0 : encodeContinuationData(value).length;

/**
 * Size, by component, of the text a start sends to its engine for this run
 * context. It renders the same sections as the engines' own start, so the
 * numbers follow the code that is running.
 */
export function measureStartInput(
  context: Record<string, unknown>,
  options: { resumedSession: boolean; instructionsChars: number; maxHistoryChars?: number },
): StartInputSize {
  const { resumedSession, maxHistoryChars = MAX_CONTINUATION_HISTORY_CHARS } = options;
  const sections = selectPaperclipPromptSections(context, { resumedSession, includeCommunicationGuidance: false, maxHistoryChars });
  const guidance = selectInitialCommunicationGuidance(context, { resumedSession });
  // A resumed session already holds its instructions.
  const instructions = resumedSession ? 0 : options.instructionsChars;
  const wake = context.paperclipWake as { executionContinuation?: ExecutionContinuationEnvelope | null } | null | undefined;
  const continuation = wake?.executionContinuation ?? null;
  const messages = continuation
    ? resumedSession && continuation.resumeDelta ? continuation.resumeDelta.messages : continuation.messages
    : [];
  const bounded = continuation ? boundContinuationHistory({ ...continuation, messages }, maxHistoryChars) : null;
  const comments = bounded ? encoded(bounded.messages) : 0;
  const interactionResults = bounded ? encoded(bounded.interactionOutcomes) : 0;
  const completedActions = bounded ? encoded(bounded.completedActions) : 0;
  const text = joinPromptSections([guidance, sections.wakePrompt, sections.taskContextNote]).length;
  return {
    totalChars: text + instructions,
    components: {
      instructions,
      comments,
      interactionResults,
      completedActions,
      taskText: sections.taskContextNote.length,
      guidanceAndHandoff: guidance.length,
      other: text - comments - interactionResults - completedActions - sections.taskContextNote.length - guidance.length,
    },
    counts: {
      comments: messages.length,
      interactionResults: continuation?.interactionOutcomes?.length ?? 0,
      completedActions: continuation?.completedActions?.length ?? 0,
    },
    shortened: bounded?.shortened ?? null,
  };
}
