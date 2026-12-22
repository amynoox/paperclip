// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QuestionForm } from "./QuestionForm";
import { BIG_DECISION_QUESTION_SET } from "./decision-card-fixture";

vi.mock("./TaskChatRichInput", () => ({
  TaskChatRichInput: ({ value, onChange, onSubmit }: { value: string; onChange(value: string): void; onSubmit(): void }) =>
    <textarea aria-label="Answer" value={value} onChange={event => onChange(event.target.value)} onKeyDown={event => { if (event.key === "Enter" && event.metaKey) onSubmit(); }} />,
}));
vi.mock("@/components/MarkdownBody", () => ({ MarkdownBody: ({ children }: { children: string }) => <div>{children}</div> }));

describe("QuestionForm big decision layout", () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => { localStorage.clear(); container = document.createElement("div"); document.body.append(container); root = createRoot(container); });
  afterEach(async () => { await act(async () => root.unmount()); container.remove(); localStorage.clear(); });

  it("reads the whole context in the page's scroll, with no scroll box of its own", async () => {
    await act(async () => root.render(<QuestionForm id="big" questionSet={BIG_DECISION_QUESTION_SET} onSubmit={vi.fn()} />));
    const context = container.querySelector('[role="region"][aria-label="Question context"]')!;
    expect(context.textContent).toContain("My advice");
    expect(context.className).not.toMatch(/max-h|overflow/);
    expect(context.hasAttribute("tabindex")).toBe(false);
    // Nothing in the form scrolls by itself (STUDIO-0133).
    expect(container.querySelectorAll('[class*="overflow-auto"], [class*="overflow-y-auto"], [class*="max-h-"]')).toHaveLength(0);
    // Outside a docked card the answer buttons stay in the flow.
    expect(container.querySelector('[data-testid="question-form-actions"]')?.className).not.toContain("sticky");
  });

  it("keeps the line breaks of a choice's description (STUDIO-0134)", async () => {
    await act(async () => root.render(<QuestionForm id="big" questionSet={BIG_DECISION_QUESTION_SET} onSubmit={vi.fn()} />));
    const option = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="radio"]'))
      .find(button => button.textContent?.includes("I have a problem"))!;
    const description = Array.from(option.querySelectorAll("span"))
      .find(span => !span.querySelector("span") && span.textContent?.includes("which PC blocks"))!;
    expect(description.textContent).toContain("what you see.\nI check");
    expect(description.className).toContain("whitespace-pre-line");
  });
});
