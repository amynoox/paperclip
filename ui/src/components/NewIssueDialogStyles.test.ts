import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const stylesheet = readFileSync(new URL("../index.css", import.meta.url), "utf8");

describe("New task close row styles (STUDIO-0129)", () => {
  it("is hidden on a desktop with a mouse", () => {
    expect(stylesheet).toMatch(/\n\.new-task-close-row \{\n {2}display: none;\n\}/);
  });

  it("shows on a narrow screen and on a touch screen", () => {
    expect(stylesheet).toMatch(
      /@media \(max-width: 767\.98px\), \(pointer: coarse\) \{\n {2}\.new-task-close-row \{\n {4}display: flex;\n {2}\}\n\}/,
    );
  });

  it("shows whenever the section rail is shown", () => {
    expect(stylesheet).toMatch(/html\[data-section-rail="true"\] \.new-task-close-row \{\n {2}display: flex;\n\}/);
  });
});
