// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MobileBottomNav } from "./MobileBottomNav";
import { buildPluginMoreDestinations } from "./MoreDestinations";
import { useSectionRailMode } from "@/hooks/useSectionRailMode";
import { queryKeys } from "@/lib/queryKeys";
import { resetSectionRailStateForTests, SECTION_RAIL_SETTING_KEY, SECTION_RAIL_TEST_INSETS_KEY } from "@/lib/section-rail";
import { Monitor, Puzzle } from "lucide-react";

const navigate = vi.fn();
vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({ useCoordinatorWorkspaceEnabled: () => ({ enabled: true }) }));
vi.mock("@/hooks/useAgentChatEnabled", () => ({ useAgentChatEnabled: () => ({ enabled: true }) }));
vi.mock("@/hooks/useCombinedInboxTasksEnabled", () => ({ useCombinedInboxTasksEnabled: () => ({ enabled: false }) }));
vi.mock("@/hooks/useInboxBadge", () => ({ useInboxBadge: () => ({ inbox: 0 }) }));
vi.mock("@/hooks/useCoordinatorAttentionCount", () => ({ useCoordinatorAttentionCount: () => 2 }));
vi.mock("@/hooks/useAgentChatNavigation", () => ({ useAgentChatNavigation: () => ({ userId: "reviewer", agents: { data: [] } }) }));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company" }) }));
vi.mock("@/context/DialogContext", () => ({ useDialogActions: () => ({ openNewIssue: vi.fn() }) }));
vi.mock("@/lib/router", () => ({
  useLocation: () => ({ pathname: "/PAP/issues" }),
  useNavigate: () => navigate,
  useActiveCompanyPrefix: () => "PAP",
  NavLink: ({ to, children }: { to: string; children: ReactNode | ((state: { isActive: boolean }) => ReactNode) }) =>
    <a href={to}>{typeof children === "function" ? children({ isActive: false }) : children}</a>,
  Link: ({ to, children, onClick }: { to: string; children: ReactNode; onClick?: () => void }) => <a href={to} onClick={onClick}>{children}</a>,
}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PINS = "paperclip.coordinator.pinned-nav.v1:reviewer";
const machinesPlugin = [{
  pluginId: "router", pluginKey: "worker-router", displayName: "Worker Router", version: "1.0.0", uiEntryFile: "index.js", launchers: [],
  slots: [
    { type: "page", id: "machines", displayName: "Machines", exportName: "MachinesPage", routePath: "machines", icon: "monitor" },
    { type: "sidebar", id: "machines-menu", displayName: "Machines", exportName: "MachinesMenu" },
  ],
}];

async function render(node: ReactNode, contributions: unknown[] = []) {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  client.setQueryData(queryKeys.plugins.uiContributions, contributions);
  client.setQueryData(queryKeys.instance.experimentalSettings, {});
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
  delete document.documentElement.dataset.sectionRailStatusColumn;
  document.documentElement.removeAttribute("style");
  document.body.innerHTML = "";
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

  it("stacks the original sections on the right edge, More at the bottom, and reserves the page's right side", async () => {
    const view = await render(<MobileBottomNav visible rail />);
    try {
      const nav = view.host.querySelector("nav")!;
      expect(nav.className).toContain("section-rail");
      expect(nav.getAttribute("aria-label")).toBe("Mobile navigation");
      // The official version pins Plugins (/apps) for a user with no stored list; it follows the original
      // sections after the divider, as in the left menu.
      expect([...nav.querySelectorAll(".section-rail-list a")].map(a => a.getAttribute("href"))).toEqual(["/chats", "/issues", "/decisions", "/apps"]);
      expect(nav.querySelector('.section-rail-list [role="separator"]')).not.toBeNull();
      expect(nav.querySelector('.section-rail-footer button[aria-label="More workspace pages"]')).not.toBeNull();
      expect(document.documentElement.dataset.sectionRail).toBe("true");
    } finally { await view.unmount(); }
    expect(document.documentElement.dataset.sectionRail).toBeUndefined();
  });

  it("adds every pinned page after a divider, a plugin page with its declared icon, a pinned core page once", async () => {
    localStorage.setItem(PINS, JSON.stringify(["/machines", "/search", "/issues", "/projects"]));
    const view = await render(<MobileBottomNav visible rail />, machinesPlugin);
    try {
      const list = view.host.querySelector(".section-rail-list")!;
      expect([...list.querySelectorAll("li")].map(li => li.getAttribute("role") === "separator" ? "|" : li.textContent))
        .toEqual(["Chat", "Tasks", "2Inbox", "New task", "|", "Machines", "Search", "Projects"]);
      const machines = list.querySelector('a[href="/PAP/machines"]')!;
      expect(machines.querySelector("svg")?.getAttribute("class")).toContain("lucide-monitor");
    } finally { await view.unmount(); }
  });

  it("opens the desktop's More menu from the rail, where a page is pinned and unpinned", async () => {
    localStorage.setItem(PINS, JSON.stringify([]));
    const view = await render(<MobileBottomNav visible rail />, machinesPlugin);
    try {
      await act(async () => view.host.querySelector<HTMLButtonElement>('.section-rail-footer button[aria-label="More workspace pages"]')!.click());
      const menu = document.querySelector('[aria-label="More workspace pages"][data-slot="popover-content"]')!;
      expect(menu).not.toBeNull();
      const pages = [...menu.querySelectorAll("a")].map(a => a.textContent);
      expect(pages).toEqual(["Search", "Dashboard", "Projects", "Routines", "Artifacts", "Agents", "Skills", "Plugins", "Audit", "Settings", "Machines"]);
      await act(async () => menu.querySelector<HTMLButtonElement>('button[aria-label="Pin Machines"]')!.click());
      expect(JSON.parse(localStorage.getItem(PINS)!)).toEqual(["/machines"]);
      expect(view.host.querySelector('.section-rail-list a[href="/PAP/machines"]')).not.toBeNull();
      await act(async () => menu.querySelector<HTMLButtonElement>('button[aria-label="Unpin Machines"]')!.click());
      expect(JSON.parse(localStorage.getItem(PINS)!)).toEqual([]);
      expect(view.host.querySelector('.section-rail-list a[href="/PAP/machines"]')).toBeNull();
    } finally { await view.unmount(); }
  });

  it("moves to the next and previous section on a clear horizontal swipe, pinned pages included", async () => {
    localStorage.setItem(PINS, JSON.stringify(["/search"]));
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

  it("does not change section on a swipe that starts on a code block's copy or wrap button, but does from plain text (STUDIO-0129)", async () => {
    setWindow(466, 678);
    const view = await render(<MobileBottomNav visible rail />);
    // The markup MarkdownBody draws for a fenced code block in a comment or a document.
    const page = document.createElement("main");
    page.innerHTML = `<div class="paperclip-markdown"><p id="prose">Plain text of a comment</p>
      <div class="paperclip-markdown-codeblock"><pre><code>npm test</code></pre>
      <div class="paperclip-markdown-codeblock-actions">
        <button id="wrap" type="button" class="paperclip-markdown-codeblock-action"><svg id="wrap-icon"></svg></button>
        <button id="copy" type="button" class="paperclip-markdown-codeblock-action"><svg></svg><span id="copy-label">Copy</span></button>
      </div></div></div>`;
    document.body.append(page);
    const swipeFrom = (target: EventTarget, fromX: number, toX: number) => {
      const touch = (x: number) => ({ clientX: x, clientY: 300, target }) as unknown as Touch;
      const start = new Event("touchstart", { bubbles: true }) as TouchEvent;
      Object.defineProperty(start, "touches", { value: [touch(fromX)] });
      target.dispatchEvent(start);
      const end = new Event("touchend", { bubbles: true }) as TouchEvent;
      Object.defineProperty(end, "touches", { value: [] });
      Object.defineProperty(end, "changedTouches", { value: [touch(toX)] });
      target.dispatchEvent(end);
    };
    try {
      const byId = (id: string) => document.getElementById(id)!;
      for (const target of [byId("copy"), byId("copy-label"), byId("copy-label").firstChild!, byId("wrap"), byId("wrap-icon")]) {
        swipeFrom(target, 300, 150);
        swipeFrom(target, 150, 300);
      }
      expect(navigate).not.toHaveBeenCalled();
      // The same swipes from the comment's plain text change section.
      swipeFrom(byId("prose"), 300, 150);
      expect(navigate).toHaveBeenLastCalledWith("/decisions", expect.anything());
      swipeFrom(byId("prose").firstChild!, 150, 300);
      expect(navigate).toHaveBeenLastCalledWith("/chats", expect.anything());
      expect(navigate).toHaveBeenCalledTimes(2);
    } finally { await view.unmount(); }
  });
});

describe("plugin page icon in More (STUDIO-0115)", () => {
  it("takes the page's declared icon, the menu entry's next, the puzzle otherwise", () => {
    const withIcon = buildPluginMoreDestinations(machinesPlugin as never, [], "PAP");
    expect(withIcon[0]).toMatchObject({ label: "Machines", to: "/machines", href: "/PAP/machines", icon: Monitor });
    const plain = buildPluginMoreDestinations([{ ...machinesPlugin[0], slots: machinesPlugin[0]!.slots.map(({ icon: _icon, ...slot }) => slot) }] as never, [], "PAP");
    expect(plain[0]?.icon).toBe(Puzzle);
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

describe("useSectionRailMode and the side safe area", () => {
  it("shows the rail in the status column at 443×900 and at 1000×720 in the desktop layout, never at 1100", async () => {
    localStorage.setItem(SECTION_RAIL_TEST_INSETS_KEY, "0,80,0,0");
    setWindow(443, 900);
    let view = await render(<Probe mobile />);
    expect(view.host.textContent).toBe("true");
    expect(document.documentElement.dataset.sectionRailStatusColumn).toBe("right");
    expect(document.documentElement.style.getPropertyValue("--section-rail-safe-right")).toBe("80px");
    await view.unmount();

    setWindow(1000, 720);
    view = await render(<Probe mobile={false} />);
    expect(view.host.textContent).toBe("true");
    await view.unmount();

    setWindow(1100, 720);
    view = await render(<Probe mobile={false} />);
    expect(view.host.textContent).toBe("false");
    await view.unmount();

    localStorage.removeItem(SECTION_RAIL_TEST_INSETS_KEY);
    setWindow(1000, 720);
    view = await render(<Probe mobile={false} />);
    expect(view.host.textContent).toBe("false");
    expect(document.documentElement.dataset.sectionRailStatusColumn).toBeUndefined();
    expect(document.documentElement.style.getPropertyValue("--section-rail-safe-right")).toBe("");
    await view.unmount();
  });

  it("measures again after mounting, when the safe areas arrive late", async () => {
    setWindow(1000, 720);
    const view = await render(<Probe mobile={false} />);
    expect(view.host.textContent).toBe("false");
    localStorage.setItem(SECTION_RAIL_TEST_INSETS_KEY, "0,80,0,0");
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 320));
    });
    expect(view.host.textContent).toBe("true");
    await view.unmount();
  });
});

describe("section order in the rail (studio.37)", () => {
  const ORDER = "paperclip.sectionRail.order.v1:reviewer";

  it("shows the sections in the stored order, without the default divider, and resets it from More", async () => {
    localStorage.setItem(PINS, JSON.stringify(["/machines"]));
    localStorage.setItem(ORDER, JSON.stringify(["/decisions", "/issues"]));
    const view = await render(<MobileBottomNav visible rail />, machinesPlugin);
    const labels = [...view.host.querySelectorAll(".section-rail-list > li[data-rail-entry]")].map(entry => entry.textContent?.trim());
    expect(labels.slice(0, 2)).toEqual(["2Inbox", "Tasks"]);
    expect(view.host.querySelector(".section-rail-divider")).toBeNull();
    // Each section can be held and dragged; iOS must not open its link menu meanwhile.
    expect(view.host.querySelectorAll(".section-rail-list > li.section-rail-entry").length).toBe(labels.length);
    await view.unmount();
  });

  it("keeps the divider between the original sections and the pinned ones in the default order", async () => {
    localStorage.setItem(PINS, JSON.stringify(["/machines"]));
    const view = await render(<MobileBottomNav visible rail />, machinesPlugin);
    expect(view.host.querySelector(".section-rail-divider")).not.toBeNull();
    await view.unmount();
  });
});
