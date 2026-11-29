// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MobileBottomNav } from "./MobileBottomNav";
import { useSectionRailMode } from "@/hooks/useSectionRailMode";
import { queryKeys } from "@/lib/queryKeys";
import { resetSectionRailStateForTests, SECTION_RAIL_ITEMS_KEY, SECTION_RAIL_SETTING_KEY } from "@/lib/section-rail";

const navigate = vi.fn();
vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({ useCoordinatorWorkspaceEnabled: () => ({ enabled: true }) }));
vi.mock("@/hooks/useAgentChatEnabled", () => ({ useAgentChatEnabled: () => ({ enabled: true }) }));
vi.mock("@/hooks/useCombinedInboxTasksEnabled", () => ({ useCombinedInboxTasksEnabled: () => ({ enabled: false }) }));
vi.mock("@/hooks/useInboxBadge", () => ({ useInboxBadge: () => ({ inbox: 0 }) }));
vi.mock("@/hooks/useCoordinatorAttentionCount", () => ({ useCoordinatorAttentionCount: () => 2 }));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company" }) }));
vi.mock("@/context/DialogContext", () => ({ useDialogActions: () => ({ openNewIssue: vi.fn() }) }));
vi.mock("@/lib/router", () => ({
  useLocation: () => ({ pathname: "/PAP/issues" }),
  useNavigate: () => navigate,
  useActiveCompanyPrefix: () => "PAP",
  NavLink: ({ to, children }: { to: string; children: (state: { isActive: boolean }) => ReactNode }) => <a href={to}>{children({ isActive: false })}</a>,
}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const machinesPlugin = [{
  pluginId: "router", pluginKey: "worker-router", displayName: "Worker Router", version: "1.0.0", uiEntryFile: "index.js", launchers: [],
  slots: [{ type: "page", id: "machines", displayName: "Machines", exportName: "MachinesPage", routePath: "machines", icon: "monitor" }],
}];

async function render(node: ReactNode, seed?: (client: QueryClient) => void) {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  client.setQueryData(queryKeys.plugins.uiContributions, []);
  seed?.(client);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<QueryClientProvider client={client}>{node}</QueryClientProvider>));
  return { host, unmount: async () => { await act(async () => root.unmount()); host.remove(); client.clear(); } };
}

function setWindow(width: number, height: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: height });
}

afterEach(() => {
  localStorage.clear();
  resetSectionRailStateForTests();
  delete document.documentElement.dataset.sectionRail;
  navigate.mockReset();
});

describe("MobileBottomNav as a section rail (STUDIO-0115)", () => {
  it("keeps the original bottom bar when the rail is off", async () => {
    const view = await render(<MobileBottomNav visible rail={false} />);
    try {
      const nav = view.host.querySelector("nav")!;
      expect(nav.className).toContain("mobile-bottom-nav");
      expect([...nav.querySelectorAll("a")].map(a => a.getAttribute("href"))).toEqual(["/chats", "/issues", "/decisions"]);
      expect(nav.textContent).toBe("ChatTasks2InboxNew task");
      expect(document.documentElement.dataset.sectionRail).toBeUndefined();
    } finally { await view.unmount(); }
  });

  it("stacks the sections on the right edge and reserves the page's right side", async () => {
    const view = await render(<MobileBottomNav visible rail />);
    try {
      const nav = view.host.querySelector("nav")!;
      expect(nav.className).toContain("section-rail");
      expect(nav.getAttribute("aria-label")).toBe("Mobile navigation");
      expect([...nav.querySelectorAll("a")].map(a => a.getAttribute("href"))).toEqual(["/chats", "/issues", "/decisions"]);
      expect(nav.querySelector('button[aria-label="Edit sections"]')).not.toBeNull();
      expect(document.documentElement.dataset.sectionRail).toBe("true");
    } finally { await view.unmount(); }
    expect(document.documentElement.dataset.sectionRail).toBeUndefined();
  });

  it("shows a plugin page the owner added, with the plugin's declared icon and its prefixed link", async () => {
    localStorage.setItem(SECTION_RAIL_ITEMS_KEY, JSON.stringify(["/chats", "/machines", "/search", "action:new-task"]));
    const view = await render(<MobileBottomNav visible rail />, client => client.setQueryData(queryKeys.plugins.uiContributions, machinesPlugin));
    try {
      const nav = view.host.querySelector("nav")!;
      expect([...nav.querySelectorAll("a")].map(a => a.getAttribute("href"))).toEqual(["/chats", "/PAP/machines", "/search"]);
      const machines = nav.querySelector('a[href="/PAP/machines"]')!;
      expect(machines.textContent).toBe("Machines");
      expect(machines.querySelector("svg")?.getAttribute("class")).toContain("lucide-monitor");
      expect([...nav.querySelectorAll("li")].map(li => li.textContent)).toEqual(["Chat", "Machines", "Search", "New task", "Edit"]);
    } finally { await view.unmount(); }
  });

  it("moves to the next and previous section on a clear horizontal swipe", async () => {
    setWindow(466, 678);
    const view = await render(<MobileBottomNav visible rail />);
    const swipe = (fromX: number, toX: number) => {
      const target = document.body;
      const touch = (x: number) => ({ clientX: x, clientY: 300, target }) as unknown as Touch;
      const start = new Event("touchstart") as TouchEvent;
      Object.defineProperty(start, "touches", { value: [touch(fromX)] });
      document.dispatchEvent(start);
      const end = new Event("touchend") as TouchEvent;
      Object.defineProperty(end, "touches", { value: [] });
      Object.defineProperty(end, "changedTouches", { value: [touch(toX)] });
      document.dispatchEvent(end);
    };
    try {
      swipe(300, 150);
      expect(navigate).toHaveBeenLastCalledWith("/decisions", expect.anything());
      swipe(150, 300);
      expect(navigate).toHaveBeenLastCalledWith("/chats", expect.anything());
      navigate.mockReset();
      swipe(300, 260); // too short
      expect(navigate).not.toHaveBeenCalled();
    } finally { await view.unmount(); }
  });
});

function Probe({ mobile }: { mobile: boolean }) {
  return <span data-testid="rail">{String(useSectionRailMode(mobile).active)}</span>;
}

describe("useSectionRailMode", () => {
  it("decides from the window shape and the stored setting", async () => {
    setWindow(390, 844);
    let view = await render(<Probe mobile />);
    expect(view.host.textContent).toBe("false");
    await view.unmount();

    setWindow(466, 678);
    view = await render(<Probe mobile />);
    expect(view.host.textContent).toBe("true");
    await view.unmount();

    // His device is now known: Automatic keeps the rail on its narrow screen.
    setWindow(360, 780);
    view = await render(<Probe mobile />);
    expect(view.host.textContent).toBe("true");
    await view.unmount();

    localStorage.clear();
    resetSectionRailStateForTests();
    localStorage.setItem(SECTION_RAIL_SETTING_KEY, "on");
    setWindow(390, 844);
    view = await render(<Probe mobile />);
    expect(view.host.textContent).toBe("true");
    await view.unmount();

    localStorage.setItem(SECTION_RAIL_SETTING_KEY, "off");
    resetSectionRailStateForTests();
    setWindow(466, 678);
    view = await render(<Probe mobile />);
    expect(view.host.textContent).toBe("false");
    await view.unmount();

    view = await render(<Probe mobile={false} />);
    expect(view.host.textContent).toBe("false");
    await view.unmount();
  });
});
