import { useEffect, useRef } from "react";
import { classifySectionSwipe, swipeStartIsBlocked, type SwipeSample } from "@/lib/section-rail";

/**
 * STUDIO-0115: a clear horizontal swipe on the page moves to the next (swipe left) or previous (swipe right)
 * section of the rail. Touches that start on editable text, code, tables, dialogs, the rail, near the screen
 * edges, or inside anything that scrolls sideways are ignored, as are slow, short, slanted or multi-finger
 * moves and moves that end with a text selection. Listeners are passive: the page keeps its own scrolling.
 */
export function useSectionSwipe(enabled: boolean, onSwipe: (direction: "next" | "previous") => void) {
  const handler = useRef(onSwipe);
  handler.current = onSwipe;

  useEffect(() => {
    if (!enabled) return;
    let start: SwipeSample | null = null;
    const onStart = (event: TouchEvent) => {
      start = null;
      if (event.touches.length !== 1) return;
      const touch = event.touches[0]!;
      if (swipeStartIsBlocked(event.target, touch.clientX, window.innerWidth)) return;
      start = { x: touch.clientX, y: touch.clientY, time: event.timeStamp };
    };
    const onMove = (event: TouchEvent) => {
      if (event.touches.length !== 1) start = null;
    };
    const onEnd = (event: TouchEvent) => {
      const from = start;
      start = null;
      if (!from || event.touches.length > 0) return;
      const touch = event.changedTouches[0];
      if (!touch) return;
      const selection = typeof window.getSelection === "function" ? window.getSelection() : null;
      if (selection && !selection.isCollapsed && selection.toString().trim()) return;
      if (window.visualViewport && window.visualViewport.scale > 1.01) return;
      const direction = classifySectionSwipe(from, { x: touch.clientX, y: touch.clientY, time: event.timeStamp });
      if (direction) handler.current(direction);
    };
    const onCancel = () => {
      start = null;
    };
    document.addEventListener("touchstart", onStart, { passive: true });
    document.addEventListener("touchmove", onMove, { passive: true });
    document.addEventListener("touchend", onEnd, { passive: true });
    document.addEventListener("touchcancel", onCancel, { passive: true });
    return () => {
      document.removeEventListener("touchstart", onStart);
      document.removeEventListener("touchmove", onMove);
      document.removeEventListener("touchend", onEnd);
      document.removeEventListener("touchcancel", onCancel);
    };
  }, [enabled]);
}
