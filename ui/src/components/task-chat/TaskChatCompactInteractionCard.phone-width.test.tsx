// @vitest-environment jsdom
import { act, forwardRef, useImperativeHandle, type ForwardedRef } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { RequestConfirmationInteraction } from "@/lib/issue-thread-interactions";
import { pendingAskUserQuestionsInteraction, pendingRequestCheckboxConfirmationInteraction } from "@/fixtures/issueThreadInteractionFixtures";
import { ThemeProvider } from "@/context/ThemeContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import { TaskChatCompactInteractionCard } from "./TaskChatCompactInteractionCard";

// STUDIO-0113: these cases lived in TaskChatInteractionCard.test.tsx, which upstream removed. The pending card docked
// above the composer on a phone is the compact card, so they now render it directly.
vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => ({ enabled: false, loaded: true }),
}));
vi.mock("@/lib/router", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/router")>(),
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => <a href={to}>{children}</a>,
}));
vi.mock("@/components/MarkdownEditor", () => ({
  MarkdownEditor: forwardRef(function MockMarkdownEditor(
    { value, onChange, placeholder }: { value: string; onChange: (value: string) => void; placeholder?: string },
    ref: ForwardedRef<unknown>,
  ) {
    useImperativeHandle(ref, () => ({
      insertMarkdown: (markdown: string) => onChange(`${value}${markdown}`),
      focus: () => {},
    }));
    return (
      <textarea
        data-testid="mock-markdown-editor"
        value={value}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
      />
    );
  }),
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function createRequestConfirmation(
  overrides: Partial<RequestConfirmationInteraction> = {},
): RequestConfirmationInteraction {
  return {
    id: "confirmation-1",
    companyId: "company-1",
    issueId: "issue-1",
    kind: "request_confirmation",
    title: "Approve the plan",
    summary: "Review and approve the latest plan.",
    status: "pending",
    continuationPolicy: "wake_assignee",
    resolverPolicy: "anyone",
    requestedResolverPolicy: "anyone",
    effectiveResolverPolicy: "anyone",
    resolverPolicyProvenance: "inherited",
    effectiveResolverPolicySource: "requested",
    legacyResolverPolicyAliases: {
      requested: "board_or_agents",
      effective: "board_or_agents",
    },
    createdByAgentId: "agent-1",
    createdByUserId: null,
    resolvedByAgentId: null,
    resolvedByUserId: null,
    createdAt: new Date("2026-04-06T12:01:00.000Z"),
    updatedAt: new Date("2026-04-06T12:01:00.000Z"),
    resolvedAt: null,
    payload: {
      version: 1,
      prompt: "Approve the plan?",
    },
    result: null,
    ...overrides,
  };
}

describe("TaskChatCompactInteractionCard at phone widths", () => {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    client.clear();
  });

  const render = (node: React.ReactNode) => flushSync(() => {
    root.render(
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <ThemeProvider>{node}</ThemeProvider>
        </TooltipProvider>
      </QueryClientProvider>,
    );
  });

  // jsdom has no layout, so these pin the classes that keep a card answerable on a phone; the widths themselves are
  // measured in the Phone long decision and Phone long questions stories.
  const phoneSafeButton = (button: HTMLButtonElement | undefined) => {
    expect(button).not.toBeUndefined();
    for (const name of ["whitespace-normal", "h-auto", "max-w-full", "[overflow-wrap:anywhere]"]) {
      expect(button?.classList.contains(name)).toBe(true);
    }
  };
  const stackedRow = (row: Element | null | undefined) => {
    for (const name of ["flex-col", "items-stretch", "sm:flex-row", "sm:flex-wrap"]) {
      expect(row?.classList.contains(name)).toBe(true);
    }
  };

  it("keeps a long decision and its reject reason answerable on a phone", async () => {
    const acceptLabel = "Approve and publish candidate 9 to the line in service now";
    const rejectLabel = "Refuse and keep candidate 8 running on the line in service";
    const title = "Publish studio/lot-26-candidate-9-mobile-interaction-cards to the line in service";
    render(
      <TaskChatCompactInteractionCard
        interaction={createRequestConfirmation({
          title,
          payload: {
            version: 1,
            prompt: "**What happened**\n\nSee https://bench.example.test/reports/lot-26/candidate-9/a-very-long-path.html",
            acceptLabel,
            rejectLabel,
            rejectRequiresReason: true,
            target: { type: "custom", key: "release:candidate-9", label: "studio_lot_26_candidate_9_without_any_break" },
          },
        })}
        presentation="takeover"
        onAcceptInteraction={vi.fn()}
        onRejectInteraction={vi.fn()}
      />,
    );

    const heading = Array.from(container.querySelectorAll("strong")).find((node) => node.textContent === title);
    expect(heading?.classList.contains("truncate")).toBe(false);
    expect(heading?.classList.contains("[overflow-wrap:anywhere]")).toBe(true);
    const target = Array.from(container.querySelectorAll("span")).find((node) => node.textContent === "studio_lot_26_candidate_9_without_any_break");
    expect(target?.classList.contains("max-w-full")).toBe(true);
    expect(target?.classList.contains("[overflow-wrap:anywhere]")).toBe(true);

    const buttons = () => Array.from(container.querySelectorAll<HTMLButtonElement>("button"));
    const approve = buttons().find((button) => button.textContent === acceptLabel);
    const reject = buttons().find((button) => button.textContent === rejectLabel);
    phoneSafeButton(approve);
    phoneSafeButton(reject);
    stackedRow(approve?.parentElement);
    // The empty spacer of the row takes no line of its own when the buttons stack.
    expect(approve?.parentElement?.firstElementChild?.classList.contains("hidden")).toBe(true);

    await act(async () => reject?.click());
    expect(container.querySelector("textarea")).not.toBeNull();
    const back = buttons().find((button) => button.textContent === "Back");
    const confirmReject = buttons().find((button) => button.textContent === rejectLabel);
    phoneSafeButton(back);
    phoneSafeButton(confirmReject);
    stackedRow(back?.parentElement);
  });

  it("keeps long question options, Other and the send button inside a phone screen", async () => {
    const longLabel = "Publish now and keep studio_lot_26_candidate_8_previous_install_folder_for_the_rollback";
    const interaction = structuredClone(pendingAskUserQuestionsInteraction);
    interaction.payload.questions[0]!.options[0]!.label = longLabel;
    render(
      <TaskChatCompactInteractionCard
        interaction={interaction}
        presentation="takeover"
        onSubmitInteractionAnswers={vi.fn()}
      />,
    );

    const label = Array.from(container.querySelectorAll("span")).find((node) => node.childElementCount === 0 && node.textContent === longLabel);
    expect(label?.classList.contains("min-w-0")).toBe(true);
    expect(label?.classList.contains("[overflow-wrap:anywhere]")).toBe(true);
    const group = container.querySelector('[role="radiogroup"]');
    // Upstream's option list is grid-cols-1 (repeat(1, minmax(0, 1fr))): the same single shrinkable column.
    expect(group?.classList.contains("grid-cols-1")).toBe(true);

    const other = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="radio"]')).find((button) => button.textContent === "Other");
    await act(async () => other?.click());
    expect(other?.getAttribute("aria-checked")).toBe("true");
    expect(group?.contains(container.querySelector('[data-testid="mock-markdown-editor"]'))).toBe(true);

    const next = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent?.trim() === "Next");
    phoneSafeButton(next);
    stackedRow(next?.parentElement);
    expect(next?.parentElement?.classList.contains("sm:justify-end")).toBe(true);
    // No footer slot here: below sm the upstream footer's content-sized actions row, and ours inside it, take the
    // card's full width, so the stacked buttons are full width as before upstream wrapped them.
    expect(next?.parentElement?.classList.contains("w-full")).toBe(true);
    expect(next?.parentElement?.parentElement?.hasAttribute("data-decision-actions")).toBe(true);
    expect(container.querySelector("[data-decision-footer]")?.classList.contains("max-sm:[&>[data-decision-actions]]:w-full")).toBe(true);
  });

  it("keeps the line breaks of a checkbox choice description docked above the input (STUDIO-0134)", () => {
    const text = "Ship the Windows build first.\nThe Mac build follows tomorrow.";
    const base = pendingRequestCheckboxConfirmationInteraction;
    render(
      <TaskChatCompactInteractionCard
        interaction={{
          ...base,
          payload: { ...base.payload, options: base.payload.options.map((option, index) => index === 0 ? { ...option, description: text } : option) },
        }}
        presentation="takeover"
        onAcceptInteraction={vi.fn()}
        onRejectInteraction={vi.fn()}
      />,
    );
    const description = Array.from(container.querySelectorAll("span")).find((node) => node.childElementCount === 0 && node.textContent === text);
    expect(description).toBeTruthy();
    expect(description!.classList.contains("whitespace-pre-line")).toBe(true);
  });
});
