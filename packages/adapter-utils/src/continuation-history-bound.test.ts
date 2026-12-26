import { describe, expect, it } from "vitest";
import { boundContinuationHistory, MAX_CONTINUATION_HISTORY_CHARS } from "./continuation-history-bound.js";
import { selectPaperclipPromptSections } from "./server-utils.js";
import { CODEX_MAX_TURN_INPUT_CHARS, measureStartInput } from "./start-input-size.js";
import { createLongTaskContext } from "./test-fixtures/long-task-context.js";

const ids = (values: unknown[]) => values.map((value) => (value as { id: string }).id);

describe("bounded task history", () => {
  it("delivers a history under the limit whole", () => {
    const { executionContinuation } = createLongTaskContext({ comments: 40, commentChars: 1_200, results: 10, resultChars: 1_700 });
    const bounded = boundContinuationHistory(executionContinuation);
    expect(bounded.shortened).toBeNull();
    expect(bounded.messages).toBe(executionContinuation.messages);
    expect(bounded.interactionOutcomes).toBe(executionContinuation.interactionOutcomes);
  });

  it("keeps the newest entries and what people wrote, and gives older ones as a start only", () => {
    const { executionContinuation } = createLongTaskContext({ comments: 452, commentChars: 1_300, results: 129, resultChars: 1_650, userCommentIndexes: [3] });
    const bounded = boundContinuationHistory(executionContinuation);
    const messages = bounded.messages as Array<Record<string, unknown>>;
    expect(bounded.shortened!.messages).toBeGreaterThan(0);
    expect(bounded.shortened!.results).toBeGreaterThan(0);
    // Order and identity are untouched.
    const known = ids(executionContinuation.messages);
    expect(ids(messages)).toEqual(known.filter((id) => ids(messages).includes(id)));
    expect(messages.at(-1)!.body).toBe(executionContinuation.messages.at(-1)!.body);
    expect(messages.find(({ id }) => id === "comment-3")!.body).toBe(executionContinuation.messages[3]!.body);
    const oldest = messages.find(({ id }) => id !== "comment-3")!;
    expect(oldest).toMatchObject({ bodyShortened: true, authorType: "agent" });
    expect(oldest).not.toHaveProperty("body");
    expect(String(oldest.bodyStart).length).toBeLessThanOrEqual(161);
    expect(bounded.interactionOutcomes.at(-1)).toHaveProperty("result");
    expect(bounded.interactionOutcomes[0]).toMatchObject({ resultShortened: true, status: "answered" });
    expect(messages.length + bounded.shortened!.messagesNotListed).toBe(452);
  });

  it("stays within its limit however many entries there are, and at any limit", () => {
    const { executionContinuation } = createLongTaskContext({ comments: 6_000, commentChars: 900, results: 2_000, resultChars: 900 });
    for (const limit of [MAX_CONTINUATION_HISTORY_CHARS, 50_000, 0]) {
      const bounded = boundContinuationHistory(executionContinuation, limit);
      expect(JSON.stringify(bounded.messages).length + JSON.stringify(bounded.interactionOutcomes).length).toBeLessThanOrEqual(limit + 4);
      expect(bounded.shortened!.messagesNotListed).toBeGreaterThan(0);
    }
  });

  it("keeps the newest request when what people wrote is itself too long", () => {
    const { executionContinuation } = createLongTaskContext({ comments: 300, commentChars: 4_000, results: 0, resultChars: 0, userCommentIndexes: Array.from({ length: 300 }, (_v, i) => i) });
    const messages = boundContinuationHistory(executionContinuation).messages as Array<Record<string, unknown>>;
    expect(messages.at(-1)!.body).toBe(executionContinuation.messages.at(-1)!.body);
    expect(messages[0]).toMatchObject({ bodyShortened: true });
  });
});

describe("text of a start on a long task", () => {
  const context = createLongTaskContext({ comments: 452, commentChars: 1_300, results: 129, resultChars: 1_650 });

  it("fits the engine and says where the full text is", () => {
    const { wakePrompt } = selectPaperclipPromptSections(context, { resumedSession: false });
    expect(wakePrompt.length).toBeLessThan(MAX_CONTINUATION_HISTORY_CHARS + 20_000);
    expect(wakePrompt).toContain("GET /api/issues/issue-1/comments/{id}");
    expect(wakePrompt).toContain("GET /api/issues/issue-1/interactions");
    const short = selectPaperclipPromptSections(createLongTaskContext({ comments: 5, commentChars: 100, results: 1, resultChars: 50 }));
    expect(short.wakePrompt).not.toContain("The history of this task is long");
  });

  it("measures each component without quoting the text", () => {
    const size = measureStartInput(context, { resumedSession: false, instructionsChars: 117_544 });
    const { components } = size;
    expect(Object.values(components).reduce((sum, chars) => sum + chars, 0)).toBe(size.totalChars);
    expect(components.other).toBeGreaterThan(0);
    expect(size.totalChars).toBeLessThan(CODEX_MAX_TURN_INPUT_CHARS);
    expect(size.counts).toEqual({ comments: 452, interactionResults: 129, completedActions: 0 });
    expect(size.shortened!.messages).toBeGreaterThan(0);
    const whole = measureStartInput(context, { resumedSession: false, instructionsChars: 117_544, maxHistoryChars: Number.MAX_SAFE_INTEGER });
    expect(whole.shortened).toBeNull();
    expect(whole.totalChars).toBeGreaterThan(size.totalChars);
    expect(JSON.stringify(size)).not.toContain("Progress");
  });
});
