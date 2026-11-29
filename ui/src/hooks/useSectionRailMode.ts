import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import {
  applyTestInsets,
  getSectionRailState,
  readTestInsets,
  SECTION_RAIL_SIDE_INSET_MIN,
  rememberSectionRailDevice,
  screenMarksRailDevice,
  setSectionRailSetting,
  shouldUseSectionRail,
  subscribeSectionRail,
  type RailScreenReport,
  type SegmentRect,
  type SectionRailSetting,
} from "@/lib/section-rail";

interface ViewportSegmentsSource {
  segments?: ArrayLike<{ top: number; left: number; width: number; height: number }> | null;
}

/** The viewport segments the browser reports (Viewport Segments API, or the older visualViewport.segments). */
export function readViewportSegments(): SegmentRect[] {
  if (typeof window === "undefined") return [];
  const sources = [
    (window as unknown as { viewport?: ViewportSegmentsSource }).viewport,
    window.visualViewport as unknown as ViewportSegmentsSource | null,
  ];
  for (const source of sources) {
    try {
      const segments = source?.segments;
      if (segments && segments.length > 1) {
        return Array.from(segments, rect => ({ top: rect.top, left: rect.left, width: rect.width, height: rect.height }));
      }
    } catch {
      // A browser that throws on the property has no segments for us.
    }
  }
  return [];
}

function mediaMatches(query: string): boolean {
  try {
    return typeof window.matchMedia === "function" && window.matchMedia(query).matches;
  } catch {
    return false;
  }
}

/** Segment count from the API, or from the media features when only CSS knows about the fold. */
export function readSegmentCount(): number {
  const segments = readViewportSegments();
  if (segments.length > 1) return segments.length;
  if (mediaMatches("(horizontal-viewport-segments: 2)") || mediaMatches("(vertical-viewport-segments: 2)")) return 2;
  return 1;
}

function readPosture(): string | null {
  try {
    const posture = (navigator as unknown as { devicePosture?: { type?: string } }).devicePosture;
    return typeof posture?.type === "string" ? posture.type : null;
  } catch {
    return null;
  }
}

function readDisplayMode(): RailScreenReport["displayMode"] {
  const standalone = (navigator as unknown as { standalone?: boolean }).standalone === true;
  return standalone || mediaMatches("(display-mode: standalone)") || mediaMatches("(display-mode: fullscreen)") ? "home screen" : "browser";
}

/** What the browser reports right now, for the diagnostic line of the rail setting. */
export function readRailScreenReport(railActive: boolean): RailScreenReport {
  const visual = window.visualViewport;
  const safe = readSafeAreas();
  return {
    safeTop: safe.top,
    safeRight: safe.right,
    safeBottom: safe.bottom,
    safeLeft: safe.left,
    simulatedSafeAreas: readTestInsets() !== null,
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    visualWidth: visual ? visual.width : null,
    visualHeight: visual ? visual.height : null,
    visualOffsetTop: visual ? visual.offsetTop : null,
    visualOffsetLeft: visual ? visual.offsetLeft : null,
    screenWidth: window.screen?.width ?? 0,
    screenHeight: window.screen?.height ?? 0,
    displayMode: readDisplayMode(),
    segmentCount: readSegmentCount(),
    posture: readPosture(),
    pixelRatio: window.devicePixelRatio || 1,
    railActive,
  };
}

function editingText(): boolean {
  const active = typeof document === "undefined" ? null : document.activeElement;
  return Boolean(active && (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement || (active as HTMLElement).isContentEditable));
}

interface ScreenShape {
  width: number;
  height: number;
  segmentCount: number;
  posture: string | null;
  sideInset: number;
}

/**
 * The safe areas, read from a hidden fixed probe whose padding is the rail's safe-area variables (each one
 * env(safe-area-inset-*) unless a test value is stored). CSS cannot compare an env() value, so it is read
 * back as computed padding.
 */
let probe: HTMLDivElement | null = null;
let probeUsers = 0;

function acquireProbe() {
  probeUsers += 1;
  if (probe || typeof document === "undefined" || !document.body) return;
  probe = document.createElement("div");
  probe.setAttribute("aria-hidden", "true");
  probe.dataset.sectionRailProbe = "";
  probe.style.cssText = "position:fixed;top:0;left:0;width:0;height:0;visibility:hidden;pointer-events:none;"
    + "padding:var(--section-rail-safe-top) var(--section-rail-safe-right) var(--section-rail-safe-bottom) var(--section-rail-safe-left)";
  document.body.appendChild(probe);
}

function releaseProbe() {
  probeUsers = Math.max(0, probeUsers - 1);
  if (probeUsers === 0 && probe) {
    probe.remove();
    probe = null;
  }
}

