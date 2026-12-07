import { useLayoutEffect, useRef } from "react";

function isEditableField(element: Element | null): element is HTMLElement {
  if (!(element instanceof HTMLElement)) return false;
  // jsdom does not implement isContentEditable; the attribute is what the editor sets.
  if (element.isContentEditable || element.getAttribute("contenteditable") === "true") return true;
  if (element instanceof HTMLTextAreaElement) return !element.readOnly && !element.disabled;
  if (element instanceof HTMLInputElement) {
    return !element.readOnly && !element.disabled && !["button", "checkbox", "radio", "submit", "reset", "file", "range", "color", "hidden", "image"].includes(element.type);
  }
  return false;
}

/** Size the app shell to the visible part of the page, never translate it with
 * Safari's pan. CSS owns the fixed shell and its flex layout; messages own their
 * scrolling. On a phone this always runs; on a tablet or a foldable that keeps
 * the wide layout it only takes effect while the on-screen keyboard is up, so
 * the composer sits right above the keyboard instead of under it. */
export function useMobileVisualViewport(enabled: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const shell = ref.current;
    const viewport = window.visualViewport;
    if (!enabled || !shell || !viewport) return;
    let revealFrame: number | null = null;
    const restoreDocumentPosition = () => {
      if (viewport.scale !== 1 || shell.dataset.keyboardOpen !== "true" || !shell.querySelector("[data-task-chat-shell]")) return;
      const page = document.scrollingElement ?? document.documentElement;
      if (page.scrollTop !== 0) page.scrollTop = 0;
    };
    // Once the shell has shrunk, bring the field being typed in (the comment
    // box, or the free answer of a question card) back into the visible part.
    const revealFocusedField = (target: EventTarget | null = document.activeElement) => {
      if (!(target instanceof Element) || !isEditableField(target) || !shell.contains(target)) return;
      if (revealFrame !== null) cancelAnimationFrame(revealFrame);
      revealFrame = requestAnimationFrame(() => {
        revealFrame = null;
        if (document.activeElement === target && typeof target.scrollIntoView === "function") {
          target.scrollIntoView({ block: "nearest" });
        }
      });
    };
    const update = () => {
      if (viewport.scale !== 1 || !Number.isFinite(viewport.height) || viewport.height <= 0) return;
      // Read geometry before writing styles, avoiding a forced layout after our
      // own height update. Nothing here subscribes to input or thread updates.
      const keyboardOpen = document.documentElement.clientHeight - viewport.height > 120;
      const wasOpen = shell.dataset.keyboardOpen === "true";
      shell.style.setProperty("--mobile-chat-viewport-height", `${viewport.height}px`);
      // innerHeight can shrink with visualViewport on iOS, so it is not the
      // keyboard-closed baseline. The layout viewport remains stable.
      if (keyboardOpen) {
        shell.dataset.keyboardOpen = "true";
      } else {
        delete shell.dataset.keyboardOpen;
      }
      restoreDocumentPosition();
      if (keyboardOpen && !wasOpen) revealFocusedField();
    };
    const onFocusIn = (event: FocusEvent) => {
      if (shell.dataset.keyboardOpen === "true") revealFocusedField(event.target);
    };
    update();
    viewport.addEventListener("resize", update);
    window.addEventListener("resize", update);
    shell.addEventListener("focusin", onFocusIn);
    // Safari can apply its pre-keyboard focus pan AFTER the resize. The fixed
    // document is not a scroll surface. Listen without capture so scrolls in
    // the message list/editor never reach this fallback.
    document.addEventListener("scroll", restoreDocumentPosition);
    return () => {
      if (revealFrame !== null) cancelAnimationFrame(revealFrame);
      viewport.removeEventListener("resize", update);
      window.removeEventListener("resize", update);
      shell.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("scroll", restoreDocumentPosition);
      shell.style.removeProperty("--mobile-chat-viewport-height");
      delete shell.dataset.keyboardOpen;
    };
  }, [enabled]);
  return ref;
}
