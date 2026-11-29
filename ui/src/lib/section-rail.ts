/**
 * STUDIO-0115: the section rail on the right edge of a phone-width screen.
 *
 * Everything here is plain data and functions so the decision, the stored
 * choices and the swipe rules can be tested without a browser. The hook
 * `useSectionRailMode` and the rail component read the browser and call these.
 */
import {
  Activity,
  Bell,
  BookOpen,
  Bot,
  Calendar,
  ChartColumn,
  Cpu,
  Database,
  Folder,
  LayoutDashboard,
  ListChecks,
  MessageSquare,
  Monitor,
  Network,
  Puzzle,
  Search,
  Server,
  Settings,
  Shield,
  Users,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import { PLUGIN_UI_SLOT_DEFAULT_ICON, type PluginUiSlotIcon } from "@paperclipai/shared";

export type SectionRailSetting = "auto" | "on" | "off";

export const SECTION_RAIL_SETTING_KEY = "paperclip.sectionRail.mode";
export const SECTION_RAIL_ITEMS_KEY = "paperclip.sectionRail.items";
/** Set once this device has shown a rail-shaped screen; Automatic then keeps the rail on its narrow screen too. */
export const SECTION_RAIL_DEVICE_KEY = "paperclip.sectionRail.device";

/** Window width / height at or above which a portrait phone-width window is wider than an ordinary phone. */
export const SECTION_RAIL_ASPECT_THRESHOLD = 0.6;

export interface SectionRailScreen {
  /** The existing mobile layout decision (below the md breakpoint). */
  isMobile: boolean;
  width: number;
  height: number;
  /** Number of viewport segments the browser reports (1 when it reports none). */
  segmentCount: number;
  /** `navigator.devicePosture.type` when the browser has it. */
  posture?: string | null;
  /** This device already showed a rail-shaped screen (stored on the device). */
  knownRailDevice?: boolean;
}

/** Whether the screen itself calls for the rail, before the setting and the device memory. */
export function screenCallsForRail(screen: Omit<SectionRailScreen, "knownRailDevice">): boolean {
  if (!screen.isMobile) return false;
  if (screen.segmentCount > 1) return true;
  if (screen.posture === "folded") return true;
  if (!(screen.width > 0) || !(screen.height > 0)) return false;
  return screen.width / screen.height >= SECTION_RAIL_ASPECT_THRESHOLD;
}

/**
 * Whether this screen shape marks the device as one of the rail class (a portrait window wider than an
 * ordinary phone, viewport segments, a folded posture). A landscape phone is not remembered: it is
 * rail-shaped only while it is turned.
 */
export function screenMarksRailDevice(screen: Omit<SectionRailScreen, "knownRailDevice">): boolean {
  if (!screen.isMobile) return false;
  if (screen.segmentCount > 1 || screen.posture === "folded") return true;
  if (!(screen.width > 0) || !(screen.height > 0)) return false;
  const ratio = screen.width / screen.height;
  return ratio >= SECTION_RAIL_ASPECT_THRESHOLD && ratio < 1;
}

/** The final decision: On and Off force it; Automatic follows the screen and the device memory. */
export function shouldUseSectionRail(screen: SectionRailScreen, setting: SectionRailSetting): boolean {
  if (!screen.isMobile) return false;
  if (setting === "on") return true;
  if (setting === "off") return false;
  return screenCallsForRail(screen) || Boolean(screen.knownRailDevice);
}

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

function readKey(key: string): string | null {
  try {
    return storage()?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function writeKey(key: string, value: string | null) {
  try {
    const store = storage();
    if (!store) return;
    if (value === null) store.removeItem(key);
    else store.setItem(key, value);
  } catch {
    // Private mode or blocked storage: the choice lasts for this page only.
  }
}

export function parseSectionRailSetting(value: unknown): SectionRailSetting {
  return value === "on" || value === "off" ? value : "auto";
}

/** Stored section keys, or null for "the original sections". Unknown entries are dropped. */
export function parseSectionRailItems(value: string | null): string[] | null {
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return null;
    const keys = parsed.filter((item): item is string => typeof item === "string" && item.length > 0 && item.length < 200);
    return [...new Set(keys)];
  } catch {
    return null;
  }
}

interface SectionRailState {
  setting: SectionRailSetting;
  items: string[] | null;
  knownDevice: boolean;
  editorOpen: boolean;
}

let state: SectionRailState | null = null;
const listeners = new Set<() => void>();

function load(): SectionRailState {
  return {
    setting: parseSectionRailSetting(readKey(SECTION_RAIL_SETTING_KEY)),
    items: parseSectionRailItems(readKey(SECTION_RAIL_ITEMS_KEY)),
    knownDevice: readKey(SECTION_RAIL_DEVICE_KEY) === "1",
    editorOpen: false,
  };
}

export function getSectionRailState(): SectionRailState {
  if (!state) state = load();
  return state;
}

function update(next: Partial<SectionRailState>) {
  state = { ...getSectionRailState(), ...next };
  for (const listener of listeners) listener();
}

export function subscribeSectionRail(listener: () => void) {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key && event.key.startsWith("paperclip.sectionRail.")) {
      state = { ...load(), editorOpen: getSectionRailState().editorOpen };
      listener();
    }
  };
  if (typeof window !== "undefined") window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    if (typeof window !== "undefined") window.removeEventListener("storage", onStorage);
  };
}