export interface MeasuredSafeAreas {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

/** The safe areas as the rail uses them: the stored test values when there are some, else the probe's padding. */
export function readSafeAreas(): MeasuredSafeAreas {
  if (typeof document === "undefined") return { top: 0, right: 0, bottom: 0, left: 0 };
  const test = readTestInsets();
  applyTestInsets(document.documentElement, test);
  if (test) return test;
  if (!probe) return { top: 0, right: 0, bottom: 0, left: 0 };
  const style = getComputedStyle(probe);
  const px = (value: string) => {
    const parsed = parseFloat(value);
    return Number.isFinite(parsed) ? parsed : 0;
  };
  return { top: px(style.paddingTop), right: px(style.paddingRight), bottom: px(style.paddingBottom), left: px(style.paddingLeft) };
}

function readScreen(): ScreenShape {
  if (typeof window === "undefined") return { width: 0, height: 0, segmentCount: 1, posture: null, sideInset: 0 };
  const safe = readSafeAreas();
  // The rail's top padding clears the clock and status icons only when they stand in a side column.
  const root = document.documentElement;
  if (safe.right >= SECTION_RAIL_SIDE_INSET_MIN) root.dataset.sectionRailStatusColumn = "right";
  else if (safe.left >= SECTION_RAIL_SIDE_INSET_MIN) root.dataset.sectionRailStatusColumn = "left";
  else delete root.dataset.sectionRailStatusColumn;
  return {
    width: window.innerWidth,
    height: window.innerHeight,
    segmentCount: readSegmentCount(),
    posture: readPosture(),
    sideInset: Math.max(safe.left, safe.right),
  };
}

function sameScreen(a: ScreenShape, b: ScreenShape) {
  return a.width === b.width && a.height === b.height && a.segmentCount === b.segmentCount && a.posture === b.posture
    && a.sideInset === b.sideInset;
}

/**
 * iOS gives the safe areas of a Home Screen app only some frames after the first one (they read 0 first):
 * the screen is read again after the first frame, at 250 ms, 1 s and 2.5 s, and on every event that can
 * change it (resize, orientation, page shown again, the page becoming visible, the visual viewport).
 */
export const SECTION_RAIL_REMEASURE_DELAYS_MS = [250, 1000, 2500] as const;

/**
 * STUDIO-0115: whether the section navigation is a rail on the right edge.
 *
 * Automatic decides from what the browser says about the screen (a phone-width layout whose window is
 * wider than an ordinary phone, viewport segments, a folded posture) and from the device's memory of
 * having shown such a screen; On and Off force it. The decision never reads the device name.
 */
export function useSectionRailMode(isMobile: boolean) {
  const railState = useSyncExternalStore(subscribeSectionRail, getSectionRailState, getSectionRailState);
  const [screenShape, setScreenShape] = useState<ScreenShape>(readScreen);

  useEffect(() => {
    acquireProbe();
    const refresh = () => setScreenShape(previous => {
      const next = readScreen();
      return sameScreen(previous, next) ? previous : next;
    });
    refresh();
    const frame = requestAnimationFrame(refresh);
    const timers = SECTION_RAIL_REMEASURE_DELAYS_MS.map(ms => window.setTimeout(refresh, ms));
    let visibleTimer: number | null = null;
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      refresh();
      if (visibleTimer !== null) window.clearTimeout(visibleTimer);
      visibleTimer = window.setTimeout(refresh, 400);
    };
    window.addEventListener("resize", refresh);
    window.addEventListener("orientationchange", refresh);
    window.addEventListener("pageshow", refresh);
    document.addEventListener("visibilitychange", onVisible);
    window.visualViewport?.addEventListener("resize", refresh);
    window.screen?.orientation?.addEventListener?.("change", refresh);
    const posture = (navigator as unknown as { devicePosture?: EventTarget }).devicePosture;
    posture?.addEventListener?.("change", refresh);
    const queries = ["(horizontal-viewport-segments: 2)", "(vertical-viewport-segments: 2)"].flatMap(query => {
      try {
        return typeof window.matchMedia === "function" ? [window.matchMedia(query)] : [];
      } catch {
        return [];
      }
    });
    for (const query of queries) query.addEventListener?.("change", refresh);
    // A change of the setting or of the stored test values is applied at once.
    const unsubscribe = subscribeSectionRail(refresh);
    return () => {
      cancelAnimationFrame(frame);
      for (const timer of timers) window.clearTimeout(timer);
      if (visibleTimer !== null) window.clearTimeout(visibleTimer);
      window.removeEventListener("resize", refresh);
      window.removeEventListener("orientationchange", refresh);
      window.removeEventListener("pageshow", refresh);
      document.removeEventListener("visibilitychange", onVisible);
      window.visualViewport?.removeEventListener("resize", refresh);
      window.screen?.orientation?.removeEventListener?.("change", refresh);
      posture?.removeEventListener?.("change", refresh);
      for (const query of queries) query.removeEventListener?.("change", refresh);
      unsubscribe();
      releaseProbe();
    };
  }, []);

  const shape = { isMobile, ...screenShape };
  const marksDevice = screenMarksRailDevice(shape);
  useEffect(() => {
    if (marksDevice && !editingText()) rememberSectionRailDevice();
  }, [marksDevice]);

  const active = shouldUseSectionRail({ ...shape, knownRailDevice: railState.knownDevice }, railState.setting);
  const setSetting = useCallback((setting: SectionRailSetting) => setSectionRailSetting(setting), []);
  return { active, setting: railState.setting, setSetting };
}
