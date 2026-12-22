import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { models as claudeFallbackModels } from "@paperclipai/adapter-claude-local";
import { resetClaudeModelsCacheForTests } from "@paperclipai/adapter-claude-local/server";
import { minimumCodexCliVersionForModel } from "@paperclipai/adapter-codex-local";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { models as codexFallbackModels } from "@paperclipai/adapter-codex-local";
import { models as cursorFallbackModels } from "@paperclipai/adapter-cursor-local";
import { models as opencodeFallbackModels } from "@paperclipai/adapter-opencode-local";
import { resetOpenCodeModelsCacheForTests } from "@paperclipai/adapter-opencode-local/server";
import { listAdapterModels, listServerAdapters, refreshAdapterModels, registerServerAdapter, unregisterServerAdapter } from "../adapters/index.js";
import { resetCodexModelsCacheForTests } from "../adapters/codex-models.js";
import { resetClaudeModelsCacheForTests as resetClaudeCatalogForTests } from "../adapters/claude-models.js";
import { setModelCatalogCacheDirForTests } from "../adapters/model-catalog-cache.js";
import { resetCursorModelsCacheForTests, setCursorModelsRunnerForTests } from "../adapters/cursor-models.js";

vi.mock("acpx/runtime", () => ({
  createAcpRuntime: vi.fn(),
  createAgentRegistry: vi.fn(),
  createRuntimeStore: vi.fn(),
  isAcpRuntimeError: vi.fn(() => false),
}));

