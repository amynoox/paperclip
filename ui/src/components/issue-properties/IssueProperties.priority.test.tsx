// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createIssue } from "../../../storybook/fixtures/paperclipData";
import { TooltipProvider } from "../ui/tooltip";
import { ToastProvider } from "@/context/ToastContext";
import { IssueProperties } from "./IssueProperties";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1", selectedCompany: { id: "company-1", name: "Paperclip", issuePrefix: "PAP" }, companies: [] }),
  useOptionalCompany: () => ({ selectedCompanyId: "company-1", selectedCompany: { id: "company-1", name: "Paperclip", issuePrefix: "PAP" }, companies: [] }),
}));
vi.mock("@/context/SidebarContext", () => ({ useSidebar: () => ({ isMobile: false, sidebarOpen: true, setSidebarOpen: vi.fn(), toggleSidebar: vi.fn() }) }));

// STUDIO-0057: carried from IssueProperties.test.tsx, which upstream removed. The studio shows task priority again
// (SHOW_TASK_PRIORITY_UI on, upstream PAP-411 reverted), so the Priority property row renders next to Status.
describe("IssueProperties priority row (STUDIO-0057)", () => {
  let root: Root;
  let container: HTMLDivElement;
  let client: QueryClient;
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json([])));
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
    vi.unstubAllGlobals();
  });

  it("shows the Priority property row", async () => {
    await act(async () => root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/PAP/issues/PAP-1"]}>
          <ToastProvider>
            <TooltipProvider>
              <IssueProperties issue={createIssue({ id: "issue-1", companyId: "company-1", priority: "high" })} childIssues={[]} onUpdate={vi.fn()} inline />
            </TooltipProvider>
          </ToastProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    ));
    await vi.waitFor(() => expect(container.querySelector('[data-property-label="Status"]')).not.toBeNull());
    const priorityRow = container.querySelector('[data-property-label="Priority"]')?.closest('[data-property-row="true"]');
    expect(priorityRow).not.toBeNull();
    expect(priorityRow?.querySelector('[data-property-value="true"]')?.textContent).toContain("High");
  });
});
