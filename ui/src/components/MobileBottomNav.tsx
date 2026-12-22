import { useCoordinatorWorkspaceEnabled } from "@/hooks/useCoordinatorWorkspaceEnabled";
import { Fragment, useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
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
  RotateCcw,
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
import { useSectionRailMode, readSafeAreas, readViewportSegments } from "@/hooks/useSectionRailMode";
import { useSectionSwipe } from "@/hooks/useSectionSwipe";
import { Badge } from "@/components/ui/badge";
import { Flyout, FlyoutContent, FlyoutTrigger } from "@/components/ui/flyout";
import {
  activeSectionIndex,
  computeRailBox,
  moveSectionRailKey,
  orderSectionRailKeys,
  SECTION_RAIL_DRAG_DELAY_MS,
  SECTION_RAIL_DRAG_TOLERANCE_PX,
  setRailReservedEdges,
  setSectionRailSettingsOpen,
} from "@/lib/section-rail";
import { useSectionRailOrder } from "@/hooks/useSectionRailOrder";
import { DndContext, MouseSensor, TouchSensor, closestCenter, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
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

/**
 * Studio.37: one section of the rail that can be dragged to a new place. A short tap opens it, a swipe scrolls
 * the rail; only a finger (or the mouse button) resting SECTION_RAIL_DRAG_DELAY_MS on it lifts it. It moves
 * along the rail only.
 */
function SortableRailEntry({ id, children }: { id: string; children: ReactNode }) {
  const sortable = useSortable({ id, transition: null });
  const transform = sortable.transform ? { ...sortable.transform, x: 0, scaleX: 1, scaleY: 1 } : null;
  return (
    <li
      ref={sortable.setNodeRef}
      data-rail-entry={id}
      data-dragging={sortable.isDragging ? "true" : undefined}
      style={{ transform: CSS.Transform.toString(transform) }}
      className="section-rail-entry"
      {...sortable.listeners}
    >
      {children}
    </li>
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
 * itself kept at the bottom. The column scrolls when the sections do not fit. It runs from the top of the
 * screen to its bottom (fixed, top 0, bottom 0), in the status column on the right when the screen has
 * one; only a screen that reports a fold keeps it inside one viewport segment. While it is shown, the page
 * reserves its width on the right (index.css), in the phone layout and in the desktop layout below 1024 px.
 */
function SectionRail({ items, swipeBlocked }: { items: MobileNavItem[]; swipeBlocked: boolean }) {
  const navRef = useRef<HTMLElement>(null);
  const location = useLocation();
  const navigate = useNavigate();
  const companyPrefix = useActiveCompanyPrefix();
  const { userId, agents } = useAgentChatNavigation();
  const pinnedNavigation = usePinnedNavigation(userId);
  const railOrder = useSectionRailOrder(userId);
  const { builtInDestinations, pluginDestinations, destinations } = useMoreDestinations();
  const [moreOpen, setMoreOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const justDragged = useRef(false);

  // A pinned page that is already an original section appears once. The rail holds pages and agent chats:
  // the left menu's task and project pins are not built here (no tasks or projects are passed).
  const pinned = useMemo(() => {
    const core = new Set(items.map(item => item.key));
    return buildPinnedNavigationItems(pinnedNavigation.pins, agents.data ?? [], destinations)
      .flatMap(item => "to" in item && !core.has(item.key) && !core.has(item.to) ? [item] : []);
  }, [items, pinnedNavigation.pins, agents.data, destinations]);

  // The sections in the owner's order (studio.37): the original ones and the pinned ones in one list.
  type RailEntry = { key: string; core: MobileNavItem } | { key: string; pin: (typeof pinned)[number] };
  const entries = useMemo<RailEntry[]>(() => [
    ...items.map(item => ({ key: item.key, core: item })),
    ...pinned.map(item => ({ key: item.key, pin: item })),
  ], [items, pinned]);
  const order = useMemo(
    () => orderSectionRailKeys(entries.map(entry => entry.key), railOrder.order),
    [entries, railOrder.order],
  );
  const ordered = useMemo(() => {
    const byKey = new Map(entries.map(entry => [entry.key, entry]));
    return order.flatMap(key => byKey.get(key) ?? []);
  }, [entries, order]);
  const customOrder = railOrder.order.length > 0;

  const links = useMemo(() => ordered.flatMap(entry =>
    "core" in entry ? (entry.core.type === "link" ? [{ to: entry.core.to }] : []) : [{ to: entry.pin.to }],
  ), [ordered]);

  const sensors = useSensors(
    useSensor(TouchSensor, { activationConstraint: { delay: SECTION_RAIL_DRAG_DELAY_MS, tolerance: SECTION_RAIL_DRAG_TOLERANCE_PX } }),
    useSensor(MouseSensor, { activationConstraint: { delay: SECTION_RAIL_DRAG_DELAY_MS, tolerance: SECTION_RAIL_DRAG_TOLERANCE_PX } }),
  );
  const endDrag = () => {
    setDragging(false);
    // The tap that ends a drag must not open the section it ends on.
    justDragged.current = true;
    window.setTimeout(() => { justDragged.current = false; }, 350);
  };
  const onDragEnd = ({ active, over }: DragEndEvent) => {
    endDrag();
    if (!over || active.id === over.id) return;
    railOrder.save(moveSectionRailKey(order, String(active.id), String(over.id)));
  };
  const onSwipe = useCallback((direction: "next" | "previous") => {
    const index = activeSectionIndex(links, location.pathname, companyPrefix);
    if (index < 0) return;
    const target = links[direction === "next" ? index + 1 : index - 1];
    if (target) navigate(target.to, { state: SIDEBAR_SCROLL_RESET_STATE });
  }, [links, location.pathname, companyPrefix, navigate]);
  useSectionSwipe(!swipeBlocked && !moreOpen && !dragging, onSwipe);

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
      if (segments.length < 2) {
        // The stylesheet's box: the whole height of the screen, on the right edge.
        nav.style.removeProperty("top");
        nav.style.removeProperty("bottom");
        nav.style.removeProperty("height");
        nav.style.removeProperty("right");
        delete nav.dataset.segmented;
        return;
      }
      const box = computeRailBox(
        viewport
          ? { offsetTop: viewport.offsetTop, offsetLeft: viewport.offsetLeft, width: viewport.width, height: viewport.height }
          : { offsetTop: 0, offsetLeft: 0, width: window.innerWidth, height: window.innerHeight },
        root.clientWidth || window.innerWidth,
        segments,
      );
      nav.style.top = `${box.top}px`;
      nav.style.bottom = "auto";
      nav.style.height = `${box.height}px`;
      nav.style.right = `${box.right}px`;
      nav.dataset.segmented = "true";
    };
    // Floating menus keep clear of the rail and of a status column on the left (studio.37).
    const reserve = () => setRailReservedEdges(nav.getBoundingClientRect().width, readSafeAreas().left);
    const schedule = () => {
      if (frame === null) frame = requestAnimationFrame(() => { place(); reserve(); });
    };
    place();
    reserve();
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
      setRailReservedEdges(0, 0);
      delete root.dataset.sectionRail;
    };
  }, []);

  return (
    <nav ref={navRef} className="section-rail bg-muted" data-section-rail="" aria-label="Mobile navigation">
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        onDragStart={() => setDragging(true)}
        onDragEnd={onDragEnd}
        onDragCancel={endDrag}
      >
        <SortableContext items={order} strategy={verticalListSortingStrategy}>
          <ul
            className="section-rail-list"
            data-dragging={dragging ? "true" : undefined}
            onClickCapture={event => {
              if (!justDragged.current) return;
              event.preventDefault();
              event.stopPropagation();
            }}
            onContextMenu={event => event.preventDefault()}
          >
            {ordered.map((entry, index) => {
              // The divider between the original sections and the pinned ones stays while the order is the default.
              const divider = !customOrder && "pin" in entry && index > 0 && "core" in ordered[index - 1]!;
              return (
                <Fragment key={entry.key}>
                  {divider ? <li role="separator" aria-label="Pinned" className="section-rail-divider" /> : null}
                  <SortableRailEntry id={entry.key}>
                    {"core" in entry
                      ? <NavItem item={entry.core} pathname={location.pathname} className="section-rail-item rounded-md font-medium transition-colors" />
                      : <PinnedRailItem to={entry.pin.to} label={entry.pin.label} icon={entry.pin.icon} />}
                  </SortableRailEntry>
                </Fragment>
              );
            })}
          </ul>
        </SortableContext>
      </DndContext>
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
            {railOrder.error ? <p role="alert" className="px-2 py-1.5 text-xs text-destructive">{railOrder.error}</p> : null}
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
            {customOrder ? (
              <button
                type="button"
                className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => {
                  railOrder.reset();
                  setMoreOpen(false);
                }}
              >
                <RotateCcw className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                Reset section order
              </button>
            ) : null}
          </FlyoutContent>
        </Flyout>
      </div>
    </nav>
  );
}
