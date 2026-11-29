// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { Monitor, Puzzle, Search } from "lucide-react";
import {
  activeSectionIndex,
  buildPluginRailSections,
  classifySectionSwipe,
  computeRailBox,
  getSectionRailState,
  parseSectionRailItems,
  parseSectionRailSetting,
  pluginSlotIcon,
  resetSectionRailStateForTests,
  resolveSectionRailItems,
  screenCallsForRail,
  screenMarksRailDevice,
  SECTION_RAIL_ITEMS_KEY,
  SECTION_RAIL_SETTING_KEY,
  SECTION_SWIPE_MIN_DISTANCE,
  setSectionRailItems,
  setSectionRailSetting,
  shouldUseSectionRail,
  swipeStartIsBlocked,
} from "./section-rail";

const phone = (width: number, height: number, extra: Partial<Parameters<typeof shouldUseSectionRail>[0]> = {}) => ({
  isMobile: true, width, height, segmentCount: 1, posture: null, knownRailDevice: false, ...extra,
});

afterEach(() => {
  localStorage.clear();
  resetSectionRailStateForTests();
  document.body.innerHTML = "";
});

describe("section rail detection", () => {
  it("puts the rail on a phone-width window wider than an ordinary phone (his 466×678 screen)", () => {
    expect(shouldUseSectionRail(phone(466, 678), "auto")).toBe(true);
    expect(shouldUseSectionRail(phone(600, 700), "auto")).toBe(true);
    expect(shouldUseSectionRail(phone(700, 560), "auto")).toBe(true);
  });

  it("keeps the bottom bar on ordinary phones in portrait", () => {
    expect(shouldUseSectionRail(phone(390, 844), "auto")).toBe(false);
    expect(shouldUseSectionRail(phone(360, 780), "auto")).toBe(false);
    expect(screenCallsForRail(phone(399, 678))).toBe(false); // ratio 0.588, under the threshold
  });

  it("never shows the rail outside the phone layout, even forced on", () => {
    expect(shouldUseSectionRail({ ...phone(1024, 768), isMobile: false }, "on")).toBe(false);
  });

  it("puts the rail on a screen that reports viewport segments or a folded posture", () => {
    expect(shouldUseSectionRail(phone(360, 780, { segmentCount: 2 }), "auto")).toBe(true);
    expect(shouldUseSectionRail(phone(360, 780, { posture: "folded" }), "auto")).toBe(true);
    expect(shouldUseSectionRail(phone(360, 780, { posture: "continuous" }), "auto")).toBe(false);
  });

  it("lets On and Off force the choice", () => {
    expect(shouldUseSectionRail(phone(390, 844), "on")).toBe(true);
    expect(shouldUseSectionRail(phone(466, 678), "off")).toBe(false);
    expect(shouldUseSectionRail(phone(360, 780, { segmentCount: 2 }), "off")).toBe(false);
  });

  it("keeps the rail on the narrow screen of a device that already showed a wide one", () => {
    expect(screenMarksRailDevice(phone(466, 678))).toBe(true);
    expect(screenMarksRailDevice(phone(700, 560))).toBe(false); // a turned phone is not remembered
    expect(screenMarksRailDevice(phone(390, 844))).toBe(false);
    expect(shouldUseSectionRail(phone(360, 780, { knownRailDevice: true }), "auto")).toBe(true);
    expect(shouldUseSectionRail(phone(360, 780, { knownRailDevice: true }), "off")).toBe(false);
  });
});

describe("section rail stored choices", () => {
  it("reads the setting and the sections from the device, and survives broken values", () => {
    expect(parseSectionRailSetting("on")).toBe("on");
    expect(parseSectionRailSetting("sideways")).toBe("auto");
    expect(parseSectionRailItems("not json")).toBeNull();
    expect(parseSectionRailItems(JSON.stringify(["/chats", 3, "/chats", "/machines"]))).toEqual(["/chats", "/machines"]);
  });

  it("writes the setting and the sections to localStorage", () => {
    setSectionRailSetting("on");
    setSectionRailItems(["/issues", "/machines"]);
    expect(localStorage.getItem(SECTION_RAIL_SETTING_KEY)).toBe("on");
    expect(localStorage.getItem(SECTION_RAIL_ITEMS_KEY)).toBe(JSON.stringify(["/issues", "/machines"]));
    resetSectionRailStateForTests();
    expect(getSectionRailState()).toMatchObject({ setting: "on", items: ["/issues", "/machines"] });
    setSectionRailSetting("auto");
    expect(localStorage.getItem(SECTION_RAIL_SETTING_KEY)).toBeNull();
  });

  it("shows the original sections when nothing is stored, else the stored ones in order", () => {
    const chat = { key: "/chats", label: "Chat", icon: Search };
    const tasks = { key: "/issues", label: "Tasks", icon: Search };
    const machines = { key: "/machines", label: "Machines", icon: Monitor };
    expect(resolveSectionRailItems(null, [chat, tasks], [machines])).toEqual([chat, tasks]);
    expect(resolveSectionRailItems(["/machines", "/chats", "/gone"], [chat, tasks], [machines])).toEqual([machines, chat]);
  });
});

