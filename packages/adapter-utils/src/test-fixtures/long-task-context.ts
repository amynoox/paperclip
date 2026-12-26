import type { ExecutionContinuationEnvelope } from "@paperclipai/shared";

/** A run context whose task has a long history, made of filler text. */
export function createLongTaskContext(input: {
  comments: number;
  commentChars: number;
  results: number;
  resultChars: number;
  userCommentIndexes?: number[];
}) {
  const people = new Set(input.userCommentIndexes ?? []);
  const text = (label: string, chars: number) => `${label} "quoted" <tag>\n`.repeat(Math.ceil(chars / (label.length + 16))).slice(0, chars);
  const at = (index: number) => new Date(Date.UTC(2026, 0, 1) + index * 60_000).toISOString();
  const executionContinuation: ExecutionContinuationEnvelope = {
    version: 1,
    companyId: "company-1",
    issueId: "issue-1",
    trigger: { reason: "issue_assigned", interactionId: null, sourceRunId: null },
    originCommentIds: [],
    objective: "Finish the long task.",
    messages: Array.from({ length: input.comments }, (_value, index) => ({
      id: `comment-${index}`,
      authorType: people.has(index) ? "user" : "agent",
      authorId: people.has(index) ? "user-1" : "agent-1",
      createdByRunId: people.has(index) ? null : `run-${index}`,
      body: text(`Progress ${index}`, input.commentChars),
      createdAt: at(index),
      updatedAt: at(index),
      deleted: false,
      sourceTrust: null,
    })),
    interactionOutcomes: Array.from({ length: input.results }, (_value, index) => ({
      id: `interaction-${index}`,
      kind: "ask_user_questions",
      status: "answered",
      result: { summaryMarkdown: text(`Answer ${index}`, input.resultChars) },
    })),
    completedWork: null,
    completedActions: [],
    unresolvedInteractionIds: [],
    coverage: { kind: "full_task_history", throughCommentId: `comment-${input.comments - 1}`, summaryThroughCommentId: null },
  };
  return {
    paperclipTaskMarkdownAssignment: "## Long task\n\nFinish the long task.",
    executionContinuation,
    paperclipWake: {
      reason: "issue_assigned",
      issue: { id: "issue-1", identifier: "PAP-1", title: "Long task", description: "Finish the long task.", status: "in_progress", workMode: "standard" },
      comments: [],
      commentWindow: { requestedCount: 0, includedCount: 0, missingCount: 0 },
      fallbackFetchNeeded: false,
      executionContinuation,
    },
  };
}
