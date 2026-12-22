// @vitest-environment jsdom
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import type { ComponentProps } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createIssue } from "../../storybook/fixtures/paperclipData";
import { MemoryRouter } from "@/lib/router";
import { IssueFilterPanel } from "@/components/IssueFilterPanel";
import { CoordinatorTasks } from "./CoordinatorTasks";

// STUDIO-0057: this case lived in CoordinatorTasks.test.tsx, whose harness upstream removed. The toolbar is
// replaced by the real filter panel and the table by plain rows, so the case reads which tasks the filter keeps.
const mocks = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("@/api/heartbeats", () => ({ heartbeatsApi: { liveRunsForCompany: async () => [] } }));
vi.mock("@/api/issues", () => ({ issuesApi: { list: mocks.list, listCompact: mocks.list, get: vi.fn(), listLabels: async () => [], update: vi.fn() } }));
vi.mock("@/api/attention", () => ({ attentionApi: { taskIndex: async () => ({ taskIds: [] }) } }));
vi.mock("@/api/agents", () => ({ agentsApi: { list: async () => [] } }));
vi.mock("@/api/projects", () => ({ projectsApi: { list: async () => [] } }));
vi.mock("@/api/access", () => ({ accessApi: { listUserDirectory: async () => ({ users: [] }) } }));
vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({ useCoordinatorWorkspaceEnabled: () => ({ enabled: true, userId: "person", loaded: true }) }));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company" }) }));
vi.mock("@/context/DialogContext", () => ({ useDialogActions: () => ({ openNewIssue: vi.fn() }) }));
vi.mock("@/context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("@/components/TaskListToolbar", () => ({
  TaskListToolbar: ({ filters }: { filters: Omit<ComponentProps<typeof IssueFilterPanel>, "onClear"> }) =>
    <IssueFilterPanel {...filters} onClear={() => filters.onChange({ priorities: [] })} />,
}));
vi.mock("@/components/TaskList", async importOriginal => ({
  ...await importOriginal<typeof import("@/components/TaskList")>(),
  TaskList: ({ items }: { items: { issue: { id: string; title: string } }[] }) =>
    <div>{items.map(item => <p key={item.issue.id} data-task-id={item.issue.id}>{item.issue.title}</p>)}</div>,
}));

describe("Coordinator tasks priority filter (STUDIO-0057)", () => {
  let root: Root, host: HTMLDivElement, client: QueryClient;
  beforeEach(() => {
    vi.clearAllMocks(); localStorage.clear();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json([])));
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  });
  afterEach(() => { flushSync(() => root.unmount()); client.clear(); host.remove(); vi.unstubAllGlobals(); });
  async function mount(url: string) {
    flushSync(() => root.render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[url]}><CoordinatorTasks /></MemoryRouter></QueryClientProvider>));
    await vi.waitFor(() => expect(host.textContent).not.toContain("Loading tasks"));
  }

  // STUDIO-0057: the studio adds a Priority group to this filter panel (absent upstream), behind SHOW_TASK_PRIORITY_UI.
  it("filters the task list by priority from the filter panel", async () => {
    mocks.list.mockResolvedValue([
      createIssue({ id: "urgent", companyId: "company", parentId: null, priority: "critical" }),
      createIssue({ id: "later", companyId: "company", parentId: null, priority: "low" }),
    ]);
    await mount("/issues?view=all");
    const taskIds = () => [...host.querySelectorAll("[data-task-id]")].map(node => node.getAttribute("data-task-id"));
    expect(host.querySelector('[data-filter-options="priorities"]')).not.toBeNull();
    const critical = () => host.querySelector<HTMLButtonElement>('[role="checkbox"][aria-label="Critical"]')!;
    await vi.waitFor(() => expect(taskIds()).toEqual(["urgent", "later"]));
    flushSync(() => critical().click());
    await vi.waitFor(() => expect(taskIds()).toEqual(["urgent"]));
    expect(critical().getAttribute("aria-checked")).toBe("true");
    flushSync(() => critical().click());
    await vi.waitFor(() => expect(taskIds()).toEqual(["urgent", "later"]));
  });
});
