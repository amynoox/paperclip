// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AllUnfiledBanner } from "./FolderControls";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

describe("AllUnfiledBanner on a narrow column", () => {
  let container: HTMLDivElement;
  let root: Root | null;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = null;
  });

  afterEach(() => {
    if (root) flushSync(() => root?.unmount());
    container.remove();
    document.body.innerHTML = "";
  });

  it("keeps the AllUnfiledBanner sentence at least 12rem wide, moving the button to the next line on a phone", () => {
    const storageKey = "paperclip:test-folder-nudge-wrap";
    window.localStorage.removeItem(storageKey);
    root = createRoot(container);
    flushSync(() => {
      root?.render(
        <AllUnfiledBanner storageKey={storageKey} itemLabelPlural="routines" onCreateFolder={() => {}} />,
      );
    });
    const sentence = [...container.querySelectorAll("span")].find(span => span.textContent?.includes("into folders"));
    expect(sentence?.className).toContain("basis-48");
    expect(sentence?.className).not.toContain("flex-1");
    expect(sentence?.parentElement?.className).toContain("flex-wrap");
  });
});