export function setSectionRailSetting(setting: SectionRailSetting) {
  writeKey(SECTION_RAIL_SETTING_KEY, setting === "auto" ? null : setting);
  update({ setting });
}

export function setSectionRailItems(items: string[] | null) {
  writeKey(SECTION_RAIL_ITEMS_KEY, items === null ? null : JSON.stringify(items));
  update({ items: items === null ? null : [...new Set(items)] });
}

export function rememberSectionRailDevice() {
  if (getSectionRailState().knownDevice) return;
  writeKey(SECTION_RAIL_DEVICE_KEY, "1");
  update({ knownDevice: true });
}

export function forgetSectionRailDevice() {
  writeKey(SECTION_RAIL_DEVICE_KEY, null);
  update({ knownDevice: false });
}

export function setSectionRailEditorOpen(editorOpen: boolean) {
  update({ editorOpen });
}

/** Test helper: forget the in-memory copy so the next read comes from storage. */
export function resetSectionRailStateForTests() {
  state = null;
}

/** A section the rail may show. `key` is stored; `to` is where a link goes. */
export interface SectionRailCandidate {
  key: string;
  label: string;
  icon: LucideIcon;
  /** Present for links; absent for the New task action. */
  to?: string;
}

/** The rail's sections in the stored order, or the original ones when nothing is stored. */
export function resolveSectionRailItems<T extends SectionRailCandidate>(
  stored: readonly string[] | null,
  defaults: readonly T[],
  candidates: readonly T[],
): T[] {
  if (stored === null) return [...defaults];
  const byKey = new Map<string, T>();
  for (const item of [...defaults, ...candidates]) if (!byKey.has(item.key)) byKey.set(item.key, item);
  return stored.flatMap(key => {
    const item = byKey.get(key);
    return item ? [item] : [];
  });
}

const PLUGIN_ICON_COMPONENTS: Record<PluginUiSlotIcon, LucideIcon> = {
  monitor: Monitor,
  server: Server,
  cpu: Cpu,
  search: Search,
  bot: Bot,
  activity: Activity,
  database: Database,
  network: Network,
  wrench: Wrench,
  shield: Shield,
  "book-open": BookOpen,
  bell: Bell,
  calendar: Calendar,
  "chart-column": ChartColumn,
  "layout-dashboard": LayoutDashboard,
  "list-checks": ListChecks,
  "message-square": MessageSquare,
  folder: Folder,
  users: Users,
  settings: Settings,
  puzzle: Puzzle,
};

