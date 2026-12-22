// @vitest-environment jsdom

import { act, forwardRef, useImperativeHandle } from "react";
import type { ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BoardChat } from "./BoardChat";

/**
 * The board chat page on a phone (STUDIO-0148): the app shell scrolls the
 * document there, so the thread is laid out in page flow with a sticky composer
 * instead of the desktop bounded layout. The official staged intro tests of this
 * file were removed upstream (#22679); only the phone and desktop layout cases
 * stay, with the harness they need.
 */

const mockAgentsApi = vi.hoisted(() => ({ list: vi.fn() }));
const mockGoalsApi = vi.hoisted(() => ({ list: vi.fn() }));
const mockIssuesApi = vi.hoisted(() => ({
  // The page finds the board task in the compact task index (official #21413).
  listCompact: vi.fn(),
  listComments: vi.fn(),
  listFeedbackVotes: vi.fn(),
}));
const mockDialogState = vi.hoisted(() => ({ onboardingOpen: false }));
const mockSidebar = vi.hoisted(() => ({ isMobile: false }));

vi.mock("../api/agents", () => ({ agentsApi: mockAgentsApi }));
vi.mock("../api/goals", () => ({ goalsApi: mockGoalsApi }));
vi.mock("../api/issues", () => ({ issuesApi: mockIssuesApi }));

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", name: "Acme Robotics", issuePrefix: "PAP" },
  }),
}));

vi.mock("../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));

vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => ({ isMobile: mockSidebar.isMobile }),
}));

vi.mock("../context/DialogContext", () => ({
  useDialogState: () => ({ onboardingOpen: mockDialogState.onboardingOpen }),
}));

// Heavy children that are irrelevant to the staged intro.
vi.mock("../components/ActivityFeed", () => ({
  ActivityFeed: () => <div data-testid="activity-feed" />,
}));
vi.mock("../components/MarkdownBody", () => ({
  MarkdownBody: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../components/ChatComposer", () => ({
  ChatComposer: forwardRef((_props, ref) => {
    useImperativeHandle(ref, () => ({ focus: vi.fn() }));
    return <div data-testid="chat-composer" />;
  }),
}));
vi.mock("../components/AgentBubbleActionRow", () => ({
  AgentBubbleActionRow: () => null,
  agentBubbleDateLabel: () => "",
}));
vi.mock("../components/AgentIconPicker", () => ({
  AgentIcon: () => null,
}));
vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipContent: () => null,
}));
vi.mock("@/components/ui/sheet", () => ({
  Sheet: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SheetTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  SheetContent: () => null,
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const CEO_AGENT = {
  id: "agent-ceo",
  name: "Alex",
  role: "ceo",
  status: "active",
  icon: null,
};
const BOARD_ISSUE = { id: "issue-board", title: "Board Operations", status: "in_progress" };
const USER_COMMENT = {
  id: "comment-user-1",
  body: "Hi Alex!",
  authorAgentId: null,
  authorUserId: "user-1",
  createdAt: "2026-06-10T00:00:00.000Z",
};

describe("BoardChat layout on a phone and on a desktop", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("ResizeObserver", ResizeObserverStub);
    container = document.createElement("div");
    document.body.appendChild(container);
    mockDialogState.onboardingOpen = false;
    mockSidebar.isMobile = false;
    mockAgentsApi.list.mockResolvedValue([CEO_AGENT]);
    mockGoalsApi.list.mockResolvedValue([
      { id: "goal-1", title: "Build affordable robots", status: "active" },
    ]);
    mockIssuesApi.listCompact.mockResolvedValue([BOARD_ISSUE]);
    mockIssuesApi.listComments.mockResolvedValue([]);
    mockIssuesApi.listFeedbackVotes.mockResolvedValue([]);
  });

  afterEach(async () => {
    await act(async () => {
      root?.unmount();
    });
    root = null;
    container.remove();
    sessionStorage.clear();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.clearAllMocks();
    // Drop any per-test document.visibilityState override.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    delete (document as any).visibilityState;
  });

  let queryClient: QueryClient | null = null;

  function buildElement() {
    // A fresh element every time — rendering an identical element reference
    // lets React bail out of re-rendering, which would hide mock-state flips.
    return (
      <QueryClientProvider client={queryClient!}>
        <BoardChat />
      </QueryClientProvider>
    );
  }

  async function render() {
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    root = createRoot(container);
    await act(async () => {
      root!.render(buildElement());
    });
    // Let the agent/goal/issue queries resolve, plus the follow-up render
    // that enables the comments query off boardIssueId. react-query batches
    // notifications through zero-delay timers, so flush those too.
    for (let i = 0; i < 6; i++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
    }
  }

  // Phone: the shell scrolls the document, so a bounded-height chain with an
  // absolute message viewport measures 0 px. The thread must be in page flow.
  it("lays the thread out in page flow on a phone, composer sticky", async () => {
    mockSidebar.isMobile = true;
    await render();
    const root = container.querySelector('[data-testid="board-chat-root"]')!;
    const messages = container.querySelector('[data-testid="board-chat-messages"]')!;
    const dock = container.querySelector('[data-testid="board-chat-dock"]')!;
    expect(root.className).not.toContain("h-(--sz-calc-29)");
    expect(messages.className).not.toContain("absolute");
    expect(messages.className).not.toContain("overflow-y-auto");
    expect(messages.parentElement!.className).not.toContain("flex-1");
    expect(dock.className).toContain("sticky");
    expect(dock.className).not.toContain("absolute");
  });

  it("on a phone, opens on the end of the page, not the end marker under the composer", async () => {
    mockSidebar.isMobile = true;
    mockIssuesApi.listComments.mockResolvedValue([USER_COMMENT]);
    const scrollTo = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    const intoView = vi.spyOn(Element.prototype, "scrollIntoView");
    await render();
    expect(scrollTo).toHaveBeenCalledWith({ top: document.documentElement.scrollHeight });
    expect(intoView).not.toHaveBeenCalled();
    scrollTo.mockRestore();
    intoView.mockRestore();
  });

  it("on a phone, puts the agent feed toggle in the composer dock", async () => {
    mockSidebar.isMobile = true;
    await render();
    const dock = container.querySelector('[data-testid="board-chat-dock"]')!;
    const toggles = document.querySelectorAll('[aria-label="Open agent feed"]');
    expect(toggles.length).toBe(1);
    expect(dock.contains(toggles[0])).toBe(true);
    expect(toggles[0].className).toContain("-top-12");
  });

  it("keeps the bounded desktop layout with its own scroll viewport", async () => {
    await render();
    const root = container.querySelector('[data-testid="board-chat-root"]')!;
    const messages = container.querySelector('[data-testid="board-chat-messages"]')!;
    const dock = container.querySelector('[data-testid="board-chat-dock"]')!;
    expect(root.className).toContain("h-(--sz-calc-29)");
    expect(messages.className).toContain("absolute inset-0 overflow-y-auto");
    expect(dock.className).toContain("absolute inset-x-0 bottom-0");
  });
});