describe("adapter model listing", () => {
  beforeEach(() => {
    delete process.env.OPENAI_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_BASE_URL;
    delete process.env.ANTHROPIC_BEDROCK_BASE_URL;
    delete process.env.CLAUDE_CODE_USE_BEDROCK;
    delete process.env.PAPERCLIP_OPENCODE_COMMAND;
    resetClaudeModelsCacheForTests();
    resetClaudeCatalogForTests();
    resetCodexModelsCacheForTests();
    setModelCatalogCacheDirForTests(fs.mkdtempSync(path.join(os.tmpdir(), "adapter-models-")));
    resetCursorModelsCacheForTests();
    setCursorModelsRunnerForTests(null);
    resetOpenCodeModelsCacheForTests();
    vi.restoreAllMocks();
  });

  it("returns an empty list for unknown adapters", async () => {
    const models = await listAdapterModels("unknown_adapter");
    expect(models).toEqual([]);
  });

  it("does not expose models for the retired acpx_local tombstone", () => {
    const adapter = listServerAdapters().find((candidate) => candidate.type === "acpx_local");

    expect(adapter?.models).toEqual([]);
  });

  it("returns codex fallback models when no OpenAI key is available", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const models = await listAdapterModels("codex_local");

    expect(models).toEqual(codexFallbackModels);
    // The bare gpt-5.6 alias is intentionally not advertised (Codex has no metadata for it).
    expect(models.some((model) => model.id === "gpt-5.6")).toBe(false);
    expect(models.some((model) => model.id === "gpt-6.3-astra")).toBe(true);
    expect(models.some((model) => model.id === "gpt-6.1-sol")).toBe(true);
    expect(models.some((model) => model.id === "gpt-5.6-sol")).toBe(true);
    expect(models.some((model) => model.id === "gpt-5.6-terra")).toBe(true);
    expect(models.some((model) => model.id === "gpt-5.6-luna")).toBe(true);
    expect(models.some((model) => model.id === "gpt-5.3-codex-spark")).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("returns claude fallback models including the latest Opus alias when no Anthropic key is available", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const models = await listAdapterModels("claude_local");

    expect(models).toEqual(claudeFallbackModels);
    expect(models.some((model) => model.id === "claude-opus-4-8")).toBe(true);
    // Newest release of the most capable family leads the list (#14877).
    expect(models[0]?.id).toBe("claude-fable-5-2");
    expect(models.some((model) => model.id === "claude-sonnet-5")).toBe(true);
    expect(models.some((model) => model.id === "claude-opus-4-5")).toBe(true);
    expect(models.some((model) => model.id === "claude-fable-5-1")).toBe(true);
    expect(models.some((model) => model.id === "claude-fable-5-2")).toBe(true);
    expect(models.some((model) => model.id === "claude-fable-5")).toBe(true);
    expect(models.some((model) => model.id === "claude-mythos-5")).toBe(true);
    // Opus 5 is a current GA flagship and must be offered even when live discovery is unavailable.
    expect(models.some((model) => model.id === "claude-opus-5")).toBe(true);
    expect(models).toContainEqual({ id: "claude-opus-5-5", label: "Claude Opus 5.5" });
    expect(models).toContainEqual({ id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" });
    expect(models).toContainEqual({ id: "claude-haiku-5-5", label: "Claude Haiku 5.5" });
    const haikuIndex = models.findIndex((model) => model.id === "claude-haiku-5-5");
    const olderHaikuIndex = models.findIndex((model) => model.id === "claude-haiku-4-5");
    expect(haikuIndex).toBeGreaterThan(models.findIndex((model) => model.id === "claude-sonnet-5-5"));
    expect(olderHaikuIndex).toBeGreaterThan(haikuIndex);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  // STUDIO-0168: "Refresh models" for Claude reads Anthropic's public models overview. No key is
  // read or sent; listing never calls the network.
  const CLAUDE_OVERVIEW_URL = "https://platform.claude.com/docs/en/models/overview.md";
  const page = (slug: string, name: string) => `[${name}](https://platform.claude.com/docs/en/models/${slug}/overview)`;
  const claudeOverview = [
    "# Models overview",
    `Start with ${page("opus-5-5", "Claude Opus 5.5")} for most workloads.`,
    "| Feature | Claude Fable 5.2 | Claude Opus 5.5 | Claude Haiku 5.5 |",
    "| :---- | :---- | :---- | :---- |",
    `| Model page | ${page("fable-5-2", "Claude Fable 5.2")} | ${page("opus-5-5", "Claude Opus 5.5")} | ${page("haiku-5-5", "Claude Haiku 5.5")} |`,
    "| Claude API ID | `claude-fable-5-2` | `claude-opus-5-5` | `claude-haiku-5-5` |",
    "",
    "| Model | Context window |",
    "| :---- | :---- |",
    `| ${page("mythos-5-2", "Claude Mythos 5.2")} ([limited availability](https://support.claude.com/articles/1)) | 1M tokens |`,
    `| ${page("opus-4-8", "Claude Opus 4.8")} | 1M tokens |`,
    "| Claude Opus 4.1 ([retired](https://platform.claude.com/docs/en/about-claude/model-deprecations)) | 200K tokens |",
    `| ${page("sonnet-4-6", "Claude Sonnet 4.6")} | 1M tokens |`,
  ].join("\n");
  const stubClaudeOverview = () => vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    if (String(input) === CLAUDE_OVERVIEW_URL) return { ok: true, text: async () => claudeOverview } as Response;
    return { ok: false, status: 404, text: async () => "" } as Response;
  });

  it("lists Claude models without calling the network, even with an Anthropic key", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-test";
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    await expect(listAdapterModels("claude_local")).resolves.toEqual(claudeFallbackModels);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("refreshes the Claude list from the public models overview and never sends a key", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-must-not-leave";
    process.env.OPENAI_API_KEY = "sk-openai-must-not-leave";
    const fetchSpy = stubClaudeOverview();

    const refreshed = await refreshAdapterModels("claude_local");
    const ids = refreshed.map((model) => model.id);

    expect(ids[0]).toBe("claude-fable-5-2");
    expect(ids).toEqual(expect.arrayContaining([
      "claude-opus-5-5", "claude-haiku-5-5", "claude-mythos-5-2", "claude-opus-4-8", "claude-sonnet-4-6",
    ]));
    expect(ids).not.toContain("claude-opus-4-1");
    expect(new Set(ids).size).toBe(ids.length);
    expect(refreshed).toContainEqual({ id: "claude-haiku-5-5", label: "Claude Haiku 5.5" });
    expect(ids.indexOf("claude-opus-5-5")).toBeLessThan(ids.indexOf("claude-opus-4-8"));
    expect(fetchSpy.mock.calls.map(([input]) => String(input))).toEqual([CLAUDE_OVERVIEW_URL]);
    expect(JSON.stringify(fetchSpy.mock.calls)).not.toContain("must-not-leave");

    await expect(listAdapterModels("claude_local")).resolves.toEqual(refreshed);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("keeps the last Claude list when the overview fails later, across a restart", async () => {
    stubClaudeOverview();
    const refreshed = await refreshAdapterModels("claude_local");
    expect(refreshed.map((model) => model.id)).toContain("claude-mythos-5-2");

    vi.spyOn(globalThis, "fetch").mockResolvedValue({ ok: true, text: async () => "# Page moved" } as Response);
    await expect(refreshAdapterModels("claude_local")).resolves.toEqual(refreshed);

    resetClaudeCatalogForTests();
    await expect(listAdapterModels("claude_local")).resolves.toEqual(refreshed);
  });

  it("keeps the shipped Claude list when the overview never answered", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));

    await expect(refreshAdapterModels("claude_local")).resolves.toEqual(claudeFallbackModels);
  });

  it("exposes Bedrock-native Fable IDs (never the direct IDs) in Bedrock mode", async () => {
    process.env.CLAUDE_CODE_USE_BEDROCK = "1";
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const models = await listAdapterModels("claude_local");

    // Fable 5.2 leads here too; Anthropic documents only its global inference profile ID.
    expect(models[0]?.id).toBe("global.anthropic.claude-fable-5-2");
    expect(models.map((model) => model.id)).toEqual(expect.arrayContaining([
      "us.anthropic.claude-opus-5-5", "us.anthropic.claude-opus-5", "us.anthropic.claude-sonnet-5-5",
      "us.anthropic.claude-haiku-5-5", "us.anthropic.claude-sonnet-5", "us.anthropic.claude-fable-5-1",
      "us.anthropic.claude-opus-4-7", "us.anthropic.claude-sonnet-4-6",
      "us.anthropic.claude-haiku-4-5-20251001-v1:0",
    ]));
    expect(models).toContainEqual({ id: "us.anthropic.claude-haiku-5-5", label: "Bedrock Haiku 5.5" });
    expect(models.some((model) => model.id === "claude-sonnet-5-5")).toBe(false);
    expect(models.some((model) => model.id === "claude-haiku-5-5")).toBe(false);
    expect(models.map((model) => model.id)).not.toEqual(expect.arrayContaining(["us.anthropic.claude-opus-4-8-v1"]));
    expect(models.some((model) => model.id === "claude-fable-5-1" || model.id === "claude-fable-5-2")).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    ["gemini_local", ["gemini-3.8-flash", "gemini-3.7-flash", "gemini-3.6-flash", "gemini-3.5-flash", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-3-flash-preview"]],
    ["grok_local", ["grok-build", "grok-4.7", "grok-4.6", "grok-4.5"]],
    ["kimi_local", ["kimi-code/kimi-for-coding", "kimi-code/k3", "kimi-code/k3-256k"]],
  ])("lists current %s models without a provider login", async (adapter, expectedIds) => {
    const models = await listAdapterModels(adapter as string);
    expect(models.map((model) => model.id)).toEqual(expect.arrayContaining(expectedIds as string[]));
    expect(new Set(models.map((model) => model.id)).size).toBe(models.length);
    if (adapter === "gemini_local") {
      expect(models.some((model) => model.id.startsWith("gemini-2.0-"))).toBe(false);
    }
    if (adapter === "kimi_local") {
      expect(models).toContainEqual({ id: "kimi-code/kimi-for-coding", label: "K2.8 Preview" });
    }
  });

  it("includes current Cursor fallbacks when runtime discovery is unavailable", async () => {
    setCursorModelsRunnerForTests(() => ({ status: 1, stdout: "", stderr: "", hasError: true }));
    const models = await listAdapterModels("cursor");
    expect(models.map((model) => model.id)).toEqual(expect.arrayContaining([
      "composer-2.5", "claude-opus-5-5", "claude-fable-5-1", "claude-sonnet-5",
      "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "grok-4.7", "gemini-3.8-flash", "muse-spark-1.3",
    ]));
  });

  // STUDIO-0168: "Refresh models" reads the public Codex catalogue of the latest openai/codex
  // release. No key is read or sent; listing never calls the network.
  const CODEX_RELEASE_URL = "https://api.github.com/repos/openai/codex/releases/latest";
  const CODEX_CATALOG_URL = "https://raw.githubusercontent.com/openai/codex/rust-v0.179.0/codex-rs/models-manager/models.json";
  const codexCatalog = {
    models: [
      { slug: "gpt-6.3-astra", visibility: "list", minimal_client_version: "0.177.0", priority: 2 },
      { slug: "gpt-7-nova", visibility: "list", minimal_client_version: "0.190.0", priority: 1 },
      { slug: "codex-auto-review", visibility: "hide", minimal_client_version: "0.100.0", priority: 0 },
      { slug: "gpt-5.5", visibility: "list", minimal_client_version: "0.124.0", priority: 3 },
    ],
  };
  const stubCodexCatalog = () => vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    if (url === CODEX_RELEASE_URL) return { ok: true, json: async () => ({ tag_name: "rust-v0.179.0" }) } as Response;
    if (url === CODEX_CATALOG_URL) return { ok: true, json: async () => codexCatalog } as Response;
    return { ok: false, status: 404, json: async () => ({}) } as Response;
  });

  it("lists Codex models without calling the network, even with an OpenAI key", async () => {
    process.env.OPENAI_API_KEY = "sk-test";
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const models = await listAdapterModels("codex_local");

    expect(models).toEqual(codexFallbackModels);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("refreshes the Codex list from the public catalogue and never sends a key", async () => {
    process.env.OPENAI_API_KEY = "sk-openai-must-not-leave";
    process.env.ANTHROPIC_API_KEY = "sk-ant-must-not-leave";
    const fetchSpy = stubCodexCatalog();

    const refreshed = await refreshAdapterModels("codex_local");

    expect(refreshed).toEqual([
      { id: "gpt-7-nova", label: "gpt-7-nova (Codex CLI 0.190.0+)" },
      { id: "gpt-6.3-astra", label: "gpt-6.3-astra" },
      { id: "gpt-5.5", label: "gpt-5.5" },
    ]);
    expect(fetchSpy.mock.calls.map(([input]) => String(input))).toEqual([CODEX_RELEASE_URL, CODEX_CATALOG_URL]);
    expect(JSON.stringify(fetchSpy.mock.calls)).not.toContain("must-not-leave");
    // A model this build does not ship carries the catalogue's floor to the Test and the run check;
    // a shipped model keeps its verified floor.
    expect(minimumCodexCliVersionForModel("gpt-7-nova")).toBe("0.190.0");
    expect(minimumCodexCliVersionForModel("gpt-6.3-astra")).toBe("0.177.3");

    await expect(listAdapterModels("codex_local")).resolves.toEqual(refreshed);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("keeps the last Codex list when the catalogue fails later, across a restart", async () => {
    stubCodexCatalog();
    const refreshed = await refreshAdapterModels("codex_local");

    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    await expect(refreshAdapterModels("codex_local")).resolves.toEqual(refreshed);

    resetCodexModelsCacheForTests();
    await expect(listAdapterModels("codex_local")).resolves.toEqual(refreshed);
    expect(minimumCodexCliVersionForModel("gpt-7-nova")).toBe("0.190.0");
  });

  it("keeps the shipped Codex list when the catalogue never answered", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue({ ok: false, status: 503, json: async () => ({}) } as Response);

    await expect(refreshAdapterModels("codex_local")).resolves.toEqual(codexFallbackModels);
    expect(minimumCodexCliVersionForModel("gpt-7-nova")).toBeNull();
  });

  // STUDIO-0168: an external adapter that takes the place of a built-in engine cannot reach the
  // public lists, which live in this server.
  const externalAdapter = (type: "claude_local" | "codex_local") => ({
    type,
    execute: async () => ({ exitCode: 0, signal: null, timedOut: false }),
    testEnvironment: async () => ({ adapterType: type, status: "pass" as const, checks: [], testedAt: new Date(0).toISOString() }),
  });

  it("serves the public Codex list behind an external adapter with a fixed list", async () => {
    const fixed = [{ id: "gpt-5.5", label: "gpt-5.5" }];
    registerServerAdapter({ ...externalAdapter("codex_local"), models: fixed });
    try {
      const fetchSpy = stubCodexCatalog();
      await expect(listAdapterModels("codex_local")).resolves.toEqual(fixed);
      expect(fetchSpy).not.toHaveBeenCalled();

      const refreshed = await refreshAdapterModels("codex_local");
      expect(refreshed.map((model) => model.id)).toEqual(["gpt-7-nova", "gpt-6.3-astra", "gpt-5.5"]);
      expect(minimumCodexCliVersionForModel("gpt-7-nova")).toBe("0.190.0");

      vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
      await expect(refreshAdapterModels("codex_local")).resolves.toEqual(refreshed);
      resetCodexModelsCacheForTests();
      await expect(listAdapterModels("codex_local")).resolves.toEqual(refreshed);
    } finally {
      unregisterServerAdapter("codex_local");
    }
  });

  it("serves the public Claude list behind an external adapter whose own refresh finds nothing new", async () => {
    const own = vi.fn(async () => [...claudeFallbackModels].reverse());
    registerServerAdapter({ ...externalAdapter("claude_local"), models: claudeFallbackModels, listModels: own, refreshModels: own });
    try {
      stubClaudeOverview();
      const refreshed = await refreshAdapterModels("claude_local");
      expect(own).toHaveBeenCalled();
      expect(refreshed).toContainEqual({ id: "claude-mythos-5-2", label: "Claude Mythos 5.2" });
      await expect(listAdapterModels("claude_local")).resolves.toEqual(refreshed);
    } finally {
      unregisterServerAdapter("claude_local");
    }
  });

  it("keeps the external adapter's own list when the public source never answered", async () => {
    const fixed = [{ id: "plugin-model", label: "Plugin Model" }];
    registerServerAdapter({ ...externalAdapter("claude_local"), models: fixed });
    try {
      vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
      await expect(refreshAdapterModels("claude_local")).resolves.toEqual(fixed);
      await expect(listAdapterModels("claude_local")).resolves.toEqual(fixed);
    } finally {
      unregisterServerAdapter("claude_local");
    }
  });

  it("never asks the public sources for a type this server has no list for", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    registerServerAdapter({ ...externalAdapter("codex_local"), type: "external_only", models: [{ id: "x", label: "X" }] });
    try {
      await expect(refreshAdapterModels("external_only")).resolves.toEqual([{ id: "x", label: "X" }]);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      unregisterServerAdapter("external_only");
    }
  });

  it("uses a custom Codex adapter's model and refresh hooks", async () => {
    const builtin = listServerAdapters().find((adapter) => adapter.type === "codex_local")!;
    const customModels = [{ id: "plugin-codex", label: "Plugin Codex" }];
    const listModels = vi.fn(async () => customModels);
    const refreshModels = vi.fn(async () => customModels);
    registerServerAdapter({ ...builtin, models: [], listModels, refreshModels });
    try {
      await expect(listAdapterModels("codex_local")).resolves.toEqual(customModels);
      await expect(refreshAdapterModels("codex_local")).resolves.toEqual(customModels);
      expect(listModels).toHaveBeenCalledOnce();
      expect(refreshModels).toHaveBeenCalledOnce();

      process.env.PAPERCLIP_ADAPTER_MODELS = JSON.stringify({
        codex_local: [{ id: "declared-codex", label: "Declared Codex" }],
      });
      const declared = [{ id: "declared-codex", label: "Declared Codex" }];
      await expect(listAdapterModels("codex_local")).resolves.toEqual(declared);
      await expect(refreshAdapterModels("codex_local")).resolves.toEqual(declared);
      expect(listModels).toHaveBeenCalledOnce();
      expect(refreshModels).toHaveBeenCalledOnce();
    } finally {
      delete process.env.PAPERCLIP_ADAPTER_MODELS;
      unregisterServerAdapter("codex_local");
    }
  });


  it("returns cursor fallback models when CLI discovery is unavailable", async () => {
    setCursorModelsRunnerForTests(() => ({
      status: null,
      stdout: "",
      stderr: "",
      hasError: true,
    }));

    const models = await listAdapterModels("cursor");
    expect(models).toEqual(cursorFallbackModels);
  });

  it("returns current provider-qualified OpenCode models when discovery is unavailable", async () => {
    process.env.PAPERCLIP_OPENCODE_COMMAND = "__paperclip_missing_opencode_command__";

    const models = await listAdapterModels("opencode_local");

    expect(models).toEqual(opencodeFallbackModels);
    expect(models.map((model) => model.id)).toEqual(expect.arrayContaining(["openai/gpt-6-astra", "openai/gpt-6.1-sol", "openai/gpt-6-sol", "openai/gpt-6-luna", "openai/gpt-5.6-sol", "openai/gpt-5.6-terra", "openai/gpt-5.6-luna", "anthropic/claude-opus-5-5", "anthropic/claude-opus-5", "anthropic/claude-fable-5-1", "anthropic/claude-sonnet-5-5", "anthropic/claude-sonnet-5", "google/gemini-3.8-flash", "xai/grok-4.7"]));
  });

  it("loads cursor models dynamically and caches them", async () => {
    const runner = vi.fn(() => ({
      status: 0,
      stdout: "Available models: auto, composer-1.5, gpt-5.3-codex-high, sonnet-4.6",
      stderr: "",
      hasError: false,
    }));
    setCursorModelsRunnerForTests(runner);

    const first = await listAdapterModels("cursor");
    const second = await listAdapterModels("cursor");

    expect(runner).toHaveBeenCalledTimes(1);
    expect(first).toEqual(second);
    expect(first.some((model) => model.id === "auto")).toBe(true);
    expect(first.some((model) => model.id === "gpt-5.3-codex-high")).toBe(true);
    expect(first.some((model) => model.id === "composer-1")).toBe(true);
  });

  describe("PAPERCLIP_ADAPTER_MODELS declared models", () => {
    afterEach(() => {
      delete process.env.PAPERCLIP_ADAPTER_MODELS;
    });

    it("prefers declared env models over adapter discovery", async () => {
      process.env.PAPERCLIP_ADAPTER_MODELS = JSON.stringify({
        opencode_local: [
          { id: "tensorix/deepseek/deepseek-chat-v3.1", label: "DeepSeek v3.1" },
          { id: "tensorix/z-ai/glm-4.7" },
        ],
      });

      const models = await listAdapterModels("opencode_local");

      expect(models).toEqual([
        { id: "tensorix/deepseek/deepseek-chat-v3.1", label: "DeepSeek v3.1" },
        { id: "tensorix/z-ai/glm-4.7", label: "tensorix/z-ai/glm-4.7" },
      ]);
    });

    it("uses declared Codex models for both listing and refresh", async () => {
      process.env.PAPERCLIP_ADAPTER_MODELS = JSON.stringify({
        codex_local: [{ id: "private-codex", label: "Private Codex" }],
      });
      const declared = [{ id: "private-codex", label: "Private Codex" }];

      await expect(listAdapterModels("codex_local")).resolves.toEqual(declared);
      await expect(refreshAdapterModels("codex_local")).resolves.toEqual(declared);
    });

    it("observes env changes between calls (memo keyed by raw env value)", async () => {
      process.env.PAPERCLIP_ADAPTER_MODELS = JSON.stringify({
        opencode_local: [{ id: "model-a" }],
      });
      expect(await listAdapterModels("opencode_local")).toEqual([
        { id: "model-a", label: "model-a" },
      ]);

      process.env.PAPERCLIP_ADAPTER_MODELS = JSON.stringify({
        opencode_local: [{ id: "model-b" }],
      });
      expect(await listAdapterModels("opencode_local")).toEqual([
        { id: "model-b", label: "model-b" },
      ]);
    });

    it("fails soft on malformed values: falls back to adapter models instead of throwing", async () => {
      process.env.PAPERCLIP_ADAPTER_MODELS = "{not json";
      process.env.PAPERCLIP_OPENCODE_COMMAND = "__paperclip_missing_opencode_command__";
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      const models = await listAdapterModels("opencode_local");
      expect(models).toEqual(opencodeFallbackModels);

      // Parsing is memoized per raw value: a second call must not re-log.
      const callsAfterFirst = errorSpy.mock.calls.length;
      expect(callsAfterFirst).toBeGreaterThan(0);
      await listAdapterModels("opencode_local");
      expect(errorSpy.mock.calls.length).toBe(callsAfterFirst);
    });

    it("ignores declared models for adapters not in the map", async () => {
      process.env.PAPERCLIP_ADAPTER_MODELS = JSON.stringify({
        opencode_local: [{ id: "model-a" }],
      });
      const models = await listAdapterModels("codex_local");
      expect(models).toEqual(codexFallbackModels);
    });
  });
});
