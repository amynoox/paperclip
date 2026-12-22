import type { AdapterModel } from "./types.js";
import {
  models as codexFallbackModels,
  setCodexCatalogMinimumCliVersions,
} from "@paperclipai/adapter-codex-local";
import {
  fetchPublicSource,
  readStoredModelCatalog,
  writeStoredModelCatalog,
  type CatalogModel,
  type StoredModelCatalog,
} from "./model-catalog-cache.js";

// STUDIO-0168: "Refresh models" reads the official public Codex catalogue, with no key: the
// models.json the latest openai/codex release ships. No OpenAI key is read or sent, so the
// list never touches the account a role runs on. Listing never calls the network: it serves
// the last list a refresh brought back (kept on disk), else the list this build ships.
const ADAPTER_TYPE = "codex_local";
const CODEX_LATEST_RELEASE_URL = "https://api.github.com/repos/openai/codex/releases/latest";
const CODEX_CATALOG_PATH = "codex-rs/models-manager/models.json";
const RELEASE_TAG_RE = /^[A-Za-z0-9._-]+$/;
const CLI_VERSION_RE = /^\d+\.\d+\.\d+$/;

const shippedModelIds = new Set(codexFallbackModels.map((model) => model.id));

let current: StoredModelCatalog | null = null;
let loading: Promise<void> | null = null;

function applyCatalog(catalog: StoredModelCatalog): void {
  current = catalog;
  const floors: Record<string, string> = {};
  for (const model of catalog.models) {
    if (model.minimumCliVersion) floors[model.id] = model.minimumCliVersion;
  }
  setCodexCatalogMinimumCliVersions(floors);
}

function ensureLoaded(): Promise<void> {
  loading ??= readStoredModelCatalog(ADAPTER_TYPE).then((stored) => {
    if (stored && !current) applyCatalog(stored);
  });
  return loading;
}

/**
 * Models the catalogue lists in the picker (visibility "list"), in its priority order. A model
 * this build does not ship yet carries the Codex CLI version the catalogue says it needs: its
 * label shows it, and the Test and the run check it against the role machine's CLI. Shipped
 * models keep their verified floors.
 */
export function parseCodexCatalog(payload: unknown): CatalogModel[] {
  const entries = (payload as { models?: unknown } | null)?.models;
  if (!Array.isArray(entries)) return [];
  const listed: Array<{ id: string; floor: string | null; priority: number; index: number }> = [];
  entries.forEach((entry, index) => {
    if (typeof entry !== "object" || entry === null) return;
    const record = entry as Record<string, unknown>;
    if (record.visibility !== "list" || typeof record.slug !== "string" || !record.slug.trim()) return;
    const floor = typeof record.minimal_client_version === "string" && CLI_VERSION_RE.test(record.minimal_client_version.trim())
      ? record.minimal_client_version.trim()
      : null;
    const priority = typeof record.priority === "number" && Number.isFinite(record.priority)
      ? record.priority
      : Number.MAX_SAFE_INTEGER;
    listed.push({ id: record.slug.trim(), floor, priority, index });
  });
  listed.sort((a, b) => a.priority - b.priority || a.index - b.index);
  const seen = new Set<string>();
  const models: CatalogModel[] = [];
  for (const { id, floor } of listed) {
    if (seen.has(id)) continue;
    seen.add(id);
    const newModel = !shippedModelIds.has(id) && floor !== null;
    models.push({
      id,
      label: newModel ? `${id} (Codex CLI ${floor}+)` : id,
      minimumCliVersion: newModel ? floor : null,
    });
  }
  return models;
}

async function fetchCodexCatalog(): Promise<StoredModelCatalog | null> {
  const release = await fetchPublicSource(CODEX_LATEST_RELEASE_URL, "json");
  const tag = (release as { tag_name?: unknown } | null)?.tag_name;
  if (typeof tag !== "string" || !RELEASE_TAG_RE.test(tag)) return null;
  const payload = await fetchPublicSource(
    `https://raw.githubusercontent.com/openai/codex/${tag}/${CODEX_CATALOG_PATH}`,
    "json",
  );
  const models = parseCodexCatalog(payload);
  if (models.length === 0) return null;
  return { source: `openai/codex ${tag}`, fetchedAt: new Date().toISOString(), models };
}

function currentModels(): AdapterModel[] {
  if (!current) return codexFallbackModels.map((model) => ({ id: model.id, label: model.label }));
  return current.models.map((model) => ({ id: model.id, label: model.label }));
}

/** The list the last refresh brought back; null when none did. */
export async function publishedCodexModels(): Promise<AdapterModel[] | null> {
  await ensureLoaded();
  return current ? currentModels() : null;
}

export async function listCodexModels(): Promise<AdapterModel[]> {
  await ensureLoaded();
  return currentModels();
}

/** Fetch the catalogue again; when the source fails, the last list it gave stays. */
export async function refreshCodexModels(): Promise<AdapterModel[]> {
  await ensureLoaded();
  const fetched = await fetchCodexCatalog();
  if (fetched) {
    applyCatalog(fetched);
    await writeStoredModelCatalog(ADAPTER_TYPE, fetched);
  }
  return currentModels();
}

export function resetCodexModelsCacheForTests() {
  current = null;
  loading = null;
  setCodexCatalogMinimumCliVersions({});
}
