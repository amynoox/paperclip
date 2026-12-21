// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isAttentionDecisionForViewer, type AttentionItem, type DecisionHistoryItem } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { CoordinatorNeedsYou } from "./CoordinatorNeedsYou";
import { useCoordinatorAttentionCount } from "@/hooks/useCoordinatorAttentionCount";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const fixture = vi.hoisted(() => ({ pending: [] as AttentionItem[], history: [] as DecisionHistoryItem[], agents: [] as Array<{ id: string; name: string }>, approve: vi.fn(), reject: vi.fn(), requestRevision: vi.fn(), url: "/decisions", mobile: false, partial: false, historyFail: false, feedFail: false, openPanel: vi.fn(), closePanel: vi.fn(), setPanelVisible: vi.fn(), navigate: vi.fn(), breadcrumbs: vi.fn() }));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company" }) }));
vi.mock("@/context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: fixture.breadcrumbs }) }));
vi.mock("@/context/PanelContext", () => ({ usePanel: () => ({ openPanel: fixture.openPanel, closePanel: fixture.closePanel, setPanelVisible: fixture.setPanelVisible }) }));
vi.mock("@/context/SidebarContext", () => ({ useSidebar: () => ({ isMobile: fixture.mobile }) }));
vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({ useCoordinatorWorkspaceEnabled: () => ({ userId: "reviewer" }) }));
vi.mock("@/lib/router", async importOriginal => ({ ...await importOriginal<typeof import("@/lib/router")>(), useNavigate: () => fixture.navigate }));
vi.mock("@/api/agents", () => ({ agentsApi: { list: async () => fixture.agents } }));
vi.mock("@/api/approvals", () => ({ approvalsApi: { approve: fixture.approve, reject: fixture.reject, requestRevision: fixture.requestRevision } }));
vi.mock("@/api/projects", () => ({ projectsApi: { list: async () => [] } }));
vi.mock("@/api/attention", () => ({ attentionApi: {
  // Shaped like the server's answer: decisionCount is counted with the same shared rule (STUDIO-0136).
  list: async () => { if (fixture.feedFail) throw new Error("Feed unavailable"); return { items: [...fixture.pending], generatedAt: new Date().toISOString(),
    totalCount: fixture.pending.length, decisionCount: fixture.pending.filter(isAttentionDecisionForViewer).length }; },
  history: async () => { if (fixture.historyFail) throw new Error("History unavailable"); return { items: [...fixture.history], nextCursor: null }; },
} }));
vi.mock("motion/react", () => ({
  LayoutGroup: ({ children }: { children: ReactNode }) => children,
  useReducedMotion: () => true,
  motion: { article: ({ children, className }: { children: ReactNode; className: string }) => <article className={className}>{children}</article>, div: ({ children, id, tabIndex }: { children: ReactNode; id?: string; tabIndex?: number }) => <div id={id} tabIndex={tabIndex}>{children}</div> },
}));
vi.mock("@/components/PropertiesPanel", () => ({ PROPERTIES_PANE_HEADER_SLOT_ID: "test-sidebar" }));
vi.mock("@/components/DecisionResolver", () => ({ DecisionResolver: () => null }));
vi.mock("@/components/StalledReviewActions", () => ({ StalledReviewActions: ({ issueId, approveLabel, reviewPolicy, onResolved }: { issueId: string; approveLabel: string; reviewPolicy: string; onResolved: () => void }) => <button data-review-policy={reviewPolicy} onClick={() => {
  fixture.pending = fixture.pending.filter((item) => item.subject.id !== issueId);
  onResolved();
}}>{approveLabel}</button> }));
vi.mock("@/components/AttentionInteractionResolver", () => ({ AttentionInteractionResolver: ({ issueId, interactionId, footerSlot, onResolved }: { issueId: string; interactionId: string; footerSlot?: ReactNode; onResolved: (interaction: { status: string }) => void }) => <>{footerSlot}<button data-issue-id={issueId} onClick={() => {
  if (fixture.partial) { onResolved({ status: "pending" }); return; }
  fixture.pending = fixture.pending.filter((item) => item.subject.id !== interactionId);
  fixture.history.push({ id: `issue_thread_interaction:${interactionId}`, sourceKind: "issue_thread_interaction", sourceId: interactionId,
    issueId: `task-${interactionId}`, issueIdentifier: `PAP-${interactionId}`, issueTitle: `Task ${interactionId}`, title: "Decision", label: interactionId === "3" ? "Answers recorded" : "Approved", outcome: interactionId === "3" ? "answered" : "accepted", resolvedAt: new Date().toISOString(), resolvedByUserId: "reviewer", resolvedByAgentId: null, agentId: null, agentName: null, projectId: null, projectName: null, href: `/PAP/issues/PAP-${interactionId}#interaction-${interactionId}`, target: null });
  onResolved({ status: "answered" });
}}>Resolve {interactionId}</button></> }));