/** A plugin slot's declared icon name as a component; anything else is the default puzzle. */
export function pluginSlotIcon(name: unknown): LucideIcon {
  return typeof name === "string" && Object.prototype.hasOwnProperty.call(PLUGIN_ICON_COMPONENTS, name)
    ? PLUGIN_ICON_COMPONENTS[name as PluginUiSlotIcon]
    : PLUGIN_ICON_COMPONENTS[PLUGIN_UI_SLOT_DEFAULT_ICON];
}

/** The first route segment of a path, without the company prefix. */
export function sectionRootOf(path: string, companyPrefix?: string | null): string {
  const segments = path.split(/[?#]/)[0]!.split("/").filter(Boolean);
  if (companyPrefix && segments[0]?.toUpperCase() === companyPrefix.toUpperCase() && segments.length > 0) segments.shift();
  return (segments[0] ?? "").toLowerCase();
}

/** Index of the rail link the current page belongs to, or -1. */
export function activeSectionIndex(links: readonly { to: string }[], pathname: string, companyPrefix?: string | null): number {
  const root = sectionRootOf(pathname, companyPrefix);
  if (!root) return -1;
  return links.findIndex(link => sectionRootOf(link.to, companyPrefix) === root);
}

export const SECTION_SWIPE_MIN_DISTANCE = 72;
export const SECTION_SWIPE_MAX_DURATION_MS = 800;
/** Vertical travel allowed per unit of horizontal travel (about 27 degrees). */
export const SECTION_SWIPE_MAX_SLOPE = 0.5;
/** Edges kept for the browser's own back/forward gestures. */
export const SECTION_SWIPE_EDGE_GUARD = 32;

export interface SwipeSample {
  x: number;
  y: number;
  time: number;
}

/** "next" for a clear swipe to the left, "previous" for one to the right, null for anything else. */
export function classifySectionSwipe(start: SwipeSample, end: SwipeSample): "next" | "previous" | null {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const duration = end.time - start.time;
  if (!(duration >= 0) || duration > SECTION_SWIPE_MAX_DURATION_MS) return null;
  if (Math.abs(dx) < SECTION_SWIPE_MIN_DISTANCE) return null;
  if (Math.abs(dy) > Math.abs(dx) * SECTION_SWIPE_MAX_SLOPE) return null;
  return dx < 0 ? "next" : "previous";
}

const SWIPE_BLOCKING_SELECTOR = [
  "input",
  "textarea",
  "select",
  "pre",
  "code",
  "table",
  "[contenteditable]:not([contenteditable='false'])",
  "[role='slider']",
  "[role='dialog']",
  "[role='menu']",
  "[role='listbox']",
  "[data-no-section-swipe]",
  "[data-section-rail]",
].join(",");

/**
 * Whether a touch starting on `target` must be left alone: editable text, code, tables, dialogs, the rail,
 * and any element that can scroll sideways (carousels, wide tables, code blocks).
 */
export function swipeStartIsBlocked(target: EventTarget | null, x: number, viewportWidth: number): boolean {
  if (x < SECTION_SWIPE_EDGE_GUARD || x > viewportWidth - SECTION_SWIPE_EDGE_GUARD) return true;
  if (!(target instanceof Element)) return false;
  if (target.closest(SWIPE_BLOCKING_SELECTOR)) return true;
  for (let node: Element | null = target; node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
    if (node.scrollWidth > node.clientWidth + 1) {
      const overflowX = getComputedStyle(node).overflowX;
      if (overflowX === "auto" || overflowX === "scroll") return true;
    }
  }
  return false;
}

export interface RailBox {
  top: number;
  height: number;
  right: number;
}

export interface SegmentRect {
  top: number;
  left: number;
  width: number;
  height: number;
}

/**
 * Where the rail goes: along the right edge of the visual viewport, and when the screen reports several
 * segments, inside one of them (the right one when they are side by side, the top one when they are
 * stacked), so nothing sits on the fold.
 */
export function computeRailBox(viewport: { offsetTop: number; offsetLeft: number; width: number; height: number }, layoutWidth: number, segments: readonly SegmentRect[]): RailBox {
  let top = viewport.offsetTop;
  let height = viewport.height;
  let rightEdge = viewport.offsetLeft + viewport.width;
  if (segments.length > 1) {
    const sorted = [...segments].sort((a, b) => a.top - b.top || a.left - b.left);
    const stacked = sorted[1]!.top >= sorted[0]!.top + sorted[0]!.height - 1;
    const chosen = stacked ? sorted[0]! : [...segments].sort((a, b) => b.left - a.left)[0]!;
    top = viewport.offsetTop + chosen.top;
    height = chosen.height;
    rightEdge = viewport.offsetLeft + chosen.left + chosen.width;
  }
  return {
    top: Math.max(0, Math.round(top)),
    height: Math.max(0, Math.round(height)),
    right: Math.max(0, Math.round(layoutWidth - rightEdge)),
  };
}

/** Pages a section may point to besides the original ones: the same list as the left menu's "More". */
export const SECTION_RAIL_EXTRA_PAGES: readonly SectionRailCandidate[] = [
  { key: "/search", to: "/search", label: "Search", icon: Search },
  { key: "/dashboard", to: "/dashboard", label: "Dashboard", icon: LayoutDashboard },
  { key: "/projects", to: "/projects", label: "Projects", icon: Folder },
  { key: "/routines", to: "/routines", label: "Routines", icon: ListChecks },
  { key: "/artifacts", to: "/artifacts", label: "Artifacts", icon: Database },
  { key: "/agents/all", to: "/agents/all", label: "Agents", icon: Bot },
  { key: "/skills", to: "/skills", label: "Skills", icon: BookOpen },
  { key: "/apps", to: "/apps", label: "Connectors", icon: Network },
  { key: "/activity", to: "/activity", label: "Audit", icon: Activity },
  { key: "/settings", to: "/settings", label: "Settings", icon: Settings },
];

interface PluginPageSlot {
  type?: unknown;
  displayName?: unknown;
  routePath?: unknown;
  order?: unknown;
  icon?: unknown;
}

/**
 * The pages plugins add (`page` slots with a `routePath`), as rail candidates: the slot's name, its declared
 * icon (default puzzle), and a link already carrying the company prefix (the router's own prefixing would
 * read a plugin route such as `/machines` as a company). A key another section already uses is skipped.
 * Without a company prefix there is no plugin candidate.
 */
export function buildPluginRailSections(
  contributions: readonly { displayName?: unknown; slots?: unknown }[] | undefined,
  takenKeys: Iterable<string>,
  companyPrefix: string | null | undefined,
): SectionRailCandidate[] {
  const prefix = typeof companyPrefix === "string" ? companyPrefix.trim().toUpperCase() : "";
  if (!prefix) return [];
  const used = new Set(takenKeys);
  const entries: SectionRailCandidate[] = [];
  for (const contribution of Array.isArray(contributions) ? contributions : []) {
    const slots = Array.isArray(contribution?.slots) ? (contribution.slots as PluginPageSlot[]) : [];
    const pages = slots
      .filter(slot => slot && slot.type === "page" && typeof slot.routePath === "string" && slot.routePath.trim())
      .sort((a, b) => (typeof a.order === "number" ? a.order : Number.MAX_SAFE_INTEGER) - (typeof b.order === "number" ? b.order : Number.MAX_SAFE_INTEGER));
    for (const page of pages) {
      const route = (page.routePath as string).trim().replace(/^\/+/, "");
      const key = `/${route}`;
      if (used.has(key)) continue;
      const label = (typeof page.displayName === "string" && page.displayName.trim())
        || (typeof contribution.displayName === "string" && contribution.displayName.trim())
        || route;
      used.add(key);
      entries.push({ key, to: `/${prefix}${key}`, label, icon: pluginSlotIcon(page.icon) });
    }
  }
  return entries.sort((a, b) => a.label.localeCompare(b.label));
}
