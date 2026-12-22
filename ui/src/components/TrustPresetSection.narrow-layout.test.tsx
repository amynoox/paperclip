// @vitest-environment jsdom
import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TrustPresetSection } from "./TrustPresetSection";
import { TooltipProvider } from "@/components/ui/tooltip";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root) {
    flushSync(() => root?.unmount());
  }
  container?.remove();
  root = null;
  container = null;
});

describe("TrustPresetSection on a narrow agent page", () => {
  it("lays the agent-page preset cards out as tiles that stack when the page is narrow", () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    const createdRoot = createRoot(container);
    root = createdRoot;
    flushSync(() => {
      createdRoot.render(
        <TooltipProvider>
          <TrustPresetSection layout="cards" permissions={{ trustPreset: "standard" }} onChange={vi.fn()} aside={<section>Allowed connectors</section>} />
        </TooltipProvider>,
      );
    });
    const tiles = container.querySelector<HTMLElement>("[data-trust-preset-tiles]");
    expect(tiles?.className).toContain("grid-cols-(--gtc-tiles-12rem)");
    expect(tiles?.className).not.toContain("sm:grid-cols-3");
    expect(tiles?.textContent).toContain("Allowed connectors");
  });
});
