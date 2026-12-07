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
/** Set once this device has shown a rail-shaped screen; Automatic then keeps the rail on its narrow screen too. */
export const SECTION_RAIL_DEVICE_KEY = "paperclip.sectionRail.device";

/** Window width / height at or above which a portrait phone-width window is wider than an ordinary phone. */
export const SECTION_RAIL_ASPECT_THRESHOLD = 0.6;
/**
 * A side safe area (left or right) of this many CSS px or more on a screen narrower than
 * SECTION_RAIL_MAX_WIDTH marks a screen with a side status column (a folding phone, closed and open, or a
 * phone turned sideways): the rail goes in that column.
 */
export const SECTION_RAIL_SIDE_INSET_MIN = 20;
/** At or above this window width the rail never shows, even forced on: the desktop menu is enough. */
export const SECTION_RAIL_MAX_WIDTH = 1024;
/**
 * Test means for a browser that reports no safe areas (benches, desktop browsers): "top,right,bottom,left"
 * in CSS px, read at load and on each measure; the rail and its probe then use these values instead of
 * env(safe-area-inset-*). Absent: the browser's own values.
 */
export const SECTION_RAIL_TEST_INSETS_KEY = "paperclip.sectionRail.testInsets";

export interface SectionRailScreen {
  /** The existing mobile layout decision (below the md breakpoint). */
  isMobile: boolean;
  width: number;
  height: number;
  /** The larger of the left and right safe areas, measured by a hidden probe (0 when the browser gives none). */
  sideInset?: number;
  /** Number of viewport segments the browser reports (1 when it reports none). */
  segmentCount: number;
  /** `navigator.devicePosture.type` when the browser has it. */
  posture?: string | null;
  /** This device already showed a rail-shaped screen (stored on the device). */
  knownRailDevice?: boolean;
}

