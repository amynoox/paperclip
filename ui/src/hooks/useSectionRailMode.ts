import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import {
  getSectionRailState,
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
  return {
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
}

function readScreen(): ScreenShape {
  if (typeof window === "undefined") return { width: 0, height: 0, segmentCount: 1, posture: null };
  return {
    width: window.innerWidth,
    height: window.innerHeight,
    segmentCount: readSegmentCount(),
    posture: readPosture(),
  };
}

function sameScreen(a: ScreenShape, b: ScreenShape) {
  return a.width === b.width && a.height === b.height && a.segmentCount === b.segmentCount && a.posture === b.posture;
}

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
    if (!isMobile) return;
    const refresh = () => setScreenShape(previous => {
      const next = readScreen();
      return sameScreen(previous, next) ? previous : next;
    });
    refresh();
    window.addEventListener("resize", refresh);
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
    return () => {
      window.removeEventListener("resize", refresh);
      window.visualViewport?.removeEventListener("resize", refresh);
      window.screen?.orientation?.removeEventListener?.("change", refresh);
      posture?.removeEventListener?.("change", refresh);
      for (const query of queries) query.removeEventListener?.("change", refresh);
    };
  }, [isMobile]);

  const shape = { isMobile, ...screenShape };
  const marksDevice = screenMarksRailDevice(shape);
  useEffect(() => {
    if (marksDevice && !editingText()) rememberSectionRailDevice();
  }, [marksDevice]);

  const active = shouldUseSectionRail({ ...shape, knownRailDevice: railState.knownDevice }, railState.setting);
  const setSetting = useCallback((setting: SectionRailSetting) => setSectionRailSetting(setting), []);
  return { active, setting: railState.setting, setSetting };
}
