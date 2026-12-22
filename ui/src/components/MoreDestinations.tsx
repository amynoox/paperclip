import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { Boxes, Folder, History, LayoutDashboard, Network, Repeat, Search, Settings, Unplug, type LucideIcon } from "lucide-react";
import type { Agent, IssueSummary, Project } from "@paperclipai/shared";
import { instanceSettingsApi } from "@/api/instanceSettings";
import { pluginsApi, type PluginUiContribution } from "@/api/plugins";
import { useResponsibilitiesEnabled } from "@/hooks/useResponsibilitiesEnabled";
import { projectPinKey } from "@/hooks/usePinnedNavigation";
import { queryKeys } from "@/lib/queryKeys";
import { normalizeCompanyPrefix } from "@/lib/company-routes";
import { Link, useActiveCompanyPrefix } from "@/lib/router";
import { pluginSlotIcon } from "@/lib/section-rail";
import { taskStatusIconProps } from "@/lib/task-status-presentation";
import { agentRouteRef } from "@/lib/utils";
import { AgentAvatar } from "./AgentAvatar";
import { agentChatPinKey } from "./AgentChatPin";
import { NavigationPinButton } from "./NavigationPinButton";
import type { PinnedNavigationItem } from "./PinnedNavigationList";
import { recentTaskPathRef } from "./RecentTaskNavItem";
import { StatusIcon } from "./StatusIcon";

/*
 * The destinations of the coordinator's "More" menu and of the pinned list, shared by the left menu
 * (CoordinatorSidebar) and, since STUDIO-0115, by the section rail of a phone, so both offer the same pages
 * and pin them the same way.
 */

export const moreDestinations = [
  { label: "Search", to: "/search", icon: Search },
  { label: "Dashboard", to: "/dashboard", icon: LayoutDashboard },
  { label: "Projects", to: "/projects", icon: Folder },
  { label: "Routines", to: "/routines", icon: Repeat },
  { label: "Artifacts", to: "/artifacts", icon: Boxes },
  { label: "Agents", to: "/agents/all", icon: Network },
  { label: "Skills", to: "/skills", icon: Boxes },
  { label: "Plugins", to: "/apps", icon: Unplug },
  { label: "Audit", to: "/activity", icon: History },
  { label: "Settings", to: "/settings", icon: Settings },
] as const;

/** `to` is the destination's key (and its pin). `href`, when set, is the link to render in its place. */
export type MoreDestination = { label: string; to: string; icon: LucideIcon; href?: string };
// The pages above "More" (Dashboard when responsibilities is home, Chat, Tasks, Inbox), and the classic
// dashboard, which leaves More while responsibilities is home: a plugin page of the same path would never be reached.
const primaryDestinations = [{ to: "/responsibilities" }, { to: "/dashboard" }, { to: "/chats" }, { to: "/issues" }, { to: "/decisions" }] as const;

const taskPinKey = (companyId: string, id: string) => `task:${companyId}:${id}`;

/**
 * STUDIO-0081: the pages plugins add to the workspace, as destinations of the "More" menu.
 * One entry per plugin that declares both a page with a route (`type: "page"`, `routePath`) and an entry
 * for the left menu (`type: "sidebar"`): the label is that entry's name, the link is the page's route. The
 * contributions list holds ready plugins only, so the entry appears and disappears with the plugin. A path
 * that a built-in page or another plugin already uses is skipped. The plugin's own code is not loaded here:
 * only its declaration is read. The server validates a manifest when a plugin is installed (a slot has a name,
 * a route is one segment without a slash); this function still never throws on a declaration that lacks them,
 * because an error here would take the whole left menu down: such an entry is named after the page or the
 * plugin, or skipped.
 *
 * The link. A plugin page is served at `/<company prefix>/<routePath>`, and the router's own prefixing only
 * knows the host's roots: it would take `/machines` for a company named MACHINES. So the entry carries its
 * link already prefixed (`href`), as the host does for Cases links, while its key stays `/<routePath>`: a pin
 * holds no company and is rendered with the prefix of the company on screen. While that company is not known
 * (a first render, a page outside any company) there is no plugin entry and no plugin pin at all: its link
 * could only be the bare path.
 */
export function buildPluginMoreDestinations(contributions: readonly PluginUiContribution[] | undefined, taken: readonly { to: string }[], companyPrefix?: string | null): MoreDestination[] {
  const used = new Set([...primaryDestinations, ...taken].map(item => item.to));
  const first = <T extends { order?: number }>(slots: T[]) => [...slots].sort((a, b) => (a.order ?? Number.MAX_SAFE_INTEGER) - (b.order ?? Number.MAX_SAFE_INTEGER))[0];
  const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
  const routeOf = (slot: { routePath?: unknown }) => text(slot.routePath).replace(/^\/+/, "");
  const prefix = text(companyPrefix) ? normalizeCompanyPrefix(text(companyPrefix)) : "";
  if (!prefix) return [];
  const entries: MoreDestination[] = [];
  for (const contribution of Array.isArray(contributions) ? contributions : []) {
    const slots: PluginUiContribution["slots"] = Array.isArray(contribution?.slots) ? contribution.slots.filter(Boolean) : [];
    const page = first(slots.filter(slot => slot.type === "page" && routeOf(slot)));
    const menu = first(slots.filter(slot => slot.type === "sidebar"));
    if (!page || !menu) continue;
    const label = text(menu.displayName) || text(page.displayName) || text(contribution.displayName);
    if (!label) continue;
    const to = `/${routeOf(page)}`;
    if (used.has(to)) continue;
    used.add(to);
    // STUDIO-0115: the page's declared icon (closed list), else the menu entry's, else the puzzle.
    entries.push({ label, to, icon: pluginSlotIcon(page.icon ?? menu.icon), href: `/${prefix}${to}` });
  }
  return entries.sort((a, b) => a.label.localeCompare(b.label));
}

