// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { Monitor, Puzzle, Search } from "lucide-react";
import {
  activeSectionIndex,
  classifySectionSwipe,
  computeRailBox,
  formatRailScreenReport,
  getRailReservedEdges,
  moveSectionRailKey,
  orderSectionRailKeys,
  parseSectionRailOrder,
  railCollisionPadding,
  sectionRailOrderKey,
  setRailReservedEdges,
  parseTestInsets,
  getSectionRailState,
  parseSectionRailSetting,
  pluginSlotIcon,
  resetSectionRailStateForTests,
  screenCallsForRail,
  screenMarksRailDevice,
  SECTION_RAIL_SETTING_KEY,
  SECTION_SWIPE_MIN_DISTANCE,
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

  it("never shows the rail at 1024 px or wider, even forced on", () => {
    expect(shouldUseSectionRail({ ...phone(1024, 768), isMobile: false }, "on")).toBe(false);
    expect(shouldUseSectionRail({ ...phone(1180, 820), isMobile: false, sideInset: 80 }, "auto")).toBe(false);
  });

  it("puts the rail on a screen with a side status column, closed (443×900) and open (1000×720, desktop layout)", () => {
    expect(shouldUseSectionRail(phone(443, 900, { sideInset: 80 }), "auto")).toBe(true);
    expect(shouldUseSectionRail({ ...phone(1000, 720), isMobile: false, sideInset: 80 }, "auto")).toBe(true);
    expect(shouldUseSectionRail(phone(443, 900, { sideInset: 19 }), "auto")).toBe(false);
    expect(shouldUseSectionRail({ ...phone(1000, 720), isMobile: false, sideInset: 0 }, "auto")).toBe(false);
    // Without a side column, the desktop layout keeps its menu; Off wins everywhere.
    expect(shouldUseSectionRail({ ...phone(1000, 720), isMobile: false, knownRailDevice: true }, "auto")).toBe(false);
    expect(shouldUseSectionRail({ ...phone(1000, 720), isMobile: false, sideInset: 80 }, "off")).toBe(false);
    expect(shouldUseSectionRail({ ...phone(1000, 720), isMobile: false }, "on")).toBe(true);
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

describe("section rail setting", () => {
  it("reads the setting from the device and survives broken values", () => {
    expect(parseSectionRailSetting("on")).toBe("on");
    expect(parseSectionRailSetting("sideways")).toBe("auto");
  });

  it("writes the setting to localStorage (Automatic is the absence of a value)", () => {
    setSectionRailSetting("on");
    expect(localStorage.getItem(SECTION_RAIL_SETTING_KEY)).toBe("on");
    resetSectionRailStateForTests();
    expect(getSectionRailState().setting).toBe("on");
    setSectionRailSetting("auto");
    expect(localStorage.getItem(SECTION_RAIL_SETTING_KEY)).toBeNull();
  });
});

describe("plugin page icons", () => {
  it("maps only the closed list of icon names, the puzzle otherwise", () => {
    expect(pluginSlotIcon("monitor")).toBe(Monitor);
    expect(pluginSlotIcon("search")).toBe(Search);
    expect(pluginSlotIcon("constructor")).toBe(Puzzle);
    expect(pluginSlotIcon("rocket")).toBe(Puzzle);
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

  it("leaves a code block alone, its copy and wrap buttons outside the <pre> included, and any button (studio.37)", () => {
    document.body.innerHTML = `<main><p id="text">Hello</p>
      <div class="paperclip-markdown-codeblock"><div class="paperclip-markdown-codeblock-actions">
      <button id="copy" type="button"><span id="copy-label">Copy</span></button></div><pre><code>x</code></pre></div>
      <button id="action" type="button">Send</button></main>`;
    expect(swipeStartIsBlocked(document.getElementById("text"), 200, 466)).toBe(false);
    expect(swipeStartIsBlocked(document.getElementById("copy-label"), 200, 466)).toBe(true);
    expect(swipeStartIsBlocked(document.getElementById("copy"), 200, 466)).toBe(true);
    expect(swipeStartIsBlocked(document.getElementById("action"), 200, 466)).toBe(true);
  });

  it("leaves a code block button alone when the touch reports its text rather than its element (STUDIO-0129)", () => {
    document.body.innerHTML = `<main><p id="text">Hello</p>
      <div class="paperclip-markdown-codeblock"><div class="paperclip-markdown-codeblock-actions">
      <button id="copy" type="button"><span id="copy-label">Copy</span></button></div><pre><code>x</code></pre></div></main>`;
    const copyText = document.getElementById("copy-label")!.firstChild!;
    expect(copyText.nodeType).toBe(Node.TEXT_NODE);
    expect(swipeStartIsBlocked(copyText, 200, 466)).toBe(true);
    // The same kind of target on plain text still lets the swipe start.
    expect(swipeStartIsBlocked(document.getElementById("text")!.firstChild, 200, 466)).toBe(false);
    expect(swipeStartIsBlocked(null, 200, 466)).toBe(false);
  });

  it("leaves the controls inside the content alone, but not a whole-row link of a list (STUDIO-0129)", () => {
    document.body.innerHTML = `<main>
      <div class="paperclip-markdown"><p id="prose">Some text <a id="inline-link" href="/x">a link</a></p></div>
      <div id="role-button" role="button">Open run</div><div role="tablist"><span id="tab" role="tab">Tab</span></div>
      <span id="switch" role="switch">On</span><label id="label">Name <span id="label-text">x</span></label>
      <details><summary id="summary">More</summary></details><div role="toolbar"><span id="tool">B</span></div>
      <a id="row-link" href="/PAP/issues/PAP-1"><span id="row-title">A task</span></a></main>`;
    for (const id of ["inline-link", "role-button", "tab", "switch", "label", "label-text", "summary", "tool"]) {
      expect(swipeStartIsBlocked(document.getElementById(id), 200, 466), id).toBe(true);
    }
    expect(swipeStartIsBlocked(document.getElementById("prose"), 200, 466)).toBe(false);
    expect(swipeStartIsBlocked(document.getElementById("row-title"), 200, 466)).toBe(false);
  });

  it("lets a swipe start on the page while the rail marks the root, and blocks it on the rail", () => {
    document.documentElement.dataset.sectionRail = "true";
    try {
      document.body.innerHTML = `<main><p id="text">Hello</p></main>
        <nav data-section-rail=""><a id="link" href="/issues">Tasks</a></nav>`;
      expect(swipeStartIsBlocked(document.getElementById("text"), 200, 466)).toBe(false);
      expect(swipeStartIsBlocked(document.getElementById("link"), 200, 466)).toBe(true);
    } finally {
      delete document.documentElement.dataset.sectionRail;
    }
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

describe("simulated safe areas", () => {
  it("reads top,right,bottom,left, or one number for the right side, and refuses anything else", () => {
    expect(parseTestInsets("0,80,0,0")).toEqual({ top: 0, right: 80, bottom: 0, left: 0 });
    expect(parseTestInsets("80")).toEqual({ top: 0, right: 80, bottom: 0, left: 0 });
    expect(parseTestInsets("")).toBeNull();
    expect(parseTestInsets("0,80")).toBeNull();
    expect(parseTestInsets("0,-1,0,0")).toBeNull();
    expect(parseTestInsets("a,b,c,d")).toBeNull();
  });
});

describe("screen report line", () => {
  it("gives the window, the visual viewport and its offset, the screen, the mode, segments, posture and density", () => {
    const report = {
      innerWidth: 466, innerHeight: 678, visualWidth: 466, visualHeight: 331.25, visualOffsetTop: 0, visualOffsetLeft: 0,
      screenWidth: 466, screenHeight: 1012, displayMode: "home screen" as const, segmentCount: 1, posture: null,
      pixelRatio: 3, railActive: true,
    };
    expect(formatRailScreenReport(report)).toBe(
      "window 466×678 · visual 466×331.3 @0,0 · screen 466×1012 · safe 0,0,0,0 · home screen · segments 1 · posture none · dpr 3 · rail on",
    );
    expect(formatRailScreenReport({ ...report, visualWidth: null, visualHeight: null, displayMode: "browser", railActive: false }))
      .toContain("visual none · screen 466×1012 · safe 0,0,0,0 · browser");
    expect(formatRailScreenReport({ ...report, safeRight: 80, simulatedSafeAreas: true })).toContain("safe 0,80,0,0 (test) · home screen");
  });
});

describe("section order (studio.37)", () => {
  const defaults = ["/chats", "/issues", "/decisions", "action:new-task", "pin:/machines", "pin:/search"];

  it("puts the stored order first and every other section after it, in its default place", () => {
    expect(orderSectionRailKeys(defaults, [])).toEqual(defaults);
    expect(orderSectionRailKeys(defaults, ["pin:/machines", "/decisions"]))
      .toEqual(["pin:/machines", "/decisions", "/chats", "/issues", "action:new-task", "pin:/search"]);
    // A section that is gone (unpinned) is dropped; a new pin comes last.
    expect(orderSectionRailKeys(["/chats", "/issues", "pin:/agents"], ["pin:/machines", "/issues", "/chats"]))
      .toEqual(["/issues", "/chats", "pin:/agents"]);
  });

  it("moves a dragged section to the place of the one it is dropped on", () => {
    expect(moveSectionRailKey(defaults, "pin:/machines", "/chats"))
      .toEqual(["pin:/machines", "/chats", "/issues", "/decisions", "action:new-task", "pin:/search"]);
    expect(moveSectionRailKey(defaults, "/chats", "/decisions"))
      .toEqual(["/issues", "/decisions", "/chats", "action:new-task", "pin:/machines", "pin:/search"]);
    expect(moveSectionRailKey(defaults, "/chats", "/gone")).toEqual(defaults);
  });

  it("stores the order per account and survives broken values", () => {
    expect(sectionRailOrderKey("user 1")).toBe("paperclip.sectionRail.order.v1:user%201");
    expect(sectionRailOrderKey(null)).toBeNull();
    expect(parseSectionRailOrder('["/chats","/chats",3,"/issues"]')).toEqual(["/chats", "/issues"]);
    expect(parseSectionRailOrder("not json")).toEqual([]);
  });
});

describe("floating menus keep clear of the rail (studio.37)", () => {
  it("adds the rail's edges to the collision padding only while the rail is shown", () => {
    setRailReservedEdges(0, 0);
    expect(railCollisionPadding(undefined)).toBeUndefined();
    expect(railCollisionPadding(8)).toBe(8);
    setRailReservedEdges(80, 12);
    expect(getRailReservedEdges()).toEqual({ right: 80, left: 12 });
    expect(railCollisionPadding(undefined)).toEqual({ top: 0, right: 80, bottom: 0, left: 12 });
    expect(railCollisionPadding(8)).toEqual({ top: 8, right: 88, bottom: 8, left: 20 });
    expect(railCollisionPadding({ top: 4 })).toEqual({ top: 4, right: 80, bottom: 0, left: 12 });
    setRailReservedEdges(0, 0);
  });
});
