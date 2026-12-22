// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, AttentionItem, DecisionHistoryItem } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { queryKeys } from "@/lib/queryKeys";
import { CoordinatorNeedsYou } from "./CoordinatorNeedsYou";

/**
 * STUDIO-0192: a pending approval is recognisable in the coordinator Inbox and
 * answered in its card, with the same resolver as the classic page. The card's
 * resolver is the real one here; only the calls to the server are stubs.
 */
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const fixture = vi.hoisted(() => ({
  pending: [] as AttentionItem[],
  history: [] as DecisionHistoryItem[],
  readHistory: vi.fn(),
  agents: [] as Agent[],
  breadcrumbs: vi.fn(), openPanel: vi.fn(), closePanel: vi.fn(), setPanelVisible: vi.fn(),
  navigate: vi.fn(), approve: vi.fn(), reject: vi.fn(), requestRevision: vi.fn(),
}));
vi.mock("@/api/approvals", () => ({ approvalsApi: {
  get: async (id: string) => ({ id, payload: {} }),
  approve: fixture.approve, reject: fixture.reject, requestRevision: fixture.requestRevision,
} }));
vi.mock("@/api/inboxDismissals", () => ({ inboxDismissalsApi: { restore: vi.fn(async () => ({})), dismiss: vi.fn(async () => ({})) } }));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company" }) }));
vi.mock("@/context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: fixture.breadcrumbs }) }));
vi.mock("@/context/PanelContext", () => ({ usePanel: () => ({ openPanel: fixture.openPanel, closePanel: fixture.closePanel, setPanelVisible: fixture.setPanelVisible, panelVisible: true }) }));
vi.mock("@/context/SidebarContext", () => ({ useSidebar: () => ({ isMobile: false }) }));
vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({ useCoordinatorWorkspaceEnabled: () => ({ userId: "reviewer" }) }));
vi.mock("@/lib/router", async importOriginal => ({ ...await importOriginal<typeof import("@/lib/router")>(), useNavigate: () => fixture.navigate }));
vi.mock("@/api/agents", () => ({ agentsApi: { list: async () => fixture.agents } }));
vi.mock("@/api/projects", () => ({ projectsApi: { list: async () => [] } }));
vi.mock("@/api/access", () => ({ accessApi: {
  listUserDirectory: async () => ({ users: [] }),
  getCurrentBoardAccess: async () => ({ userId: "reviewer", source: "session", isInstanceAdmin: false, companyIds: ["company"],
    memberships: [{ companyId: "company", membershipRole: "admin", status: "active" }] }),
} }));
vi.mock("@/api/attention", () => ({ attentionApi: {
  claim: vi.fn(async () => ({})),
  close: vi.fn(async () => ({ until: null })),
  list: async () => ({ items: [...fixture.pending], viewCounts: { mine: fixture.pending.length, unassigned: 0, company: 0, archived: 0, all: 0 }, receipts: [] }),
  history: fixture.readHistory,
  runHistory: async () => ({ items: [], nextCursor: null }),
} }));
vi.mock("motion/react", () => ({
  LayoutGroup: ({ children }: { children: ReactNode }) => children,
  useReducedMotion: () => true,
  motion: { div: ({ children, id, tabIndex }: { children: ReactNode; id?: string; tabIndex?: number }) => <div id={id} tabIndex={tabIndex}>{children}</div> },
}));
vi.mock("@/components/PropertiesPanel", () => ({ PROPERTIES_PANE_HEADER_SLOT_ID: "test-sidebar" }));
vi.mock("@/components/DecisionResolver", () => ({ DecisionResolver: () => null }));
vi.mock("@/components/AttentionInteractionResolver", () => ({ AttentionInteractionResolver: ({ interactionId, onResolved }: { interactionId: string; onResolved: (resolved: { status: string }) => void }) =>
  <button onClick={() => onResolved({ status: "answered" })}>Answer {interactionId}</button> }));