export function buildPinnedNavigationItems(
  pins: readonly string[],
  agents: readonly Agent[],
  destinations: readonly { to: string; label: string; icon: LucideIcon; href?: string }[],
  tasks: readonly IssueSummary[] = [],
  projects: readonly Project[] = [],
): PinnedNavigationItem[] {
  if (!pins.length) return [];
  const keys = new Set(pins);
  const items = new Map<string, PinnedNavigationItem>(destinations.map(item => [item.to, { key: item.to, to: item.href ?? item.to, label: item.label, icon: <item.icon className="size-4" /> }]));
  for (const agent of agents) {
    const key = agentChatPinKey(agent.companyId, agent.id);
    if (keys.has(key)) items.set(key, { key, to: `/chats/${encodeURIComponent(agentRouteRef(agent))}`, label: agent.name, icon: <AgentAvatar agent={agent} size={16} /> });
  }
  for (const task of tasks) {
    const key = taskPinKey(task.companyId, task.id);
    if (keys.has(key)) items.set(key, { key, to: `/issues/${recentTaskPathRef(task)}`, label: task.title, icon: <StatusIcon {...taskStatusIconProps(task)} />, task });
  }
  for (const project of projects) {
    const key = projectPinKey(project);
    if (keys.has(key)) items.set(key, { key, label: project.name, project });
  }
  return pins.flatMap(key => {
    const item = items.get(key);
    return item ? [item] : [];
  });
}

/**
 * The "More" destinations: the built-in pages (Cases when enabled) then the plugin pages. Responsibilities
 * (experimental) is home, named Dashboard, and leads Chat, Tasks and Inbox: the classic dashboard then leaves
 * More, one Dashboard at a time.
 */
export function useMoreDestinations() {
  const { data: experimental } = useQuery({
    queryKey: queryKeys.instance.experimentalSettings,
    queryFn: () => instanceSettingsApi.getExperimental(),
  });
  const { enabled: responsibilitiesHome } = useResponsibilitiesEnabled();
  const builtInDestinations = useMemo<MoreDestination[]>(() => {
    const base: MoreDestination[] = responsibilitiesHome
      ? moreDestinations.filter((item) => item.to !== "/dashboard")
      : [...moreDestinations];
    return experimental?.enableCases ? [...base, { label: "Cases", to: "/cases", icon: Boxes }] : base;
  }, [experimental?.enableCases, responsibilitiesHome]);
  // STUDIO-0081: the same list every plugin outlet reads (ready plugins only). While it loads, or when the
  // server does not answer, there is no plugin entry; a pin kept for one is simply not shown until it is back.
  const { data: pluginContributions } = useQuery({
    queryKey: queryKeys.plugins.uiContributions,
    queryFn: () => pluginsApi.listUiContributions(),
  });
  const companyPrefix = useActiveCompanyPrefix();
  const pluginDestinations = useMemo(() => buildPluginMoreDestinations(pluginContributions, builtInDestinations, companyPrefix), [pluginContributions, builtInDestinations, companyPrefix]);
  const destinations = useMemo<MoreDestination[]>(() => [...builtInDestinations, ...pluginDestinations], [builtInDestinations, pluginDestinations]);
  return { builtInDestinations, pluginDestinations, destinations };
}

/** The rows of the "More" menu: each page's link and its Pin/Unpin button. */
export function MoreDestinationsList({ destinations, builtInCount, pluginCount, pins, canPin, onTogglePin, onNavigate }: {
  destinations: readonly MoreDestination[];
  builtInCount: number;
  pluginCount: number;
  pins: readonly string[];
  canPin: boolean;
  onTogglePin: (to: string) => void;
  onNavigate: () => void;
}) {
  const controls = useMemo(() => ({ keys: new Set(pins), canPin, toggle: onTogglePin }), [pins, canPin, onTogglePin]);
  return <>
    {destinations.map(({ label, to, icon: Icon, href }, index) => <div key={to}>
      {index === 6 || index === 10 || (pluginCount > 0 && index === builtInCount) ? <div role="separator" className="my-1 border-t border-border" /> : null}
      <div className="group/navigation-pin relative flex items-center rounded-sm transition-colors hover:bg-accent">
        <Link to={href ?? to} onClick={onNavigate} className="flex min-w-0 flex-1 items-center gap-2 rounded-sm px-2 py-1.5 pr-10 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <Icon className="size-4 shrink-0 text-muted-foreground" />{label}
        </Link>
        <NavigationPinButton pinKey={to} label={label} pins={controls} className="absolute right-0.5 top-1/2 size-8 -translate-y-1/2 rounded-sm opacity-0 transition-opacity group-hover/navigation-pin:opacity-100 group-focus-within/navigation-pin:opacity-100 pointer-coarse:opacity-100" />
      </div>
    </div>)}
  </>;
}
