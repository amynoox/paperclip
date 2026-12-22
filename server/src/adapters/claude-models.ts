import type { AdapterModel } from "./types.js";
import { models as claudeFallbackModels } from "@paperclipai/adapter-claude-local";
import {
  listClaudeModels as listBedrockAwareClaudeModels,
  sortClaudeModels,
} from "@paperclipai/adapter-claude-local/server";
import {
  fetchPublicSource,
  readStoredModelCatalog,
  writeStoredModelCatalog,
  type CatalogModel,
  type StoredModelCatalog,
} from "./model-catalog-cache.js";

// STUDIO-0168: "Refresh models" for Claude roles reads Anthropic's public models overview, with
// no key. No Anthropic key is read or sent, so the list never touches the account or the
// subscription a role runs on. Listing never calls the network: it serves the last list a
// refresh brought back (kept on disk), else the list this build ships. Bedrock keeps its own
// region-qualified list.
const ADAPTER_TYPE = "claude_local";
const CLAUDE_MODELS_OVERVIEW_URL = "https://platform.claude.com/docs/en/models/overview.md";
const MODEL_PAGE_LINK_RE = /\[(Claude [A-Za-z]+ [0-9.]+)\]\(https:\/\/platform\.claude\.com\/docs\/en\/models\/([a-z]+(?:-[0-9]+)+)\/overview\)/g;
const API_ID_RE = /`(claude-[a-z]+(?:-[0-9]+)+)`/g;

let current: StoredModelCatalog | null = null;
let loading: Promise<void> | null = null;

function isBedrockEnv(): boolean {
  const flag = process.env.CLAUDE_CODE_USE_BEDROCK;
  const baseUrl = process.env.ANTHROPIC_BEDROCK_BASE_URL;
  return flag === "1" || flag === "true" || (typeof baseUrl === "string" && baseUrl.trim().length > 0);
}

function ensureLoaded(): Promise<void> {
  loading ??= readStoredModelCatalog(ADAPTER_TYPE).then((stored) => {
    if (stored && !current) current = stored;
  });
  return loading;
}

function labelFromId(id: string): string {
  const [family, ...version] = id.replace(/^claude-/, "").split("-");
  return `Claude ${family.charAt(0).toUpperCase()}${family.slice(1)} ${version.join(".")}`;
}

/**
 * Models the overview lists in its tables: the "Claude API ID" row of the latest models, and every
 * model that links to its own page (retired models carry no page link). Labels come from the page.
 */
export function parseClaudeModelsOverview(markdown: unknown): CatalogModel[] {
  if (typeof markdown !== "string") return [];
  const labels = new Map<string, string>();
  for (const line of markdown.split("\n")) {
    if (!line.trimStart().startsWith("|")) continue;
    for (const match of line.matchAll(MODEL_PAGE_LINK_RE)) {
      const id = `claude-${match[2]}`;
      if (!labels.has(id)) labels.set(id, match[1]);
    }
    if (/^\|\s*Claude API ID\s*\|/.test(line.trim())) {
      for (const match of line.matchAll(API_ID_RE)) {
        if (!labels.has(match[1])) labels.set(match[1], labelFromId(match[1]));
      }
    }
  }
  return sortClaudeModels([...labels].map(([id, label]) => ({ id, label })))
    .map((model) => ({ id: model.id, label: model.label, minimumCliVersion: null }));
}

function currentModels(): AdapterModel[] {
  if (!current) return claudeFallbackModels.map((model) => ({ id: model.id, label: model.label }));
  return current.models.map((model) => ({ id: model.id, label: model.label }));
}

/** The list the last refresh brought back; null when none did, or on Bedrock, which has its own. */
export async function publishedClaudeModels(): Promise<AdapterModel[] | null> {
  if (isBedrockEnv()) return null;
  await ensureLoaded();
  return current ? currentModels() : null;
}

export async function listClaudeModels(): Promise<AdapterModel[]> {
  if (isBedrockEnv()) return listBedrockAwareClaudeModels();
  await ensureLoaded();
  return currentModels();
}

/** Read the overview again; when the page fails or changes shape, the last list it gave stays. */
export async function refreshClaudeModels(): Promise<AdapterModel[]> {
  if (isBedrockEnv()) return listBedrockAwareClaudeModels();
  await ensureLoaded();
  const models = parseClaudeModelsOverview(await fetchPublicSource(CLAUDE_MODELS_OVERVIEW_URL, "text"));
  if (models.length > 0) {
    current = { source: CLAUDE_MODELS_OVERVIEW_URL, fetchedAt: new Date().toISOString(), models };
    await writeStoredModelCatalog(ADAPTER_TYPE, current);
  }
  return currentModels();
}

export function resetClaudeModelsCacheForTests() {
  current = null;
  loading = null;
}
