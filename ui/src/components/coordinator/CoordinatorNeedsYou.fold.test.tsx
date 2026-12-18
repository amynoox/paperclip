// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AttentionItem } from "@paperclipai/shared";
import { CoordinatorNeedsYou } from "./CoordinatorNeedsYou";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// STUDIO-0133: an open Inbox card folds to one bar and reopens as it was.

// The stand-ins are stable: the page re-runs its panel effects when they change.
const fixture = vi.hoisted(() => ({
  items: [] as AttentionItem[],
  mobile: false,
  openPanel: vi.fn(),
  closePanel: vi.fn(),
  setPanelVisible: vi.fn(),
  setBreadcrumbs: vi.fn(),
  navigate: vi.fn(),
}));

vi.mock("@/api/inboxDismissals", () => ({
  inboxDismissalsApi: { restore: vi.fn(async () => ({})), dismiss: vi.fn(async () => ({})) },
}));
vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1" }),
}));
vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: fixture.setBreadcrumbs }),
}));
vi.mock("@/context/PanelContext", () => ({
  usePanel: () => ({
    openPanel: fixture.openPanel,
    closePanel: fixture.closePanel,
    setPanelVisible: fixture.setPanelVisible,
    panelVisible: false,
  }),
}));
vi.mock("@/context/SidebarContext", () => ({
  useSidebar: () => ({ isMobile: fixture.mobile }),
}));
vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => ({ userId: "reviewer" }),
}));
vi.mock("@/lib/router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/router")>()),
  useNavigate: () => fixture.navigate,
}));
vi.mock("@/api/agents", () => ({ agentsApi: { list: async () => [] } }));
vi.mock("@/api/projects", () => ({ projectsApi: { list: async () => [] } }));
vi.mock("@/api/access", () => ({
  accessApi: {
    listUserDirectory: async () => ({ users: [] }),
    getCurrentBoardAccess: async () => ({
      userId: "reviewer",
      source: "session",
      isInstanceAdmin: false,
      companyIds: ["company-1"],
      memberships: [{ companyId: "company-1", membershipRole: "admin", status: "active" }],
    }),
  },
}));
vi.mock("@/api/attention", () => ({
  attentionApi: {
    claim: vi.fn(async () => ({})),
    close: vi.fn(async () => ({ until: null })),
    list: async () => ({
      items: fixture.items,
      viewCounts: { mine: fixture.items.length, unassigned: 0, company: 0, archived: 0, all: fixture.items.length },
      receipts: [],
    }),
    history: async () => ({ items: [], nextCursor: null }),
    runHistory: async () => ({ items: [], nextCursor: null }),
  },
}));
vi.mock("motion/react", () => ({
  LayoutGroup: ({ children }: { children: ReactNode }) => children,
  useReducedMotion: () => true,
  motion: {
    div: ({ children, id, tabIndex }: { children: ReactNode; id?: string; tabIndex?: number }) => (
      <div id={id} tabIndex={tabIndex}>{children}</div>
    ),
  },
}));
vi.mock("@/components/PropertiesPanel", () => ({ PROPERTIES_PANE_HEADER_SLOT_ID: "test-sidebar" }));
vi.mock("@/components/DecisionResolver", () => ({ DecisionResolver: () => null }));
vi.mock("@/components/AttentionInteractionResolver", () => ({
  AttentionInteractionResolver: ({ issueId, interactionId }: { issueId: string; interactionId: string }) => (
    <button type="button" data-issue-id={issueId}>Resolve {interactionId}</button>
  ),
}));

function interaction(id: string): AttentionItem {
  return {
    id: `interaction-${id}`,
    sourceKind: "issue_thread_interaction",
    inlineResolvable: true,
    subject: { id, kind: "interaction", title: `Review ${id}`, metadata: { issueId: `task-${id}` } },
    relatedIssue: { id: `task-${id}`, identifier: `PAP-${id}`, title: `Task ${id}`, href: `/PAP/issues/PAP-${id}` },
    project: null,
    originAgentName: null,
    activityAt: new Date(Date.now() - Number(id) * 1000).toISOString(),
    audience: { kind: "user", userId: "reviewer", reason: "addressee" },
  } as unknown as AttentionItem;
}

describe("CoordinatorNeedsYou folded cards (STUDIO-0133)", () => {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;

  beforeEach(() => {
    fixture.items = ["1", "2", "3"].map(interaction);
    fixture.mobile = false;
    localStorage.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
    localStorage.clear();
  });

  async function flush() {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  async function renderInbox() {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/decisions"]}>
            <CoordinatorNeedsYou />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flush();
    await flush();
  }

  it.each([false, true])("folds an Inbox card to one bar and reopens it as it was, remembered per card (mobile=%s)", async (mobile) => {
    fixture.mobile = mobile;
    await renderInbox();
    const card = (id: string) => container.querySelector<HTMLElement>(`[data-issue-id="task-${id}"]`)!
      .closest<HTMLElement>('[data-testid="inbox-decision-card"]')!;
    const resolver = container.querySelector('[data-issue-id="task-1"]');
    expect(resolver).not.toBeNull();
    // The card's title (the task's title for a question) names the fold.
    const collapse = container.querySelector<HTMLButtonElement>('button[aria-label="Collapse Task 1"]')!;
    expect(collapse).not.toBeNull();
    expect(collapse.getAttribute("aria-expanded")).toBe("true");
    expect(collapse.className).toContain("pointer-coarse:h-11");
    await act(async () => collapse.click());

    expect(card("1").dataset.collapsed).toBe("true");
    expect(card("1").querySelector<HTMLElement>("[data-decision-card-body]")!.hidden).toBe(true);
    const reopen = container.querySelector<HTMLButtonElement>('button[aria-label="Reopen Task 1"]')!;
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
    await renderInbox();
    expect(card("1").dataset.collapsed).toBe("true");
    expect(card("2").dataset.collapsed).toBe("false");
    expect(card("3").dataset.collapsed).toBe("false");
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Reopen Task 1"]')!.click());
    expect(card("1").dataset.collapsed).toBe("false");
    expect(card("1").querySelector<HTMLElement>("[data-decision-card-body]")!.hidden).toBe(false);
    expect(container.querySelector('button[aria-label="Collapse Task 1"]')).not.toBeNull();
  });
});