describe("plugin pages as rail sections", () => {
  const contributions = [
    { displayName: "Worker Router", slots: [
      { type: "page", id: "machines", displayName: "Machines", exportName: "Machines", routePath: "machines", icon: "monitor" },
      { type: "sidebar", id: "nav", displayName: "Machines", exportName: "Nav" },
    ] },
    { displayName: "Memory", slots: [{ type: "page", id: "memory", displayName: "Prompt memory", exportName: "Memory", routePath: "prompt-memory" }] },
    { displayName: "Odd", slots: [{ type: "page", id: "odd", displayName: "Odd", exportName: "Odd", routePath: "odd", icon: "rocket" }] },
    { displayName: "Shadow", slots: [{ type: "page", id: "s", displayName: "Search again", exportName: "S", routePath: "search" }] },
  ];

  it("names each page after its slot, links it with the company prefix and maps its icon", () => {
    const sections = buildPluginRailSections(contributions, ["/search"], "pap");
    expect(sections.map(item => [item.key, item.label, item.to])).toEqual([
      ["/machines", "Machines", "/PAP/machines"],
      ["/odd", "Odd", "/PAP/odd"],
      ["/prompt-memory", "Prompt memory", "/PAP/prompt-memory"],
    ]);
    expect(sections.find(item => item.key === "/machines")?.icon).toBe(Monitor);
    expect(sections.find(item => item.key === "/prompt-memory")?.icon).toBe(Puzzle);
    expect(sections.find(item => item.key === "/odd")?.icon).toBe(Puzzle);
  });

  it("has no plugin section before the company is known", () => {
    expect(buildPluginRailSections(contributions, [], null)).toEqual([]);
  });

  it("maps only the closed list of icon names", () => {
    expect(pluginSlotIcon("search")).toBe(Search);
    expect(pluginSlotIcon("constructor")).toBe(Puzzle);
    expect(pluginSlotIcon(undefined)).toBe(Puzzle);
  });
});

describe("swipe between sections", () => {
  const at = (x: number, y: number, time: number) => ({ x, y, time });

  it("moves to the next section on a clear swipe left and the previous one on a swipe right", () => {
    expect(classifySectionSwipe(at(300, 400, 0), at(300 - SECTION_SWIPE_MIN_DISTANCE, 410, 300))).toBe("next");
    expect(classifySectionSwipe(at(100, 400, 0), at(200, 395, 300))).toBe("previous");
  });

  it("ignores short, slanted and slow moves", () => {
    expect(classifySectionSwipe(at(300, 400, 0), at(300 - SECTION_SWIPE_MIN_DISTANCE + 1, 400, 200))).toBeNull();
    expect(classifySectionSwipe(at(300, 400, 0), at(180, 470, 200))).toBeNull();
    expect(classifySectionSwipe(at(300, 400, 0), at(100, 400, 1200))).toBeNull();
  });

  it("leaves the screen edges, editable text, code and sideways scrollers alone", () => {
    document.body.innerHTML = `<main><p id="text">Hello</p><pre id="code">x</pre><input id="field" />
      <div id="scroller" style="overflow-x:auto"><span id="inside">wide</span></div></main>`;
    const scroller = document.getElementById("scroller")!;
    Object.defineProperty(scroller, "scrollWidth", { value: 900 });
    Object.defineProperty(scroller, "clientWidth", { value: 300 });
    const text = document.getElementById("text");
    expect(swipeStartIsBlocked(text, 200, 466)).toBe(false);
    expect(swipeStartIsBlocked(text, 10, 466)).toBe(true);
    expect(swipeStartIsBlocked(text, 460, 466)).toBe(true);
    expect(swipeStartIsBlocked(document.getElementById("code"), 200, 466)).toBe(true);
    expect(swipeStartIsBlocked(document.getElementById("field"), 200, 466)).toBe(true);
    expect(swipeStartIsBlocked(document.getElementById("inside"), 200, 466)).toBe(true);
  });

  it("finds the current section from the page path, with or without the company prefix", () => {
    const links = [{ to: "/chats" }, { to: "/issues" }, { to: "/PAP/machines" }];
    expect(activeSectionIndex(links, "/PAP/issues/PAP-12", "PAP")).toBe(1);
    expect(activeSectionIndex(links, "/PAP/machines", "PAP")).toBe(2);
    expect(activeSectionIndex(links, "/PAP/projects", "PAP")).toBe(-1);
  });
});

describe("rail box", () => {
  const viewport = { offsetTop: 0, offsetLeft: 0, width: 466, height: 678 };

  it("spans the visual viewport on the right edge", () => {
    expect(computeRailBox(viewport, 466, [])).toEqual({ top: 0, height: 678, right: 0 });
    expect(computeRailBox({ ...viewport, offsetTop: 40, height: 300 }, 466, [])).toEqual({ top: 40, height: 300, right: 0 });
  });

  it("stays inside the top segment when the fold is horizontal and the right one when it is vertical", () => {
    const stacked = [{ top: 0, left: 0, width: 466, height: 330 }, { top: 348, left: 0, width: 466, height: 330 }];
    expect(computeRailBox(viewport, 466, stacked)).toEqual({ top: 0, height: 330, right: 0 });
    const sideBySide = [{ top: 0, left: 0, width: 300, height: 678 }, { top: 0, left: 320, width: 300, height: 678 }];
    expect(computeRailBox({ ...viewport, width: 620 }, 620, sideBySide)).toEqual({ top: 0, height: 678, right: 0 });
  });
});
