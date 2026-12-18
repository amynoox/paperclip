// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { coordinatorAttentionQueryKey } from "@/lib/coordinator-attention";
import { coordinatorDecisionCount, useCoordinatorAttentionCount } from "./useCoordinatorAttentionCount";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// STUDIO-0136 (3 Dec 2026): the Inbox badge showed 6 beside 2 decision cards. The badge
// on the left bar, the section rail and the phone bar (all read this hook) is the
// number of decisions waiting for the reader, not every card of For you.

const fixture = vi.hoisted(() => ({
  summary: vi.fn(),
  route: { pathname: "/COO/issues", search: "" },
}));
vi.mock("@/api/attention", () => ({ attentionApi: { summary: fixture.summary, list: vi.fn(), taskIndex: vi.fn() } }));
vi.mock("./useCoordinatorWorkspaceEnabled", () => ({ useCoordinatorWorkspaceEnabled: () => ({ userId: "reviewer", loaded: true }) }));
vi.mock("@/lib/router", () => ({ useLocation: () => fixture.route }));

function Badge() {
  return <output data-badge>{useCoordinatorAttentionCount("company")}</output>;
}

describe("Inbox badge count (STUDIO-0136)", () => {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;
  beforeEach(() => {
    fixture.summary.mockReset();
    fixture.route = { pathname: "/COO/issues", search: "" };
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
  });
  async function render() {
    await act(async () => root.render(<QueryClientProvider client={client}><Badge /></QueryClientProvider>));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }
  const badge = () => container.querySelector("[data-badge]")?.textContent;

  it("shows the reader's decisions, not every card of For you, off the Inbox page", async () => {
    // Two decisions and four problems for the reader.
    fixture.summary.mockResolvedValue({ companyId: "company", generatedAt: "2026-12-03T10:00:00.000Z", totalCount: 6, deskBadgeCount: 6, decisionCount: 2 });
    await render();
    expect(fixture.summary).toHaveBeenCalledWith("company");
    expect(badge()).toBe("2");
  });

  it("reads the same count from the Inbox page's own feed, and follows it down to zero", async () => {
    fixture.route = { pathname: "/COO/decisions", search: "" };
    const key = coordinatorAttentionQueryKey("company", "reviewer", "mine");
    client.setQueryData(key, { companyId: "company", generatedAt: "2026-12-03T10:00:00.000Z", totalCount: 6, deskBadgeCount: 6, decisionCount: 2, items: [] });
    await render();
    expect(fixture.summary).not.toHaveBeenCalled();
    expect(badge()).toBe("2");
    await act(async () => {
      client.setQueryData(key, { companyId: "company", generatedAt: "2026-12-03T10:05:00.000Z", totalCount: 4, deskBadgeCount: 4, decisionCount: 0, items: [] });
      // React Query tells its observers on a zero-delay timer: let it fire inside act, as render() does.
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(badge()).toBe("0");
  });

  it("keeps the For you count for a snapshot from a server without decisionCount", () => {
    expect(coordinatorDecisionCount({ deskBadgeCount: 7 })).toBe(7);
    expect(coordinatorDecisionCount({ deskBadgeCount: 7, decisionCount: 3 })).toBe(3);
    expect(coordinatorDecisionCount({ deskBadgeCount: 7, decisionCount: 0 })).toBe(0);
    expect(coordinatorDecisionCount(null)).toBe(0);
  });
});