// Every approval is `inlineResolvable` in the feed, a budget stop included.
const approval = (type = "hire_agent", id = "approval-1", title = "Hire agent · Designer") => ({
  id: `approval:${id}`, sourceKind: "approval", inlineResolvable: true,
  subject: { id, kind: "approval", title, href: `/PAP/approvals/${id}`, metadata: { type, issueId: "task-9" } },
  relatedIssue: { id: "task-9", identifier: "PAP-9", title: "Create the Designer role", href: "/PAP/issues/PAP-9" },
  whyNow: "Approval is pending a board decision.", detail: { kind: "approval", approvalType: type, summaryExcerpt: "Product designer", images: [] },
  project: null, originAgentName: null, activityAt: new Date().toISOString(),
  audience: { kind: "pool", userId: null, reason: "none" },
}) as unknown as AttentionItem;
const receipt = (sourceKind: DecisionHistoryItem["sourceKind"], sourceId: string, outcome: string, label: string) => ({
  id: `${sourceKind}:${sourceId}`, sourceKind, sourceId, outcome, label, title: `Receipt ${sourceId}`,
  issueId: null, issueIdentifier: null, issueTitle: null, agentId: null, agentName: null, projectId: null, projectName: null,
  resolvedAt: new Date().toISOString(), resolvedByUserId: "reviewer", resolvedByAgentId: null, href: "/PAP/history", target: null,
}) as DecisionHistoryItem;
const question = (id: string, author?: { id: string; name: string }) => ({
  id, sourceKind: "issue_thread_interaction", inlineResolvable: true,
  subject: { id, kind: "interaction", title: `Card ${id}`, metadata: { issueId: `task-${id}`, ...(author ? { createdByAgentId: author.id } : {}) } },
  relatedIssue: { id: `task-${id}`, identifier: `PAP-${id}`, title: `Task ${id}`, href: `/PAP/issues/PAP-${id}` },
  project: null, originAgentName: author?.name ?? null, activityAt: new Date().toISOString(),
  audience: { kind: "user", userId: "reviewer", reason: "addressee" },
}) as unknown as AttentionItem;

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;
beforeEach(() => {
  fixture.pending = []; fixture.history = []; fixture.agents = [];
  for (const call of [fixture.navigate, fixture.approve, fixture.reject, fixture.requestRevision]) call.mockReset();
  fixture.readHistory.mockReset().mockImplementation(async () => ({ items: [...fixture.history], nextCursor: null }));
  localStorage.clear();
  container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); client.clear(); container.remove(); vi.restoreAllMocks(); });
async function flush() { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); }
async function visit() {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => root.render(<QueryClientProvider client={client}><MemoryRouter initialEntries={["/decisions"]}><CoordinatorNeedsYou /></MemoryRouter></QueryClientProvider>));
  await flush(); await flush();
}
/** What a live event does: the feed and the history are read again. */
async function readAgain() { await act(async () => { await client.invalidateQueries({ queryKey: queryKeys.attention("company") }); }); await flush(); }
const ids = () => [...container.querySelectorAll("[data-attention-card]")].map((node) => node.getAttribute("data-attention-card"));
const card = (id: string) => container.querySelector<HTMLElement>(`[data-attention-card="${id}"]`)!;
const buttons = (scope: ParentNode) => [...scope.querySelectorAll("button")].map((entry) => entry.textContent?.trim());
const button = (scope: ParentNode, text: string) => [...scope.querySelectorAll("button")].find((entry) => entry.textContent?.trim() === text)!;

