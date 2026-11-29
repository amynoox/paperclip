import { useCoordinatorWorkspaceEnabled } from "@/hooks/useCoordinatorWorkspaceEnabled";
import { useCallback, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";
import { useCoordinatorAttentionCount } from "@/hooks/useCoordinatorAttentionCount";
import { NavLink, useActiveCompanyPrefix, useLocation, useNavigate } from "@/lib/router";
import {
  House,
  CircleCheck,
  SquarePen,
  Users,
  MessageCircle,
  Inbox,
  SlidersHorizontal,
} from "lucide-react";
import { useCompany } from "../context/CompanyContext";
import { useDialogActions } from "../context/DialogContext";
import { SIDEBAR_SCROLL_RESET_STATE } from "../lib/navigation-scroll";
import { cn } from "../lib/utils";
import { useInboxBadge } from "../hooks/useInboxBadge";
import { useAgentChatEnabled } from "@/hooks/useAgentChatEnabled";
import { useCombinedInboxTasksEnabled } from "@/hooks/useCombinedInboxTasksEnabled";
import { useCompanyHomePath } from "@/hooks/useCompanyHomePath";
import { useResponsibilitiesEnabled } from "@/hooks/useResponsibilitiesEnabled";
import { useSectionRailMode, readViewportSegments } from "@/hooks/useSectionRailMode";
import { useSectionSwipe } from "@/hooks/useSectionSwipe";
import { Badge } from "@/components/ui/badge";
import { pluginsApi, type PluginUiContribution } from "@/api/plugins";
import { queryKeys } from "@/lib/queryKeys";
import {
  activeSectionIndex,
  buildPluginRailSections,
  computeRailBox,
  getSectionRailState,
  resolveSectionRailItems,
  SECTION_RAIL_EXTRA_PAGES,
  setSectionRailEditorOpen,
  subscribeSectionRail,
} from "@/lib/section-rail";
import { SectionRailSettings } from "./SectionRailSettings";

interface MobileBottomNavProps {
  visible: boolean;
  /** STUDIO-0115: the Layout's decision; when absent the component decides from the screen itself. */
  rail?: boolean;
  /** The swipe between sections is off while something covers the page (the mobile menu). */
  swipeBlocked?: boolean;
}

interface MobileNavLinkItem {
  type: "link";
  key: string;
  to: string;
  label: string;
  icon: typeof House;
  badge?: number;
}

interface MobileNavActionItem {
  type: "action";
  key: string;
  label: string;
  icon: typeof SquarePen;
  onClick: () => void;
}

type MobileNavItem = MobileNavLinkItem | MobileNavActionItem;

const NEW_TASK_KEY = "action:new-task";

function link(to: string, label: string, icon: typeof House, badge?: number, key: string = to): MobileNavLinkItem {
  return { type: "link", key, to, label, icon, badge };
}

export function MobileBottomNav({ visible, rail: railProp, swipeBlocked = false }: MobileBottomNavProps) {
  const location = useLocation();
  const navigate = useNavigate();
  const companyPrefix = useActiveCompanyPrefix();
  const { selectedCompanyId } = useCompany();
  const { openNewIssue } = useDialogActions();
  const { enabled: agentChatEnabled } = useAgentChatEnabled();
  const { enabled: coordinatorWorkspaceEnabled } = useCoordinatorWorkspaceEnabled();
  const inboxBadge = useInboxBadge(coordinatorWorkspaceEnabled ? null : selectedCompanyId);
  const { enabled: combinedInboxTasksEnabled } = useCombinedInboxTasksEnabled();
  const attentionCount = useCoordinatorAttentionCount(selectedCompanyId, coordinatorWorkspaceEnabled);
  // Home is the company home (Responsibilities when that experiment is on).
  // Coordinator has no Home tab; it gains one only while Responsibilities is home.
  const { path: homePath } = useCompanyHomePath();
  const { enabled: responsibilitiesHome } = useResponsibilitiesEnabled();
  const detectedRail = useSectionRailMode(true).active;
  const rail = railProp ?? detectedRail;
  const railState = useSyncExternalStore(subscribeSectionRail, getSectionRailState, getSectionRailState);

  // PAP-670: with both flags off the bar is the original Home · Tasks · + ·
  // Agents · Inbox. Agent Chat adds Chat in the second slot (Home · Chat · + ·
  // Tasks · Agents). Combined Inbox + Task List drops Inbox as a destination —
  // it is a view inside Tasks, so its unread badge rides on Tasks. The grid
  // tracks the live count, so the bar stays evenly divided in every mix.
  const items = useMemo<MobileNavItem[]>(
    () => coordinatorWorkspaceEnabled ? [
      ...(responsibilitiesHome ? [link(homePath, "Home", House)] : []),
      link("/chats", "Chat", MessageCircle),
      link("/issues", "Tasks", CircleCheck),
      link("/decisions", "Inbox", Inbox, attentionCount),
      { type: "action", key: NEW_TASK_KEY, label: "New task", icon: SquarePen, onClick: () => openNewIssue() },
    ] : !agentChatEnabled && !combinedInboxTasksEnabled ? [
      link(homePath, "Home", House),
      link("/issues", "Tasks", CircleCheck),
      { type: "action", key: NEW_TASK_KEY, label: "New Task", icon: SquarePen, onClick: () => openNewIssue() },
      link("/agents/all", "Agents", Users),
      link("/inbox", "Inbox", Inbox, inboxBadge.inbox),
    ] : [
      link(homePath, "Home", House),
      ...(agentChatEnabled ? [link("/chats", "Chat", MessageCircle)] : []),
      { type: "action", key: NEW_TASK_KEY, label: "New Task", icon: SquarePen, onClick: () => openNewIssue() },
      link("/issues", "Tasks", CircleCheck, combinedInboxTasksEnabled ? inboxBadge.inbox : undefined),
      link("/agents/all", "Agents", Users),
      ...(!combinedInboxTasksEnabled ? [link("/inbox", "Inbox", Inbox, inboxBadge.inbox)] : []),
    ],
    [openNewIssue, inboxBadge.inbox, agentChatEnabled, combinedInboxTasksEnabled, coordinatorWorkspaceEnabled, attentionCount, homePath, responsibilitiesHome],
  );

  // STUDIO-0115: the rail's sections are composable. The candidates are the original sections, the pages
  // of the left menu's "More", and the pages plugins add; the stored order wins, and nothing stored means
  // the original sections.
  const wantsPlugins = rail || railState.editorOpen;
  const { data: pluginContributions } = useQuery({
    queryKey: queryKeys.plugins.uiContributions,
    queryFn: () => pluginsApi.listUiContributions(),
    enabled: wantsPlugins && Boolean(companyPrefix),
  });
  const candidates = useMemo<MobileNavItem[]>(() => {
    const taken = new Set(items.map(item => item.key));
    const extras: MobileNavItem[] = SECTION_RAIL_EXTRA_PAGES
      .filter(page => !taken.has(page.key))
      .map(page => link(page.to!, page.label, page.icon, undefined, page.key));
    for (const extra of extras) taken.add(extra.key);
    const plugins: MobileNavItem[] = buildPluginRailSections(pluginContributions as PluginUiContribution[] | undefined, taken, companyPrefix)
      .map(page => link(page.to!, page.label, page.icon, undefined, page.key));
    return [...items, ...extras, ...plugins];
  }, [items, pluginContributions, companyPrefix]);
  const railItems = useMemo(
    () => resolveSectionRailItems(railState.items, items, candidates),
    [railState.items, items, candidates],
  );

  const links = useMemo(() => railItems.filter((item): item is MobileNavLinkItem => item.type === "link"), [railItems]);
  const onSwipe = useCallback((direction: "next" | "previous") => {
    const index = activeSectionIndex(links, location.pathname, companyPrefix);
    if (index < 0) return;
    const target = links[direction === "next" ? index + 1 : index - 1];
    if (target) navigate(target.to, { state: SIDEBAR_SCROLL_RESET_STATE });
  }, [links, location.pathname, companyPrefix, navigate]);
  useSectionSwipe(rail && !swipeBlocked && !railState.editorOpen, onSwipe);

  const editor = (
    <SectionRailSettings
      open={railState.editorOpen}
      onOpenChange={setSectionRailEditorOpen}
      candidates={candidates}
      defaults={items}
      selected={railItems}
    />
  );

  if (rail) {
    return (
      <>
        <SectionRail items={railItems} pathname={location.pathname} />
        {editor}
      </>
    );
  }

  return (
    <>
      <nav
        className={cn(
          "mobile-bottom-nav fixed bottom-0 left-0 right-0 z-30 bg-muted md:hidden pb-(--sz-safe-bottom)",
        )}
        data-visible={visible}
        inert={!visible}
        aria-label="Mobile navigation"
      >
        <div
          className="grid h-16 px-1"
          style={{ gridTemplateColumns: `repeat(${items.length}, minmax(0, 1fr))` }}
        >
          {items.map((item) => <NavItem key={item.key} item={item} pathname={location.pathname} className="relative flex min-w-0 flex-col items-center justify-center gap-1 rounded-md text-(length:--text-nano) font-medium transition-colors" />)}
        </div>
      </nav>
      {editor}
    </>
  );
}

function NavItem({ item, pathname, className }: { item: MobileNavItem; pathname: string; className: string }) {
  const Icon = item.icon;
  if (item.type === "action") {
    const active = /\/issues\/new(?:\/|$)/.test(pathname);
    return (
      <button
        type="button"
        onClick={item.onClick}
        className={cn(className, active ? "text-foreground" : "text-muted-foreground hover:text-foreground")}
      >
        <Icon className="h-(--sz-18px) w-(--sz-18px)" />
        <span className="truncate">{item.label}</span>
      </button>
    );
  }
  return (
    <NavLink
      to={item.to}
      state={SIDEBAR_SCROLL_RESET_STATE}
      className={({ isActive }) => cn(className, isActive ? "text-foreground" : "text-muted-foreground hover:text-foreground")}
    >
      {({ isActive }) => (
        <>
          <span className="relative inline-flex items-center justify-center">
            <Icon className={cn("h-(--sz-18px) w-(--sz-18px)", isActive && "stroke-(length:--sw-2_3)")} />
            {item.badge != null && item.badge > 0 && (
              <Badge
                variant="ghost"
                data-slot="mobile-nav-badge"
                className="pointer-events-none absolute -top-1.5 left-3 min-w-4 bg-primary px-1 py-0.5 text-(length:--text-nano) leading-none tabular-nums text-primary-foreground"
              >
                {item.badge > 99 ? "99+" : item.badge}
              </Badge>
            )}
          </span>
          <span className="truncate">{item.label}</span>
        </>
      )}
    </NavLink>
  );
}

/**
 * STUDIO-0115: the sections as a column on the right edge. Its box follows the visual viewport (and one
 * viewport segment when the screen reports a fold), never the layout viewport's bottom, so it cannot end up
 * in the middle of a screen whose layout viewport is shorter than the screen. The list scrolls when the
 * sections do not fit. While it is shown, the page reserves its width on the right (index.css).
 */
function SectionRail({ items, pathname }: { items: MobileNavItem[]; pathname: string }) {
  const navRef = useRef<HTMLElement>(null);

  useLayoutEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    const root = document.documentElement;
    root.dataset.sectionRail = "true";
    const viewport = window.visualViewport;
    let frame: number | null = null;
    const place = () => {
      frame = null;
      const segments = readViewportSegments();
      const box = computeRailBox(
        viewport
          ? { offsetTop: viewport.offsetTop, offsetLeft: viewport.offsetLeft, width: viewport.width, height: viewport.height }
          : { offsetTop: 0, offsetLeft: 0, width: window.innerWidth, height: window.innerHeight },
        root.clientWidth || window.innerWidth,
        segments,
      );
      nav.style.top = `${box.top}px`;
      nav.style.height = `${box.height}px`;
      nav.style.right = `${box.right}px`;
      if (segments.length > 1) nav.dataset.segmented = "true";
      else delete nav.dataset.segmented;
      // The rail's background reaches the bottom of the physical screen even if the browser reports a
      // shorter viewport; its sections stay inside the measured box.
      const screenHeight = window.screen ? Math.max(window.screen.height, window.screen.width) : 0;
      nav.style.setProperty("--section-rail-backdrop-height", `${Math.max(box.height, screenHeight)}px`);
    };
    const schedule = () => {
      if (frame === null) frame = requestAnimationFrame(place);
    };
    place();
    viewport?.addEventListener("resize", schedule);
    viewport?.addEventListener("scroll", schedule);
    window.addEventListener("resize", schedule);
    window.screen?.orientation?.addEventListener?.("change", schedule);
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      viewport?.removeEventListener("resize", schedule);
      viewport?.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      window.screen?.orientation?.removeEventListener?.("change", schedule);
      delete root.dataset.sectionRail;
    };
  }, []);

  return (
    <nav ref={navRef} className="section-rail bg-muted md:hidden" data-section-rail="" aria-label="Mobile navigation">
      <ul className="section-rail-list">
        {items.map(item => (
          <li key={item.key}>
            <NavItem item={item} pathname={pathname} className="section-rail-item rounded-md font-medium transition-colors" />
          </li>
        ))}
        <li>
          <button
            type="button"
            className="section-rail-item rounded-md text-muted-foreground transition-colors hover:text-foreground"
            aria-label="Edit sections"
            onClick={() => setSectionRailEditorOpen(true)}
          >
            <SlidersHorizontal className="h-(--sz-18px) w-(--sz-18px)" aria-hidden />
            <span className="truncate">Edit</span>
          </button>
        </li>
      </ul>
    </nav>
  );
}
