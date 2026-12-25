// @vitest-environment jsdom
import { act } from "react";
import type { ComponentProps, ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IssueScheduledRetry } from "@paperclipai/shared";
import { createIssue } from "../../storybook/fixtures/paperclipData";
import { ThemeProvider } from "../context/ThemeContext";
import { ToastProvider } from "../context/ToastContext";
import { IssueScheduledRetryCard } from "./IssueScheduledRetryCard";
import { IssueProperties } from "./issue-properties/IssueProperties";
import { TooltipProvider } from "./ui/tooltip";

const retryNowMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/router", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/router")>(),
  Link: ({ children, to, ...props }: { children: ReactNode; to: string } & ComponentProps<"a">) => <a href={String(to)} {...props}>{children}</a>,
}));
vi.mock("../api/issues", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/issues")>();
  return { ...actual, issuesApi: { ...actual.issuesApi, retryScheduledRetryNow: retryNowMock } };
});
vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1", selectedCompany: { id: "company-1", name: "Paperclip", issuePrefix: "PAP" }, companies: [] }),
  useOptionalCompany: () => ({ selectedCompanyId: "company-1", selectedCompany: { id: "company-1", name: "Paperclip", issuePrefix: "PAP" }, companies: [] }),
}));
vi.mock("@/context/SidebarContext", () => ({ useSidebar: () => ({ isMobile: false, sidebarOpen: true, setSidebarOpen: vi.fn(), toggleSidebar: vi.fn() }) }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// STUDIO-0079: the machine of an ssh environment can stay away for hours. The task keeps its scheduled-retry card and
// row meanwhile; the wait for a sandbox provider keeps the quiet official line.
describe("the scheduled retry of a wait for an ssh machine (STUDIO-0079)", () => {
  let root: Root;
  let container: HTMLDivElement;
  let client: QueryClient;
  const wait = (patch: Partial<IssueScheduledRetry> = {}): IssueScheduledRetry => ({
    runId: "run-00000000", status: "scheduled_retry", agentId: "agent-1", agentName: "Infra", retryOfRunId: "run-prev-1234567",
    scheduledRetryAt: new Date(Date.now() + 15 * 60_000 + 30_000).toISOString(), scheduledRetryAttempt: 4,
    scheduledRetryReason: "environment_provider_wait", ...patch,
  });
  const card = () => container.querySelector('[data-testid="issue-scheduled-retry-card"]');

  async function render(ui: ReactNode) {
    await act(async () => root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/PAP/issues/PAP-1"]}><ThemeProvider><ToastProvider><TooltipProvider>{ui}</TooltipProvider></ToastProvider></ThemeProvider></MemoryRouter>
      </QueryClientProvider>,
    ));
  }

  beforeEach(() => {
    // The task has no plan: with one, the panel opens on its Plan tab instead of the properties.
    vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL) => String(url).includes("/documents/plan")
      ? Response.json({ error: "Document not found" }, { status: 404 })
      : Response.json([])));
    retryNowMock.mockReset();
    client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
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

  it("shows the card with the attempt, the next try and a Retry now that asks for it", async () => {
    retryNowMock.mockResolvedValue({ outcome: "promoted", message: "Promoted scheduled retry", scheduledRetry: null });
    await render(<IssueScheduledRetryCard issueId="issue-1" scheduledRetry={wait({ waitingForEnvironmentDriver: "ssh" })} />);
    expect(card()?.textContent).toContain("Attempt 4");
    expect(card()?.textContent).toContain("Automatic retry in 15m");
    const retryNow = container.querySelector<HTMLButtonElement>('[data-testid="issue-scheduled-retry-card-retry-now"]')!;
    expect(retryNow.textContent).toContain("Retry now");
    await act(async () => retryNow.click());
    expect(retryNowMock).toHaveBeenCalledWith("issue-1");
  });

  // STUDIO-0204
  it("names the account that comes back first, and says so again when Retry now finds none", async () => {
    const aiLimitBlock = { step: 2, engine: "codex" as const, accountName: "Studio", resetAt: new Date(Date.now() + 15 * 60_000).toISOString(), resetReported: true };
    const held = wait({ scheduledRetryReason: "ai_connection_pool_wait", aiLimitBlock });
    retryNowMock.mockResolvedValue({ outcome: "waiting", message: "waiting", scheduledRetry: held });
    await render(<IssueScheduledRetryCard issueId="issue-1" scheduledRetry={held} />);
    expect(card()?.textContent).toContain("AI accounts out of allowance");
    expect(card()?.textContent).toContain("Studio is expected back first");
    expect(card()?.textContent).not.toContain("Pool exhausted");
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="issue-scheduled-retry-card-retry-now"]')!.click());
    await vi.waitFor(() => expect(card()?.textContent).toContain("Checked again: no account can be used yet"));
  });

  it("offers Retry now again for the next retry of the same task", async () => {
    const first = wait({ scheduledRetryReason: "ai_connection_pool_wait" });
    retryNowMock.mockResolvedValue({ outcome: "promoted", message: "Promoted scheduled retry", scheduledRetry: { ...first, status: "queued" } });
    await render(<IssueScheduledRetryCard issueId="issue-1" scheduledRetry={first} />);
    const button = () => container.querySelector<HTMLButtonElement>('[data-testid="issue-scheduled-retry-card-retry-now"]')!;
    await act(async () => button().click());
    await vi.waitFor(() => expect(button().textContent).not.toContain("Retry now"));
    await render(<IssueScheduledRetryCard issueId="issue-1" scheduledRetry={{ ...first, runId: "run-11111111" }} />);
    expect(button().textContent).toContain("Retry now");
    expect(button().disabled).toBe(false);
  });

  it("shows no card for the wait of a sandbox provider", async () => {
    await render(<IssueScheduledRetryCard issueId="issue-1" scheduledRetry={wait()} />);
    expect(card()).toBeNull();
  });

  it.each([["ssh", true], [undefined, false]] as const)("the properties of a task whose environment driver is %s", async (driver, scheduled) => {
    const issue = { ...createIssue({ id: "issue-1", companyId: "company-1" }), scheduledRetry: wait({ waitingForEnvironmentDriver: driver }) };
    await render(<IssueProperties issue={issue} childIssues={[]} onUpdate={vi.fn()} inline />);
    await vi.waitFor(() => expect(container.querySelector('[data-property-label="Status"]')).not.toBeNull());
    expect(Boolean(container.querySelector('[data-property-label="Scheduled retry"]'))).toBe(scheduled);
    expect(container.textContent?.includes("Waiting for the provider")).toBe(!scheduled);
  });
});