function Location() { return <output data-location>{useLocation().search}</output>; }
function InboxBadge() { return <output data-inbox-badge>{useCoordinatorAttentionCount("company")}</output>; }

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  fixture.pending = ["1", "2", "3"].map((id) => ({ id, sourceKind: "issue_thread_interaction", inlineResolvable: true, subject: { id, kind: "interaction", title: `Review ${id}`, metadata: { issueId: `task-${id}` } }, relatedIssue: { id: `task-${id}`, identifier: `PAP-${id}`, title: `Task ${id}`, href: `/PAP/issues/PAP-${id}` }, activityAt: new Date().toISOString() } as unknown as AttentionItem));
  fixture.history = []; fixture.agents = []; fixture.url = "/decisions"; vi.clearAllMocks();
  fixture.historyFail = false; fixture.feedFail = false; fixture.partial = false; fixture.mobile = false;
  container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.useRealTimers(); vi.restoreAllMocks(); });
async function flush() { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); }
async function click(text: string) {
  const button = [...container.querySelectorAll("button")].find((entry) => entry.textContent?.includes(text));
  expect(button, text).toBeTruthy();
  await act(async () => button!.click()); await flush();
}
describe("Coordinator Needs You", () => {
  it("reveals and focuses a linked decision beyond the first rendering window, then consumes only its URL parameter", async () => {
    fixture.url = "/decisions?decisionId=target&q=kept";
    fixture.pending = Array.from({ length: 61 }, (_, index) => ({ ...fixture.pending[0], id: `decision-${index}`, sourceKind: "decision",
      subject: { id: index === 60 ? "target" : `decision-${index}`, kind: "decision", title: `Decision ${index}` },
      activityAt: new Date(Date.now() - index * 1000).toISOString(),
    })) as AttentionItem[];
    const scroll = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, writable: true, value: scroll });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => root.render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[fixture.url]}><CoordinatorNeedsYou /><Location /></MemoryRouter></QueryClientProvider>));
    await flush(); await flush();
    const card = container.querySelector("#coordinator-decision-target");
    expect(card).not.toBeNull();
    expect(document.activeElement).toBe(card);
    expect(scroll).toHaveBeenCalledWith({ block: "center", behavior: "auto" });
    expect(container.querySelector("[data-location]")?.textContent).toBe("?q=kept");
    // Consumed links must not refocus on an ordinary feed refresh.
    scroll.mockClear();
    await act(async () => { await client.invalidateQueries({ queryKey: ["attention"] }); }); await flush();
    expect(scroll).not.toHaveBeenCalled();
    client.clear();
  });
  it("opens searchable history from both phone buttons without the hidden desktop panel", async () => {
    fixture.mobile = true;
    fixture.pending = [];
    fixture.history = [{ id: "old-decision", sourceKind: "issue_thread_interaction", sourceId: "old", issueId: "task-1", issueIdentifier: "PAP-1", issueTitle: "Earlier launch", title: "Review", label: "Approved", outcome: "accepted", resolvedAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(), resolvedByUserId: "reviewer", resolvedByAgentId: null, agentId: null, agentName: null, projectId: null, projectName: null, href: "/PAP/issues/PAP-1#interaction-old", target: null }];
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => root.render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[fixture.url]}><CoordinatorNeedsYou /><Location /></MemoryRouter></QueryClientProvider>));
    await flush();
    // The agent filter never grows past the phone column for a long agent name.
    expect(container.querySelector("select[aria-label=\"Filter decisions by agent\"]")?.className).toContain("max-w-full");
    for (const label of ["Decision history", "Open decision history"]) {
      const trigger = [...container.querySelectorAll("button")].find(button => button.textContent?.trim() === label);
      expect(trigger).toBeTruthy();
      await act(async () => trigger!.click()); await flush();
      const dialog = document.querySelector('[role="dialog"]');
      expect(dialog).not.toBeNull();
      // A full-screen sheet: the section rail rules of index.css stop it at the rail.
      expect(dialog!.getAttribute("data-slot")).toBe("sheet-content");
      expect(dialog!.className).toMatch(/(^| )inset-0( |$)/);
      expect(dialog!.querySelector('[aria-label="Search decision history"]')).not.toBeNull();
      expect(dialog!.textContent).toContain("Earlier launch");
      expect(fixture.openPanel).not.toHaveBeenCalled();
      const close = [...dialog!.querySelectorAll("button")].find(button => button.textContent === "Close");
      await act(async () => close!.click()); await flush();
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    }
    client.clear();
  });
  it("keeps a partial review actionable even when history is unavailable", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => root.render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[fixture.url]}><CoordinatorNeedsYou /><Location /></MemoryRouter></QueryClientProvider>));
    await flush();
    fixture.partial = true; fixture.historyFail = true;
    await click("Resolve 1"); await flush();
    expect([...container.querySelectorAll("button")].some(button => button.textContent === "Resolve 1")).toBe(true);
    expect(container.querySelector('[data-motion="gather"]')).toBeNull();
    fixture.partial = false;
    await click("Resolve 1"); await flush();
    expect([...container.querySelectorAll("button")].some(button => button.textContent === "Resolve 1")).toBe(false);
    client.clear();
  });
  it.each([false, true])("does not restore a saved decision when history refresh fails (stale feed: %s)", async staleFeed => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => root.render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[fixture.url]}><CoordinatorNeedsYou /><Location /></MemoryRouter></QueryClientProvider>));
    await flush();
    fixture.historyFail = true; fixture.feedFail = staleFeed;
    await click("Resolve 1"); await flush();
    expect([...container.querySelectorAll("button")].some(button => button.textContent === "Resolve 1")).toBe(false);
    expect(container.textContent).toContain("Recent decisions could not be loaded");
    expect(container.textContent).toContain("Resolve 2");
    client.clear();
  });
  it("sorts, groups, and filters the recent decisions shown beneath the toolbar", async () => {
    fixture.pending = [];
    const now = Date.now();
    fixture.history = [
      { id: "recent-old", sourceId: "old", issueIdentifier: "PAP-1", issueTitle: "First task", projectId: "launch", projectName: "Launch", resolvedAt: new Date(now - 180_000).toISOString() },
      { id: "recent-middle", sourceId: "middle", issueIdentifier: "PAP-2", issueTitle: "Second task", projectId: "other", projectName: "Other", resolvedAt: new Date(now - 120_000).toISOString() },
      { id: "recent-new", sourceId: "new", issueIdentifier: "PAP-3", issueTitle: "Third task", projectId: "launch", projectName: "Launch", resolvedAt: new Date(now - 60_000).toISOString() },
    ].map((item) => ({ sourceKind: "issue_thread_interaction", issueId: item.sourceId, agentId: null, agentName: null,
      title: "Review", outcome: "accepted", label: "Approved", resolvedByUserId: "reviewer", resolvedByAgentId: null,
      href: `/PAP/issues/${item.issueIdentifier}`, target: null, ...item })) as DecisionHistoryItem[];
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => root.render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[fixture.url]}><CoordinatorNeedsYou /><Location /></MemoryRouter></QueryClientProvider>));
    await flush();
    const visibleIds = () => [...container.querySelectorAll('[aria-label="Recent Decisions"] .coordinator-decision-receipt')]
      .map((item) => item.textContent?.match(/PAP-\d+/)?.[0]);
    const changeSelect = async (label: string, value: string) => {
      const select = container.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`);
      expect(select).not.toBeNull();
      await act(async () => { select!.value = value; select!.dispatchEvent(new Event("change", { bubbles: true })); });
    };
    expect(visibleIds()).toEqual(["PAP-3", "PAP-2", "PAP-1"]);
    await changeSelect("Sort decisions", "oldest");
    expect(visibleIds()).toEqual(["PAP-1", "PAP-2", "PAP-3"]);
    await changeSelect("Group decisions", "task");
    expect([...container.querySelectorAll('[aria-label="Recent Decisions"] h3')].map((item) => item.textContent)).toEqual(["PAP-1", "PAP-2", "PAP-3"]);
    await changeSelect("Filter decisions by project", "launch");
    expect(visibleIds()).toEqual(["PAP-1", "PAP-3"]);
    client.clear();
  });

  it("resizes and gathers light in place before moving the saved receipt into Recent Decisions", async () => {
    window.matchMedia = vi.fn().mockReturnValue({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() });
    const animate = vi.fn().mockReturnValue({ cancel: vi.fn() });
    HTMLElement.prototype.animate = animate;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return { width: 500, height: this.querySelector("article") ? 320 : 80 } as DOMRect;
    });
    vi.spyOn(window, "getComputedStyle").mockReturnValue({ getPropertyValue: (name: string) => name.endsWith("ease") ? "ease-out" : name.includes("light") ? "1400ms" : name.includes("morph") ? "480ms" : "0ms" } as CSSStyleDeclaration);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => root.render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[fixture.url]}><CoordinatorNeedsYou /><Location /></MemoryRouter></QueryClientProvider>));
    await flush();
    expect(container.querySelector("[data-motion]")).toBeNull();
    vi.useFakeTimers();
    await act(async () => [...container.querySelectorAll("button")].find(button => button.textContent === "Resolve 1")!.click());
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    const transition = container.querySelector('[data-motion="gather"]');
    expect(transition?.textContent).toContain("Approved");
    expect(transition?.textContent).toContain("PAP-1");
    expect(container.querySelector('[aria-label="Recent Decisions"]')).toBeNull();
    expect(animate.mock.calls[0]?.[0]).toEqual([{ height: "320px", width: "500px" }, { height: "80px", width: "500px" }]);
    expect(animate.mock.calls[0]?.[1]).toMatchObject({ duration: 480 });
    await act(async () => { await vi.advanceTimersByTimeAsync(1400); });
    expect(container.querySelector("[data-motion]")).toBeNull();
    expect(container.querySelector('[aria-label="Recent Decisions"]')?.textContent).toContain("PAP-1");
    expect(container.querySelectorAll(".coordinator-decision-receipt")).toHaveLength(1);
    client.clear();
  });
  it("renders a pending canonical question from persistent chat with its original resolver and context", async () => {
    fixture.pending = [{ id: "issue_thread_interaction:interaction:chat-question", sourceKind: "issue_thread_interaction", inlineResolvable: true,
      subject: { id: "chat-question", kind: "interaction", title: "Choose the screen", metadata: { kind: "ask_user_questions", issueId: "chat-issue" } },
      relatedIssue: { id: "chat-issue", identifier: "PAP-10", title: "Chat with Chief of Staff", href: "/PAP/issues/PAP-10" },
      detail: { kind: "questions", questionCount: 1, firstQuestionText: "Which screen should we redesign?", images: [] },
      activityAt: new Date().toISOString() } as unknown as AttentionItem];
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => root.render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[fixture.url]}><CoordinatorNeedsYou /><Location /></MemoryRouter></QueryClientProvider>));
    await flush();
    expect(container.querySelectorAll("article")).toHaveLength(1);
    expect(container.querySelector('[data-issue-id="chat-issue"]')?.textContent).toBe("Resolve chat-question");
    expect(container.textContent).toContain("Chat with Chief of Staff");
    expect(container.textContent).not.toContain("You're caught up.");
    await click("PAP-10");
    expect(fixture.navigate).toHaveBeenCalledWith("/PAP/issues/PAP-10");
  });
  it("keeps a distinct stalled task actionable after its document decision is recorded", async () => {
    fixture.pending = [{ id: "review:task-1", sourceKind: "review", inlineResolvable: true,
      subject: { id: "task-1", kind: "issue", title: "Launch copy", identifier: "PAP-1", href: "/PAP/issues/PAP-1", metadata: { reviewAttentionState: "stalled", reviewPolicy: "human_only" } },
      activityAt: new Date().toISOString() } as unknown as AttentionItem];
    fixture.history = [{ id: "issue_thread_interaction:approved-copy", sourceKind: "issue_thread_interaction", sourceId: "approved-copy", issueId: "task-1", issueIdentifier: "PAP-1", issueTitle: "Launch copy", title: "Copy review", label: "Approved", outcome: "accepted", resolvedAt: new Date().toISOString(), resolvedByUserId: "reviewer", resolvedByAgentId: null, agentId: null, agentName: null, projectId: null, projectName: null, href: "/PAP/issues/PAP-1#interaction-approved-copy", target: null }];
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => root.render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[fixture.url]}><CoordinatorNeedsYou /><Location /></MemoryRouter></QueryClientProvider>));
    await flush();
    expect(container.textContent).toContain("Choose how this task continues");
    expect(container.textContent).not.toContain("Open to review");
    expect(container.querySelectorAll("article")).toHaveLength(1);
    expect(container.querySelectorAll(".coordinator-decision-receipt")).toHaveLength(1);
    expect(container.querySelector("[data-review-policy]")?.getAttribute("data-review-policy")).toBe("human_only");
    await click("Mark task done");
    expect(container.querySelectorAll("article")).toHaveLength(0);
    expect(container.textContent).toContain("You're caught up.");
    expect(container.querySelectorAll(".coordinator-decision-receipt")).toHaveLength(1);
  });
  it("retains all three decisions as receipts, including an answered question, and opens history only on demand", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => root.render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[fixture.url]}><CoordinatorNeedsYou /><Location /></MemoryRouter></QueryClientProvider>));
    await flush();
    expect(fixture.openPanel).not.toHaveBeenCalled();
    expect(container.querySelectorAll("article")).toHaveLength(3);
    await click("Resolve 1"); await click("Resolve 2"); await click("Resolve 3");
    await flush();
    expect(container.querySelectorAll("article")).toHaveLength(0);
    expect(container.textContent).toContain("Recent Decisions");
    expect(container.querySelectorAll(".coordinator-decision-receipt")).toHaveLength(3);
    expect(container.textContent).toContain("Answers recorded");
    await click("PAP-3");
    expect(fixture.navigate).toHaveBeenCalledWith("/PAP/issues/PAP-3#interaction-3");
    await click("Decision history");
    expect(fixture.openPanel).toHaveBeenCalled();
    expect(fixture.setPanelVisible).toHaveBeenCalledWith(true);
    // The shared desktop hide control changes visibility without closing
    // this tab. Clicking history again must reveal the already-open tab.
    fixture.setPanelVisible(false);
    fixture.setPanelVisible.mockClear();
    await click("Decision history");
    expect(fixture.setPanelVisible).toHaveBeenCalledWith(true);
  });
  it.each([false, true])("folds an Inbox card to one bar and reopens it as it was, remembered per card (mobile=%s)", async (mobile) => {
    localStorage.clear();
    fixture.mobile = mobile;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const page = <QueryClientProvider client={client}><MemoryRouter initialEntries={[fixture.url]}><CoordinatorNeedsYou /><Location /></MemoryRouter></QueryClientProvider>;
    await act(async () => root.render(page));
    await flush();
    const card = (id: string) => container.querySelector<HTMLElement>(`[data-issue-id="task-${id}"]`)!.closest<HTMLElement>('[data-testid="inbox-decision-card"]')!;
    const resolver = container.querySelector('[data-issue-id="task-1"]');
    const collapse = container.querySelector<HTMLButtonElement>('button[aria-label="Collapse Review 1"]')!;
    expect(collapse.getAttribute("aria-expanded")).toBe("true");
    expect(collapse.className).toContain("pointer-coarse:h-11");
    await act(async () => collapse.click());

    expect(card("1").dataset.collapsed).toBe("true");
    expect(card("1").querySelector<HTMLElement>("[data-decision-card-body]")!.hidden).toBe(true);
    const reopen = container.querySelector<HTMLButtonElement>('button[aria-label="Reopen Review 1"]')!;
    expect(reopen.getAttribute("aria-expanded")).toBe("false");
    expect(reopen.className).toContain("min-h-11");
    expect(reopen.textContent).toContain("Pending");
    // The other cards stay open.
    expect(card("2").dataset.collapsed).toBe("false");
    // Folding keeps the card's form mounted, so an answer in progress survives.
    expect(container.querySelector('[data-issue-id="task-1"]')).toBe(resolver);

    // A reload keeps the fold of this card only.
    await act(async () => root.unmount());
    root = createRoot(container);
    await act(async () => root.render(page));
    await flush();
    expect(card("1").dataset.collapsed).toBe("true");
    expect(card("2").dataset.collapsed).toBe("false");
    expect(card("3").dataset.collapsed).toBe("false");
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Reopen Review 1"]')!.click());
    expect(card("1").dataset.collapsed).toBe("false");
    expect(card("1").querySelector<HTMLElement>("[data-decision-card-body]")!.hidden).toBe(false);
    expect(container.querySelector('button[aria-label="Collapse Review 1"]')).not.toBeNull();
    client.clear();
    localStorage.clear();
  });

  it("counts in the Inbox badge exactly the decisions the page lists, and lists the other rows apart (STUDIO-0136)", async () => {
    // 3 Dec 2026: the Inbox badge said 6 while 2 decisions waited for the reader. The feed also
    // carries rows that are not his decisions; they stay on the page, under their own heading.
    const now = Date.now();
    const row = (id: string, sourceKind: string, extra: Record<string, unknown> = {}) => ({ id, sourceKind, inlineResolvable: false,
      subject: { id, kind: "issue", title: `Row ${id}`, href: `/PAP/issues/${id}`, metadata: {} }, relatedIssue: null, activityAt: new Date(now).toISOString(), ...extra }) as unknown as AttentionItem;
    const card = (id: string, audience: Record<string, unknown>) => row(id, "issue_thread_interaction", { inlineResolvable: true,
      subject: { id, kind: "interaction", title: `Card ${id}`, metadata: { issueId: `task-${id}` } },
      relatedIssue: { id: `task-${id}`, identifier: `PAP-${id}`, title: `Task ${id}`, href: `/PAP/issues/PAP-${id}` },
      resolverAudience: { addresseeAgentId: null, addresseeUserId: null, ...audience } });
    fixture.pending = [
      card("mine", { addresseeUserId: "reviewer" }),
      card("open", {}),
      card("to-paused-agent", { addresseeAgentId: "paused-agent", addresseeName: "Paused role" }),
      // Bench of 3 Dec 2026: pending in the table, but the task's card list cannot serve them as pending.
      { ...card("stale-card", {}), notAnswerableReason: "unreadable" } as AttentionItem,
      { ...card("closed-task", {}), notAnswerableReason: "issue_closed" } as AttentionItem,
      row("covered-review", "review"),
      row("failed-run", "failed_run"),
      row("blocked-task", "blocker_attention"),
      row("broken-agent", "agent_error_alert"),
    ];
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => root.render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[fixture.url]}><InboxBadge /><CoordinatorNeedsYou /></MemoryRouter></QueryClientProvider>));
    await flush(); await flush();
    const articles = [...container.querySelectorAll("article")];
    expect(articles).toHaveLength(9);
    const others = [...container.querySelectorAll("h2")].find(heading => heading.textContent === "Alerts and follow-ups");
    expect(others).toBeTruthy();
    const otherArticles = [...others!.parentElement!.querySelectorAll("article")];
    expect(otherArticles).toHaveLength(7);
    expect(otherArticles.map(article => article.textContent?.match(/Resolve (\S+)/)?.[1]).filter(Boolean)).toEqual(["to-paused-agent", "stale-card", "closed-task"]);
    const decisions = articles.filter(article => !otherArticles.includes(article));
    expect(decisions.map(article => article.textContent?.match(/Resolve (\S+)/)?.[1])).toEqual(["mine", "open"]);
    // The decisions come first; the badge is their number, not the 9 rows of the feed.
    expect(articles.slice(0, 2)).toEqual(decisions);
    expect(container.querySelector("[data-inbox-badge]")?.textContent).toBe(String(decisions.length));
    // Answering one decision lowers both by one.
    await click("Resolve mine"); await flush();
    expect(container.querySelector("[data-inbox-badge]")?.textContent).toBe("1");
    client.clear();
  });

  describe("pending approvals (STUDIO-0192)", () => {
    // 18 Dec 2026: a hire waited two days under its bare job title, with a link and no way to answer in the list.
    const approval = (type = "hire_agent") => ({ id: `approval:${type}`, sourceKind: "approval", inlineResolvable: type !== "request_board_approval",
      subject: { id: "approval-1", kind: "approval", title: "Hire agent · * 3D Artist", href: "/PAP/approvals/approval-1", metadata: { type, issueId: "task-9" } },
      relatedIssue: { id: "task-9", identifier: "PAP-9", title: "Create the 3D Artist role", href: "/PAP/issues/PAP-9" },
      whyNow: "Approval is pending a board decision.", detail: { kind: "approval", approvalType: type, summaryExcerpt: "3D Artist", images: [] },
      activityAt: new Date().toISOString() }) as unknown as AttentionItem;
    const button = (text: string) => [...container.querySelectorAll("button")].find(entry => entry.textContent?.trim() === text);
    async function render() {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      await act(async () => root.render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[fixture.url]}><InboxBadge /><CoordinatorNeedsYou /></MemoryRouter></QueryClientProvider>));
      await flush(); await flush();
      return client;
    }

    it.each([["Approve", "approve"], ["Reject", "reject"], ["Request revision", "requestRevision"]] as const)("settles a hire in the list with %s, and the row leaves", async (label, call) => {
      fixture.pending = [approval(), fixture.pending[0]!];
      fixture[call].mockImplementation(async (id: string) => { fixture.pending = fixture.pending.filter(item => item.subject.id !== id); return {}; });
      const client = await render();
      expect(container.querySelectorAll("article")).toHaveLength(2);
      expect(container.querySelector("[data-inbox-badge]")?.textContent).toBe("2");
      const card = [...container.querySelectorAll("article")].find(entry => entry.textContent?.includes("Hire agent"))!;
      expect(card.querySelector("h2")?.textContent).toBe("Hire agent · * 3D Artist");
      expect(card.textContent).toContain("PAP-9");
      expect(card.textContent).not.toContain("Open to review");
      // The verbs wrap on a phone instead of leaving the card.
      expect(button("Approve")!.parentElement!.className).toContain("flex-wrap");
      const note = card.querySelector("textarea")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(note, "Seen with the lead");
        note.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => button(label)!.click()); await flush(); await flush();
      expect(fixture[call]).toHaveBeenCalledExactlyOnceWith("approval-1", "Seen with the lead");
      // No receipt exists for an approval: the row must not wait for one.
      expect(container.textContent).not.toContain("Hire agent");
      expect(container.querySelectorAll("article")).toHaveLength(1);
      expect(container.querySelector("[data-inbox-badge]")?.textContent).toBe("1");
      client.clear();
    });

    it("shows why an answer was refused and keeps the row answerable", async () => {
      fixture.pending = [approval()];
      fixture.approve.mockRejectedValueOnce(new ApiError("Only pending approvals can be approved", 422, { error: "Only pending approvals can be approved" }));
      const client = await render();
      await act(async () => button("Approve")!.click()); await flush();
      expect(container.querySelector('[role="alert"]')?.textContent).toBe("Only pending approvals can be approved");
      expect(container.querySelectorAll("article")).toHaveLength(1);
      expect(button("Approve")!.disabled).toBe(false);
      client.clear();
    });

    it("answers a board request in place too, still opens the approval, and leaves a budget stop to the budget controls", async () => {
      const budget = approval("budget_override_required");
      fixture.pending = [approval("request_board_approval"), { ...budget, subject: { ...budget.subject, id: "approval-2", title: "Budget stop", href: "/PAP/approvals/approval-2" } }];
      const client = await render();
      const card = (title: string) => [...container.querySelectorAll("article")].find(entry => entry.querySelector("h2")?.textContent === title)!;
      expect(card("Hire agent · * 3D Artist").textContent).toContain("Request revision");
      expect(card("Budget stop").textContent).not.toContain("Request revision");
      expect(card("Budget stop").textContent).toContain("Open to review");
      await click("Open approval");
      expect(fixture.navigate).toHaveBeenCalledWith("/PAP/approvals/approval-1");
      client.clear();
    });
  });

  it("keeps a decision no agent wrote under an agent filter, and still filters the others (STUDIO-0192)", async () => {
    // 21 Dec 2026: a plugin's card has no author, so any agent filter took it off the page.
    fixture.agents = [{ id: "agent-1", name: "Developer" }, { id: "agent-2", name: "Designer" }];
    const [plugin, developer, designer] = fixture.pending as [AttentionItem, AttentionItem, AttentionItem];
    fixture.pending = [plugin,
      { ...developer, originAgentName: "Developer", subject: { ...developer.subject, metadata: { issueId: "task-2", createdByAgentId: "agent-1" } } },
      { ...designer, originAgentName: "Designer", subject: { ...designer.subject, metadata: { issueId: "task-3", createdByAgentId: "agent-2" } } },
      { id: "blocked", sourceKind: "blocker_attention", inlineResolvable: false, subject: { id: "blocked", kind: "issue", title: "Blocked task", href: "/PAP/issues/PAP-8", metadata: {} }, relatedIssue: null, activityAt: new Date().toISOString() } as unknown as AttentionItem];
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => root.render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[fixture.url]}><CoordinatorNeedsYou /></MemoryRouter></QueryClientProvider>));
    await flush(); await flush();
    expect(container.querySelectorAll("article")).toHaveLength(4);
    const select = container.querySelector<HTMLSelectElement>('select[aria-label="Filter decisions by agent"]')!;
    await act(async () => { select.value = "agent-1"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    expect([...container.querySelectorAll("article")].map(entry => entry.textContent?.match(/Resolve \d/)?.[0])).toEqual(["Resolve 1", "Resolve 2"]);
    client.clear();
  });
});
