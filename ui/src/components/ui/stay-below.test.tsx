// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "./popover";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

/*
 * The screen of a tablet with the keyboard accessory bar up: 443 x 400 visible,
 * the trigger low enough that more room is left above it (296 px) than below
 * it (60 px), and a menu taller than both (500 px).
 */
const VIEWPORT = { width: 443, height: 400 };
const TRIGGER = { top: 300, left: 16, width: 120, height: 36 };
const MENU = { width: 260, height: 500 };

const originals = {
  rect: HTMLElement.prototype.getBoundingClientRect,
  offsetWidth: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth"),
  offsetHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight"),
  clientWidth: Object.getOwnPropertyDescriptor(Element.prototype, "clientWidth"),
  clientHeight: Object.getOwnPropertyDescriptor(Element.prototype, "clientHeight"),
};

function isTrigger(element: Element) {
  return element.getAttribute("data-testid") === "trigger";
}

function isMenu(element: Element) {
  return element.hasAttribute("data-radix-popper-content-wrapper");
}

function rect(top: number, left: number, width: number, height: number): DOMRect {
  return { top, left, width, height, x: left, y: top, right: left + width, bottom: top + height, toJSON: () => ({}) } as DOMRect;
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect(this: HTMLElement) {
    if (isTrigger(this)) return rect(TRIGGER.top, TRIGGER.left, TRIGGER.width, TRIGGER.height);
    if (isMenu(this)) return rect(0, 0, MENU.width, MENU.height);
    return rect(0, 0, 0, 0);
  };
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
    configurable: true,
    get(this: HTMLElement) { return isTrigger(this) ? TRIGGER.width : isMenu(this) ? MENU.width : 0; },
  });
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get(this: HTMLElement) { return isTrigger(this) ? TRIGGER.height : isMenu(this) ? MENU.height : 0; },
  });
  Object.defineProperty(Element.prototype, "clientWidth", {
    configurable: true,
    get(this: Element) { return this === document.documentElement ? VIEWPORT.width : 0; },
  });
  Object.defineProperty(Element.prototype, "clientHeight", {
    configurable: true,
    get(this: Element) { return this === document.documentElement ? VIEWPORT.height : 0; },
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  HTMLElement.prototype.getBoundingClientRect = originals.rect;
  for (const [name, target] of [["offsetWidth", HTMLElement.prototype], ["offsetHeight", HTMLElement.prototype], ["clientWidth", Element.prototype], ["clientHeight", Element.prototype]] as const) {
    const descriptor = originals[name];
    if (descriptor) Object.defineProperty(target, name, descriptor);
  }
});

async function settle() {
  for (let i = 0; i < 10; i += 1) await new Promise(resolve => setTimeout(resolve, 0));
}

async function openMenu(stayBelow: boolean) {
  flushSync(() => root.render(
    <DropdownMenu open modal={false}>
      <DropdownMenuTrigger data-testid="trigger">All tasks</DropdownMenuTrigger>
      <DropdownMenuContent align="start" stayBelow={stayBelow}>
        <DropdownMenuItem>Inbox</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>,
  ));
  await settle();
  return document.querySelector<HTMLElement>('[data-slot="dropdown-menu-content"]')!;
}

async function openPopover(stayBelow: boolean) {
  flushSync(() => root.render(
    <Popover open modal={false}>
      <PopoverTrigger data-testid="trigger">Sort</PopoverTrigger>
      <PopoverContent align="start" stayBelow={stayBelow}>Sort options</PopoverContent>
    </Popover>,
  ));
  await settle();
  return document.querySelector<HTMLElement>('[data-slot="popover-content"]')!;
}

function availableHeight(content: HTMLElement) {
  return content.closest<HTMLElement>("[data-radix-popper-content-wrapper]")!.style.getPropertyValue("--radix-popper-available-height");
}

describe("toolbar flyouts that stay below their trigger", () => {
  it("control: a plain menu flips above the trigger when more room is left above", async () => {
    const content = await openMenu(false);
    expect(content.getAttribute("data-side")).toBe("top");
  });

  it("a stay-below menu opens under the trigger, bounded to the room left below", async () => {
    const content = await openMenu(true);
    expect(content.getAttribute("data-side")).toBe("bottom");
    expect(availableHeight(content)).toBe(`${VIEWPORT.height - TRIGGER.top - TRIGGER.height - 4}px`);
    expect(content.className).toContain("max-h-(--radix-dropdown-menu-content-available-height)");
    expect(content.className).toContain("max-w-(--radix-dropdown-menu-content-available-width)");
    expect(content.className).toContain("overflow-y-auto");
  });

  it("a stay-below popover opens under the trigger and scrolls inside the room left below", async () => {
    const content = await openPopover(true);
    expect(content.getAttribute("data-side")).toBe("bottom");
    expect(availableHeight(content)).toBe(`${VIEWPORT.height - TRIGGER.top - TRIGGER.height - 4}px`);
    expect(content.className).toContain("max-h-(--radix-popover-content-available-height)");
    expect(content.className).toContain("overflow-y-auto");
  });

  it("control: a plain popover still flips above", async () => {
    const content = await openPopover(false);
    expect(content.getAttribute("data-side")).toBe("top");
  });
});
