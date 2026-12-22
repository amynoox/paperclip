// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "./popover";
import { defaultAttentionFilterState } from "@/lib/attention";
import { FilterGroup, ToolbarFilterPopover } from "../CollectionFilterOptions";
import { DecisionsToolbar } from "../DecisionsToolbar";
import { InboxFilter } from "../InboxFilter";
import { ProjectsToolbar } from "../ProjectsToolbar";
import { RoutinesToolbar } from "../RoutinesToolbar";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

/*
 * The screen of a tablet with the keyboard accessory bar up: 443 x 400 visible,
 * the trigger low enough that more room is left above it (296 px) than below
 * it (60 px), and a menu taller than both (500 px).
 */
const VIEWPORT = { width: 443, height: 400 };
const TRIGGER = { top: 300, left: 16, width: 120, height: 36 };
/** The same trigger as a small icon a wrapping toolbar puts first on its second line, or last on its first. */
const LEFT_ICON = { top: 300, left: 16, width: 32, height: 32 };
const RIGHT_ICON = { top: 300, left: 395, width: 32, height: 32 };
let trigger = TRIGGER;
const MENU = { width: 260, height: 500 };

const originals = {
  rect: HTMLElement.prototype.getBoundingClientRect,
  offsetWidth: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth"),
  offsetHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight"),
  clientWidth: Object.getOwnPropertyDescriptor(Element.prototype, "clientWidth"),
  clientHeight: Object.getOwnPropertyDescriptor(Element.prototype, "clientHeight"),
};

function isTrigger(element: Element) {
  return element.getAttribute("data-testid") === "trigger" || element.hasAttribute("aria-haspopup");
}

function isMenu(element: Element) {
  return element.hasAttribute("data-radix-popper-content-wrapper") || element.matches('[data-slot="dropdown-menu-content"], [data-slot="popover-content"]');
}

function rect(top: number, left: number, width: number, height: number): DOMRect {
  return { top, left, width, height, x: left, y: top, right: left + width, bottom: top + height, toJSON: () => ({}) } as DOMRect;
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  trigger = TRIGGER;
  HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect(this: HTMLElement) {
    if (isTrigger(this)) return rect(trigger.top, trigger.left, trigger.width, trigger.height);
    if (isMenu(this)) return rect(0, 0, MENU.width, MENU.height);
    return rect(0, 0, 0, 0);
  };
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
    configurable: true,
    get(this: HTMLElement) { return isTrigger(this) ? trigger.width : isMenu(this) ? MENU.width : 0; },
  });
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get(this: HTMLElement) { return isTrigger(this) ? trigger.height : isMenu(this) ? MENU.height : 0; },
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

  // A toolbar that wraps puts an end-aligned icon on the left (or a start-aligned one on the right): the
  // menu moves back inside the screen at its own width instead of shrinking to the room beside the icon.
  it.each([
    ["dropdown", "end", LEFT_ICON, 0],
    ["popover", "end", LEFT_ICON, 0],
    ["dropdown", "start", RIGHT_ICON, VIEWPORT.width - MENU.width],
    ["popover", "start", RIGHT_ICON, VIEWPORT.width - MENU.width],
    ["dropdown", "end", RIGHT_ICON, RIGHT_ICON.left + RIGHT_ICON.width - MENU.width],
    ["popover", "start", LEFT_ICON, LEFT_ICON.left],
  ] as const)("a stay-below %s aligned to the %s of its trigger keeps its width inside the screen (%o)", async (kind, align, icon, left) => {
    trigger = icon;
    flushSync(() => root.render(kind === "dropdown" ? (
      <DropdownMenu open modal={false}>
        <DropdownMenuTrigger>Group</DropdownMenuTrigger>
        <DropdownMenuContent align={align} stayBelow><DropdownMenuItem>By agent</DropdownMenuItem></DropdownMenuContent>
      </DropdownMenu>
    ) : (
      <Popover open modal={false}>
        <PopoverTrigger>Group</PopoverTrigger>
        <PopoverContent align={align} stayBelow>By agent</PopoverContent>
      </Popover>
    )));
    await settle();
    const wrapper = document.querySelector<HTMLElement>("[data-radix-popper-content-wrapper]")!;
    expect(wrapper.firstElementChild!.getAttribute("data-side")).toBe("bottom");
    expect(wrapper.style.transform).toBe(`translate(${left}px, ${icon.top + icon.height + 4}px)`);
    expect(Number.parseFloat(wrapper.style.getPropertyValue("--radix-popper-available-width"))).toBeGreaterThanOrEqual(MENU.width);
  });
});

describe("the menus of the page toolbars on a short screen", () => {
  const noop = () => undefined;
  const inbox = <InboxFilter label="Filter decisions by project" heading="Projects" value="" onChange={noop} options={[{ value: "", label: "All projects" }]} />;
  const decisions = <DecisionsToolbar query="" onQueryChange={noop} visibleCount={0} filters={defaultAttentionFilterState} onFiltersChange={noop}
    filterOptions={{ sourceKinds: [], projects: [], workspaces: [], severities: [], hasNoProject: false, hasNoWorkspace: false }}
    groupBy="none" onGroupByChange={noop} sortOrder="newest" onSortOrderChange={noop} />;
  const projects = <ProjectsToolbar query="" onQueryChange={noop} sortField="name" sortDir="asc" onSortChange={noop} onNewProject={noop} />;
  const routines = <RoutinesToolbar query="" onQueryChange={noop} sortField="title" sortDir="asc" groupBy="folder" onSortChange={noop} onGroupChange={noop} onCreateRoutine={noop} />;
  const responsibilities = <ToolbarFilterPopover activeCount={0} label="Filter responsibilities"><FilterGroup title="Routines" optionsKey="routines">None</FilterGroup></ToolbarFilterPopover>;

  it.each([
    ["Inbox filter", inbox, '[aria-label^="Filter decisions by project"]'],
    ["Decisions filter", decisions, '[aria-label="Filter"]'],
    ["Decisions group", decisions, '[aria-label="Group"]'],
    ["Decisions sort", decisions, '[aria-label="Sort"]'],
    ["Projects sort", projects, '[title="Sort"]'],
    ["Routines sort", routines, '[aria-label="Sort routines"]'],
    ["Routines filter", routines, '[aria-label="Filter routines"]'],
    ["Routines group", routines, '[aria-label="Group routines"]'],
    ["Routines columns", routines, '[aria-label="Routine columns"]'],
    ["Responsibilities filter", responsibilities, '[aria-label="Filter responsibilities"]'],
  ])("%s opens below its button, bounded to the room left", async (_name, toolbar, selector) => {
    flushSync(() => root.render(toolbar));
    const button = container.querySelector<HTMLButtonElement>(`button${selector}`)!;
    // A dropdown opens when the pointer goes down, a popover on the click.
    flushSync(() => { button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 })); });
    if (button.getAttribute("data-state") !== "open") flushSync(() => button.click());
    await settle();
    const content = document.querySelector<HTMLElement>('[data-slot="dropdown-menu-content"], [data-slot="popover-content"]')!;
    expect(content.getAttribute("data-side")).toBe("bottom");
    expect(availableHeight(content)).toMatch(/^\d+px$/);
    expect(Number.parseFloat(availableHeight(content))).toBeLessThanOrEqual(VIEWPORT.height - TRIGGER.top - TRIGGER.height);
  });
});
