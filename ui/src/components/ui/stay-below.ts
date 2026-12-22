import { useLayoutEffect, useState } from "react"

import { railCollisionPadding } from "@/lib/section-rail"

/**
 * STUDIO-0176: Radix ties its sideways shift to the flip a stay-below flyout gives up
 * (stayBelowPlacement). In a toolbar that wraps on a narrow screen an end-aligned menu whose trigger
 * lands on the left was then squeezed to the few pixels left of it. This gives the offset, along the
 * aligned edge, that moves the menu back inside the screen at its own width, as the shift would.
 */
export function useStayBelowShift(
  stayBelow: boolean,
  align: "start" | "center" | "end" = "center",
  collisionPadding?: Parameters<typeof railCollisionPadding>[0],
) {
  const [content, setContent] = useState<HTMLElement | null>(null)
  const [alignOffset, setAlignOffset] = useState(0)
  useLayoutEffect(() => {
    if (!stayBelow || !content || align === "center") return
    const place = () => {
      const trigger = content.id ? document.querySelector(`[aria-controls="${CSS.escape(content.id)}"]`) : null
      if (!trigger) return
      // Its own width: the bound to the room left beside the trigger is lifted for the measure.
      const bound = content.style.maxWidth
      content.style.maxWidth = "none"
      const width = content.offsetWidth
      content.style.maxWidth = bound
      const padding = railCollisionPadding(collisionPadding)
      const edges = typeof padding === "number" ? { left: padding, right: padding } : { left: padding?.left ?? 0, right: padding?.right ?? 0 }
      const rect = trigger.getBoundingClientRect()
      const toLeft = rect[align === "end" ? "right" : "left"] - edges.left
      const toRight = document.documentElement.clientWidth - edges.right - rect[align === "end" ? "right" : "left"]
      const [room, spare] = align === "end" ? [toLeft, toRight] : [toRight, toLeft]
      setAlignOffset(-Math.max(0, Math.min(width - room, spare)))
    }
    place()
    window.addEventListener("resize", place)
    return () => window.removeEventListener("resize", place)
  }, [align, collisionPadding, content, stayBelow])
  return { ref: setContent, alignOffset }
}