describe("pending approvals in the coordinator Inbox (STUDIO-0192)", () => {
  it.each([["Approve hire", "approve"], ["Reject", "reject"], ["Request revision", "requestRevision"]] as const)("settles a hire in its card with %s and its note, and the card leaves", async (label, call) => {
    fixture.pending = [approval(), question("1")];
    fixture[call].mockImplementation(async (id: string) => { fixture.pending = fixture.pending.filter((item) => item.subject.id !== id); return {}; });
    await visit();
    await vi.waitFor(() => expect(ids()).toEqual(expect.arrayContaining(["approval:approval-1", "1"])));
    const hire = card("approval:approval-1");
    expect(hire.textContent).toContain("Hire agent · Designer");
    expect(hire.textContent).toContain("PAP-9");
    expect(hire.textContent).not.toContain("Open to review");
    // The verbs wrap on a narrow screen instead of leaving the card.
    expect(button(hire, label).parentElement!.className).toContain("flex-wrap");
    const note = hire.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(note, "Seen with the lead");
      note.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button(hire, label).click()); await flush(); await flush();
    expect(fixture[call]).toHaveBeenCalledExactlyOnceWith("approval-1", "Seen with the lead");
    await vi.waitFor(() => expect(ids()).toEqual(["1"]));
  });

  it("shows an approval sent back for revision again once it is resubmitted unchanged", async () => {
    const asked = { ...approval(), changeFingerprint: "same.me", updatedAt: "2026-12-01T10:00:00.000Z" };
    fixture.pending = [asked, question("1")];
    fixture.requestRevision.mockImplementation(async () => {
      fixture.pending = [question("1")]; fixture.history = [receipt("approval", "approval-1", "revision_requested", "Revision requested")]; return {};
    });
    await visit();
    await vi.waitFor(() => expect(ids()).toEqual(expect.arrayContaining([asked.id, "1"])));
    await act(async () => button(card(asked.id), "Request revision").click()); await flush();
    await vi.waitFor(() => expect(ids()).toEqual(["1"]));
    // A read that began before the answer still lists the old request: it stays hidden.
    fixture.pending = [asked, question("1")]; fixture.history = [];
    await readAgain();
    await vi.waitFor(() => expect(client.isFetching()).toBe(0));
    expect(ids()).toEqual(["1"]);
    // The agent resubmits the same payload: the fingerprint is the same, the time is not.
    fixture.pending = [{ ...asked, updatedAt: "2026-12-01T10:05:00.000Z" }, question("1")];
    await readAgain();
    await vi.waitFor(() => expect(ids()).toEqual(expect.arrayContaining([asked.id, "1"])));
    expect(button(card(asked.id), "Approve hire").disabled).toBe(false);
  });

  it("keeps an answered question until its receipt when the first history read is cancelled", async () => {
    // Long enough for the receipt to stay on screen while the test looks at it.
    const motion = document.createElement("style");
    motion.textContent = ".coordinator-decision-motion { --coordinator-task-light-duration: 60s; }";
    document.head.appendChild(motion);
    try {
      fixture.pending = [question("cancelled-read"), question("1")];
      await visit();
      await vi.waitFor(() => expect(ids()).toEqual(expect.arrayContaining(["cancelled-read", "1"])));
      fixture.pending = [question("1")];
      const reads = fixture.readHistory.mock.calls.length;
      fixture.readHistory.mockImplementationOnce(() => new Promise(() => {}));
      await act(async () => button(card("cancelled-read"), "Answer cancelled-read").click()); await flush();
      expect(fixture.readHistory).toHaveBeenCalledTimes(reads + 1);
      // The live event for the same answer cancels that read: it ends with the old list and no error.
      await act(async () => { await client.cancelQueries({ queryKey: queryKeys.attention("company") }); }); await flush();
      expect(ids()).toEqual(expect.arrayContaining(["cancelled-read", "1"]));
      // The read that follows carries the receipt: the card turns into it in place.
      fixture.history = [receipt("issue_thread_interaction", "cancelled-read", "answered", "Answered")];
      await readAgain();
      await vi.waitFor(() => expect(container.textContent).toContain("Receipt cancelled-read"));
      expect(ids()).toEqual(["1"]);
    } finally { motion.remove(); }
  });

  it.each([
    ["ends without its receipt", async () => ({ items: [], nextCursor: null })],
    ["fails", async () => { throw new Error("history unavailable"); }],
  ] as const)("lets an answered card leave when the history read after a cancelled one %s", async (_case, read) => {
    fixture.pending = [question("gone"), question("1")];
    await visit();
    await vi.waitFor(() => expect(ids()).toEqual(expect.arrayContaining(["gone", "1"])));
    fixture.pending = [question("1")];
    fixture.readHistory.mockImplementationOnce(() => new Promise(() => {}));
    await act(async () => button(card("gone"), "Answer gone").click()); await flush();
    await act(async () => { await client.cancelQueries({ queryKey: queryKeys.attention("company") }); }); await flush();
    expect(ids()).toEqual(expect.arrayContaining(["gone", "1"]));
    fixture.readHistory.mockImplementation(read);
    await readAgain();
    await vi.waitFor(() => expect(ids()).toEqual(["1"]));
  });

  it("shows why an answer was refused and keeps the card answerable", async () => {
    fixture.pending = [approval()];
    fixture.approve.mockRejectedValueOnce(new ApiError("Only pending approvals can be approved", 422, { error: "Only pending approvals can be approved" }));
    await visit();
    await vi.waitFor(() => expect(ids()).toEqual(["approval:approval-1"]));
    await act(async () => button(container, "Approve hire").click()); await flush();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Only pending approvals can be approved");
    expect(ids()).toEqual(["approval:approval-1"]);
    expect(button(container, "Approve hire").disabled).toBe(false);
  });

  it("answers a board request in place too, still opens the approval, and leaves a budget stop to the budget controls", async () => {
    fixture.pending = [approval("request_board_approval", "approval-1", "Approve rollout"), approval("budget_override_required", "approval-2", "Budget stop")];
    await visit();
    await vi.waitFor(() => expect(ids()).toHaveLength(2));
    expect(buttons(card("approval:approval-1"))).toEqual(expect.arrayContaining(["Approve", "Reject", "Request revision", "Open approval"]));
    const stop = card("approval:approval-2");
    for (const verb of ["Approve", "Reject", "Request revision"]) expect(buttons(stop)).not.toContain(verb);
    expect(stop.querySelector("textarea")).toBeNull();
    await act(async () => button(card("approval:approval-1"), "Open approval").click());
    expect(fixture.navigate).toHaveBeenLastCalledWith("/PAP/approvals/approval-1");
    await act(async () => button(stop, "Open to review").click());
    expect(fixture.navigate).toHaveBeenLastCalledWith("/PAP/approvals/approval-2");
  });

  it("keeps a decision no agent wrote under an agent filter, and still filters the others", async () => {
    fixture.agents = [{ id: "agent-1", name: "Developer" }, { id: "agent-2", name: "Designer" }] as Agent[];
    fixture.pending = [question("plugin"), question("ours", { id: "agent-1", name: "Developer" }), question("theirs", { id: "agent-2", name: "Designer" }), approval()];
    await visit();
    await vi.waitFor(() => expect(ids()).toHaveLength(4));
    const trigger = container.querySelector<HTMLButtonElement>('button[aria-label^="Filter decisions by agent"]')!;
    await act(async () => { trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 })); }); await flush();
    await act(async () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((option) => option.textContent === "Developer")!.click()); await flush();
    expect(new Set(ids())).toEqual(new Set(["plugin", "ours", "approval:approval-1"]));
  });
});
