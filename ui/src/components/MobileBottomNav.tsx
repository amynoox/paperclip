import { useCoordinatorWorkspaceEnabled } from "@/hooks/useCoordinatorWorkspaceEnabled";
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useCoordinatorAttentionCount } from "@/hooks/useCoordinatorAttentionCount";
import { NavLink, useActiveCompanyPrefix, useLocation, useNavigate } from "@/lib/router";
import {
  House,
  CircleCheck,
  SquarePen,
  Users,
  MessageCircle,
  Inbox,
  MoreHorizontal,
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
import { useAgentChatNavigation } from "@/hooks/useAgentChatNavigation";
import { usePinnedNavigation } from "@/hooks/usePinnedNavigation";
import { useSectionRailMode, readViewportSegments } from "@/hooks/useSectionRailMode";
import { useSectionSwipe } from "@/hooks/useSectionSwipe";
import { Badge } from "@/components/ui/badge";
import { Flyout, FlyoutContent, FlyoutTrigger } from "@/components/ui/flyout";
import { activeSectionIndex, computeRailBox, setSectionRailSettingsOpen } from "@/lib/section-rail";
import { buildPinnedNavigationItems, MoreDestinationsList, useMoreDestinations } from "./MoreDestinations";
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

function link(to: string, label: string, icon: typeof House, badge?: number): MobileNavLinkItem {
  return { type: "link", key: to, to, label, icon, badge };
}

export function MobileBottomNav({ visible, rail: railProp, swipeBlocked = false }: MobileBottomNavProps) {
  const location = useLocation();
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

  if (rail) {
    return (
      <>
        <SectionRail items={items} swipeBlocked={swipeBlocked} />
        <SectionRailSettings />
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
      <SectionRailSettings />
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

function PinnedRailItem({ to, label, icon }: { to: string; label: string; icon: ReactNode }) {
  return (
    <NavLink
      to={to}
      state={SIDEBAR_SCROLL_RESET_STATE}
      className={({ isActive }) => cn("section-rail-item rounded-md font-medium transition-colors", isActive ? "text-foreground" : "text-muted-foreground hover:text-foreground")}
    >
      <span className="section-rail-pin-icon" aria-hidden>{icon}</span>
      <span className="truncate">{label}</span>
    </NavLink>
  );
}

/**
 * STUDIO-0115: the sections as a column on the right edge: the original sections, a divider, every page
 * pinned from "More" (the same pinned list and the same More menu as the desktop's left menu), and More
 * itself kept at the bottom. The column scrolls when the sections do not fit. Its box follows the visual
 * viewport (and one viewport segment when the screen reports a fold), never the layout viewport's bottom,
 * so it cannot end up in the middle of a screen whose layout viewport is shorter than the screen. While it
 * is shown, the page reserves its width on the right (index.css).
 */
function SectionRail({ items, swipeBlocked }: { items: MobileNavItem[]; swipeBlocked: boolean }) {
  const navRef = useRef<HTMLElement>(null);
  const location = useLocation();
  const navigate = useNavigate();
  const companyPrefix = useActiveCompanyPrefix();
  const { userId, agents } = useAgentChatNavigation();
  const pinnedNavigation = usePinnedNavigation(userId);
  const { builtInDestinations, pluginDestinations, destinations } = useMoreDestinations();
  const [moreOpen, setMoreOpen] = useState(false);

  // A pinned page that is already an original section appears once. The rail holds pages and agent chats:
  // the left menu's task and project pins are not built here (no tasks or projects are passed).
  const pinned = useMemo(() => {
    const core = new Set(items.map(item => item.key));
    return buildPinnedNavigationItems(pinnedNavigation.pins, agents.data ?? [], destinations)
      .flatMap(item => "to" in item && !core.has(item.key) && !core.has(item.to) ? [item] : []);
  }, [items, pinnedNavigation.pins, agents.data, destinations]);

  const links = useMemo(() => [
    ...items.flatMap(item => item.type === "link" ? [{ to: item.to }] : []),
    ...pinned.map(item => ({ to: item.to })),
  ], [items, pinned]);
  const onSwipe = useCallback((direction: "next" | "previous") => {
    const index = activeSectionIndex(links, location.pathname, companyPrefix);
    if (index < 0) return;
    const target = links[direction === "next" ? index + 1 : index - 1];
    if (target) navigate(target.to, { state: SIDEBAR_SCROLL_RESET_STATE });
  }, [links, location.pathname, companyPrefix, navigate]);
  useSectionSwipe(!swipeBlocked && !moreOpen, onSwipe);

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
      // The rail's backdrop reaches the bottom of the physical screen even if the browser reports a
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
    <nav ref={navRef} className="section-rail bg-muted" data-section-rail="" aria-label="Mobile navigation">
      <ul className="section-rail-list">
        {items.map(item => (
          <li key={item.key}>
            <NavItem item={item} pathname={location.pathname} className="section-rail-item rounded-md font-medium transition-colors" />
          </li>
        ))}
        {pinned.length > 0 ? <li role="separator" aria-label="Pinned" className="section-rail-divider" /> : null}
        {pinned.map(item => (
          <li key={item.key}>
            <PinnedRailItem to={item.to} label={item.label} icon={item.icon} />
          </li>
        ))}
      </ul>
      <div className="section-rail-footer">
        <Flyout open={moreOpen} onOpenChange={setMoreOpen}>
          <FlyoutTrigger asChild>
            <button type="button" aria-label="More workspace pages" className="section-rail-item rounded-md text-muted-foreground transition-colors hover:text-foreground">
              <MoreHorizontal className="h-(--sz-18px) w-(--sz-18px)" aria-hidden />
              <span className="truncate">More</span>
            </button>
          </FlyoutTrigger>
          <FlyoutContent side="left" align="end" sideOffset={6} collisionPadding={8} className="section-rail-more-menu w-56 p-1" aria-label="More workspace pages">
            <MoreDestinationsList
              destinations={destinations}
              builtInCount={builtInDestinations.length}
              pluginCount={pluginDestinations.length}
              pins={pinnedNavigation.pins}
              canPin={pinnedNavigation.canPin}
              onTogglePin={pinnedNavigation.toggle}
              onNavigate={() => setMoreOpen(false)}
            />
            {pinnedNavigation.error ? <p role="alert" className="px-2 py-1.5 text-xs text-destructive">{pinnedNavigation.error}</p> : null}
            <div role="separator" className="my-1 border-t border-border" />
            <button
              type="button"
              className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => {
                setMoreOpen(false);
                setSectionRailSettingsOpen(true);
              }}
            >
              <SlidersHorizontal className="size-4 shrink-0 text-muted-foreground" aria-hidden />
              Section rail settings
            </button>
          </FlyoutContent>
        </Flyout>
      </div>
    </nav>
  );
}