/** Whether the screen itself calls for the rail, before the setting and the device memory. */
export function screenCallsForRail(screen: Omit<SectionRailScreen, "knownRailDevice">): boolean {
  if (!(screen.width < SECTION_RAIL_MAX_WIDTH)) return false;
  if ((screen.sideInset ?? 0) >= SECTION_RAIL_SIDE_INSET_MIN) return true;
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

/**
 * The final decision. Never at SECTION_RAIL_MAX_WIDTH or wider. On and Off force it below that width, in the
 * phone layout and in the desktop layout. Automatic follows the screen: a side safe area, then, in the phone
 * layout only, segments, a folded posture, a portrait window wider than an ordinary phone, or the device memory.
 */
export function shouldUseSectionRail(screen: SectionRailScreen, setting: SectionRailSetting): boolean {
  if (!(screen.width < SECTION_RAIL_MAX_WIDTH)) return false;
  if (setting === "on") return true;
  if (setting === "off") return false;
  return screenCallsForRail(screen) || (screen.isMobile && Boolean(screen.knownRailDevice));
}

export interface SafeAreaInsets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

/** "top,right,bottom,left" in CSS px (or one number for the right side only); null when absent or malformed. */
export function parseTestInsets(value: string | null | undefined): SafeAreaInsets | null {
  if (!value) return null;
  const parts = value.split(",").map(part => Number(part.trim()));
  if (parts.some(part => !Number.isFinite(part) || part < 0)) return null;
  if (parts.length === 1) return { top: 0, right: parts[0]!, bottom: 0, left: 0 };
  if (parts.length !== 4) return null;
  const [top, right, bottom, left] = parts as [number, number, number, number];
  return { top, right, bottom, left };
}

/** The simulated safe areas stored on this device for tests, if any. */
export function readTestInsets(): SafeAreaInsets | null {
  return parseTestInsets(readKey(SECTION_RAIL_TEST_INSETS_KEY));
}

const INSET_VARIABLES = ["top", "right", "bottom", "left"] as const;

/**
 * Writes --section-rail-safe-<side> on the root: the simulated value when one is stored, else nothing, so
 * the stylesheet's default, env(safe-area-inset-<side>), applies.
 */
export function applyTestInsets(root: HTMLElement, insets: SafeAreaInsets | null) {
  for (const side of INSET_VARIABLES) {
    if (insets) root.style.setProperty(`--section-rail-safe-${side}`, `${insets[side]}px`);
    else root.style.removeProperty(`--section-rail-safe-${side}`);
  }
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

interface SectionRailState {
  setting: SectionRailSetting;
  knownDevice: boolean;
  settingsOpen: boolean;
}

let state: SectionRailState | null = null;
const listeners = new Set<() => void>();

function load(): SectionRailState {
  return {
    setting: parseSectionRailSetting(readKey(SECTION_RAIL_SETTING_KEY)),
    knownDevice: readKey(SECTION_RAIL_DEVICE_KEY) === "1",
    settingsOpen: false,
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
      state = { ...load(), settingsOpen: getSectionRailState().settingsOpen };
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

export function rememberSectionRailDevice() {
  if (getSectionRailState().knownDevice) return;
  writeKey(SECTION_RAIL_DEVICE_KEY, "1");
  update({ knownDevice: true });
}

export function forgetSectionRailDevice() {
  writeKey(SECTION_RAIL_DEVICE_KEY, null);
  update({ knownDevice: false });
}

/** Opens or closes the "Section rail" setting dialog (the rail's More menu and the account menu open it). */
export function setSectionRailSettingsOpen(settingsOpen: boolean) {
  update({ settingsOpen });
}

/** Test helper: forget the in-memory copy so the next read comes from storage. */
export function resetSectionRailStateForTests() {
  state = null;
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
  // The whole code block, its copy and wrap buttons included (they sit outside the <pre>), and any button.
  ".paperclip-markdown-codeblock",
  "button",
  // STUDIO-0129: every other control inside the content: the code block toolbar by name, controls drawn
  // by role (buttons, tabs, switches, check boxes, radios, menu entries, options, toolbars), labels and
  // disclosure summaries, and links inside rendered text (comments, descriptions, documents). Whole-row
  // links of a list (Tasks, Inbox) are not excluded: the swipe must still start on a list section.
  ".paperclip-markdown-codeblock-actions",
  "[role='button']",
  "[role='tab']",
  "[role='switch']",
  "[role='checkbox']",
  "[role='radio']",
  "[role='menuitem']",
  "[role='option']",
  "[role='toolbar']",
  "label",
  "summary",
  ".paperclip-markdown a[href]",
  "[contenteditable]:not([contenteditable='false'])",
  "[role='slider']",
  "[role='dialog']",
  "[role='menu']",
  "[role='listbox']",
  "[data-no-section-swipe]",
  // The rail itself, not <html>: the page also carries data-section-rail="true" on the root while the rail is on.
  "nav[data-section-rail]",
].join(",");

/**
 * STUDIO-0129: the element a touch starts on. A touch target can be a Text node (WebKit has reported the text
 * under the finger, such as the "Copy" label of a code block button, rather than its element). Such a target is
 * not an Element, and until now the selector above was then never consulted and the swipe went on. The text's
 * parent element is used instead.
 */
function swipeStartElement(target: EventTarget | null): Element | null {
  if (typeof Element !== "undefined" && target instanceof Element) return target;
  if (typeof Node !== "undefined" && target instanceof Node) return target.parentElement;
  return null;
}

/**
 * Whether a touch starting on `target` must be left alone: editable text, code, tables, dialogs, the rail,
 * and any element that can scroll sideways (carousels, wide tables, code blocks).
 */
export function swipeStartIsBlocked(target: EventTarget | null, x: number, viewportWidth: number): boolean {
  if (x < SECTION_SWIPE_EDGE_GUARD || x > viewportWidth - SECTION_SWIPE_EDGE_GUARD) return true;
  const element = swipeStartElement(target);
  if (!element) return false;
  if (element.closest(SWIPE_BLOCKING_SELECTOR)) return true;
  for (let node: Element | null = element; node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
    if (node.scrollWidth > node.clientWidth + 1) {
      const overflowX = getComputedStyle(node).overflowX;
      if (overflowX === "auto" || overflowX === "scroll") return true;
    }
  }
  return false;
}

/** What the browser reports about the screen, shown in the rail setting so one capture gives the real sizes. */
export interface RailScreenReport {
  innerWidth: number;
  innerHeight: number;
  visualWidth: number | null;
  visualHeight: number | null;
  visualOffsetTop: number | null;
  visualOffsetLeft: number | null;
  screenWidth: number;
  screenHeight: number;
  displayMode: "home screen" | "browser";
  segmentCount: number;
  posture: string | null;
  pixelRatio: number;
  railActive: boolean;
  /** The safe areas as the rail reads them (simulated when a test value is stored). */
  safeTop?: number;
  safeRight?: number;
  safeBottom?: number;
  safeLeft?: number;
  simulatedSafeAreas?: boolean;
}

const round1 = (value: number) => Math.round(value * 10) / 10;

/** One line, short enough for a capture: "window 466×678 · visual 466×331 @0,0 · screen 466×1012 · …". */
export function formatRailScreenReport(report: RailScreenReport): string {
  const visual = report.visualWidth === null || report.visualHeight === null
    ? "visual none"
    : `visual ${round1(report.visualWidth)}×${round1(report.visualHeight)} @${round1(report.visualOffsetLeft ?? 0)},${round1(report.visualOffsetTop ?? 0)}`;
  return [
    `window ${report.innerWidth}×${report.innerHeight}`,
    visual,
    `screen ${report.screenWidth}×${report.screenHeight}`,
    `safe ${round1(report.safeTop ?? 0)},${round1(report.safeRight ?? 0)},${round1(report.safeBottom ?? 0)},${round1(report.safeLeft ?? 0)}${report.simulatedSafeAreas ? " (test)" : ""}`,
    report.displayMode,
    `segments ${report.segmentCount}`,
    `posture ${report.posture ?? "none"}`,
    `dpr ${round1(report.pixelRatio)}`,
    `rail ${report.railActive ? "on" : "off"}`,
  ].join(" · ");
}

/**
 * Studio.37: the order of the rail's sections, chosen by the owner by drag and drop and kept on the device
 * for his account. Stored as the list of section keys; a section absent from it (a new pin) comes after the
 * ordered ones, in its default place; a key that no longer matches a section is dropped.
 */
export const SECTION_RAIL_ORDER_KEY_PREFIX = "paperclip.sectionRail.order.v1:";

export function sectionRailOrderKey(userId: string | null | undefined): string | null {
  return userId ? SECTION_RAIL_ORDER_KEY_PREFIX + encodeURIComponent(userId) : null;
}

export function parseSectionRailOrder(value: string | null | undefined): string[] {
  if (!value) return [];
  try {
    const entries: unknown = JSON.parse(value);
    return Array.isArray(entries) ? [...new Set(entries.filter((entry): entry is string => typeof entry === "string"))] : [];
  } catch {
    return [];
  }
}

/** The keys in the stored order first, then every other section in its default order. */
export function orderSectionRailKeys(defaultKeys: readonly string[], stored: readonly string[]): string[] {
  const known = new Set(defaultKeys);
  const ordered = [...new Set(stored)].filter(key => known.has(key));
  const placed = new Set(ordered);
  return [...ordered, ...defaultKeys.filter(key => !placed.has(key))];
}

/** Moves one key to the place of another (the drop target), as a drag and drop does. */
export function moveSectionRailKey(keys: readonly string[], activeKey: string, overKey: string): string[] {
  const from = keys.indexOf(activeKey);
  const to = keys.indexOf(overKey);
  if (from < 0 || to < 0 || from === to) return [...keys];
  const next = [...keys];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved!);
  return next;
}

/** How long a finger (or the mouse button) rests on a section before it can be dragged. */
export const SECTION_RAIL_DRAG_DELAY_MS = 400;
/** How far it may move during that rest: more, and it is a scroll of the rail, not a drag. */
export const SECTION_RAIL_DRAG_TOLERANCE_PX = 8;

/**
 * STUDIO-0115 (studio.37): the width the rail reserves on the right and the safe area it leaves on the left,
 * while it is shown (0 otherwise). Floating content that Radix places itself (menus, popovers, selects,
 * tooltips) adds them to its collision padding, so it never opens under the rail or a status column.
 */
let railReservedRight = 0;
let railReservedLeft = 0;

export function setRailReservedEdges(right: number, left: number) {
  railReservedRight = Number.isFinite(right) && right > 0 ? right : 0;
  railReservedLeft = Number.isFinite(left) && left > 0 ? left : 0;
}

export function getRailReservedEdges() {
  return { right: railReservedRight, left: railReservedLeft };
}

type CollisionPadding = number | Partial<Record<"top" | "right" | "bottom" | "left", number>>;

/** The caller's collision padding plus the rail's reserved edges; unchanged while no rail is shown. */
export function railCollisionPadding(padding?: CollisionPadding): CollisionPadding | undefined {
  if (!railReservedRight && !railReservedLeft) return padding;
  const base = typeof padding === "number"
    ? { top: padding, right: padding, bottom: padding, left: padding }
    : { top: 0, right: 0, bottom: 0, left: 0, ...(padding ?? {}) };
  return { ...base, right: (base.right ?? 0) + railReservedRight, left: (base.left ?? 0) + railReservedLeft };
}

/**
 * Placement for a toolbar flyout that must stay on screen on iOS Safari: always
 * below its trigger, never flipped above it, re-measured every frame because the
 * visible part of the page shrinks and moves with the keyboard and its accessory
 * bar. The content bounds its own height and width to the space left below the
 * trigger and scrolls inside.
 */
export const stayBelowPlacement = {
  side: "bottom",
  avoidCollisions: false,
  updatePositionStrategy: "always",
} as const;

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

