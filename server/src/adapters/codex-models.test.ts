import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { models as codexFallbackModels } from "@paperclipai/adapter-codex-local";

import { listCodexModels, parseCodexCatalog, resetCodexModelsCacheForTests } from "./codex-models.js";
import { setModelCatalogCacheDirForTests } from "./model-catalog-cache.js";

// STUDIO-0168: the Codex list comes from the public catalogue of the latest openai/codex release
// (codex-rs/models-manager/models.json), not from the server's own models_cache.json. These cases
// check how that catalogue is read; adapter-models.test.ts covers the refresh itself.

function entry(overrides: Record<string, unknown>): Record<string, unknown> {
  return { slug: "gpt-test", visibility: "list", minimal_client_version: "0.100.0", priority: 10, ...overrides };
}

describe("codex model catalogue", () => {
  let cacheDir: string;

  beforeEach(() => {
    cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-codex-models-"));
    setModelCatalogCacheDirForTests(cacheDir);
    resetCodexModelsCacheForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetCodexModelsCacheForTests();
    setModelCatalogCacheDirForTests(null);
    fs.rmSync(cacheDir, { recursive: true, force: true });
  });

  it("lists the shipped models in their order, without any call, before a refresh", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    await expect(listCodexModels()).resolves.toEqual(codexFallbackModels);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("keeps only models the catalogue lists in the picker", () => {
    const models = parseCodexCatalog({
      models: [
        entry({ slug: "gpt-5.5" }),
        entry({ slug: "gpt-reserve", visibility: "hide" }),
        entry({ slug: "codex-auto-review", visibility: null }),
      ],
    });
    expect(models.map((model) => model.id)).toEqual(["gpt-5.5"]);
  });

  it("ignores entries whose slug is missing or empty, and repeated slugs", () => {
    const models = parseCodexCatalog({
      models: [
        entry({ slug: "" }),
        { visibility: "list", priority: 1 },
        entry({ slug: "gpt-5.5", priority: 2 }),
        entry({ slug: "gpt-5.5", priority: 3 }),
        "not an entry",
      ],
    });
    expect(models.map((model) => model.id)).toEqual(["gpt-5.5"]);
  });

  it("reads nothing from a malformed catalogue", () => {
    expect(parseCodexCatalog(null)).toEqual([]);
    expect(parseCodexCatalog("{not json")).toEqual([]);
    expect(parseCodexCatalog({ fetched_at: "2026-09-09T00:00:00Z" })).toEqual([]);
  });

  it("orders by catalogue priority and names the CLI floor only for a model this build does not ship", () => {
    const shipped = codexFallbackModels[0]!.id;
    const models = parseCodexCatalog({
      models: [
        entry({ slug: shipped, priority: 3, minimal_client_version: "0.100.0" }),
        entry({ slug: "gpt-new-floor", priority: 1, minimal_client_version: "0.190.0" }),
        entry({ slug: "gpt-new-no-floor", priority: 2, minimal_client_version: "next" }),
      ],
    });
    expect(models).toEqual([
      { id: "gpt-new-floor", label: "gpt-new-floor (Codex CLI 0.190.0+)", minimumCliVersion: "0.190.0" },
      { id: "gpt-new-no-floor", label: "gpt-new-no-floor", minimumCliVersion: null },
      { id: shipped, label: shipped, minimumCliVersion: null },
    ]);
  });
});
