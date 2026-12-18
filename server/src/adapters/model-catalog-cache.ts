import fs from "node:fs/promises";
import path from "node:path";
import type { AdapterModel } from "./types.js";
import { resolvePaperclipInstanceRoot } from "../home-paths.js";

// STUDIO-0168: the last model list a keyless public source returned, kept on disk so the
// list "Refresh models" brought back survives a later failure of that source and a restart.

export interface CatalogModel extends AdapterModel {
  /** Oldest CLI the source says the model needs; null when it names none. */
  minimumCliVersion: string | null;
}

export interface StoredModelCatalog {
  source: string;
  fetchedAt: string;
  models: CatalogModel[];
}

let cacheDirOverride: string | null = null;

export function setModelCatalogCacheDirForTests(dir: string | null): void {
  cacheDirOverride = dir;
}

function cacheFile(adapterType: string): string {
  const dir = cacheDirOverride ?? path.resolve(resolvePaperclipInstanceRoot(), "cache", "adapter-models");
  return path.join(dir, `${adapterType}.json`);
}

function asCatalogModel(value: unknown): CatalogModel | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.id !== "string" || !record.id.trim()) return null;
  const label = typeof record.label === "string" && record.label.trim() ? record.label : record.id;
  const minimumCliVersion = typeof record.minimumCliVersion === "string" ? record.minimumCliVersion : null;
  return { id: record.id, label, minimumCliVersion };
}

export async function readStoredModelCatalog(adapterType: string): Promise<StoredModelCatalog | null> {
  try {
    const parsed = JSON.parse(await fs.readFile(cacheFile(adapterType), "utf8")) as Record<string, unknown>;
    if (!Array.isArray(parsed.models)) return null;
    const models = parsed.models.map(asCatalogModel).filter((model): model is CatalogModel => model !== null);
    if (models.length === 0) return null;
    return {
      source: typeof parsed.source === "string" ? parsed.source : "",
      fetchedAt: typeof parsed.fetchedAt === "string" ? parsed.fetchedAt : "",
      models,
    };
  } catch {
    return null;
  }
}

export async function writeStoredModelCatalog(adapterType: string, catalog: StoredModelCatalog): Promise<void> {
  const file = cacheFile(adapterType);
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(temporary, JSON.stringify(catalog));
    await fs.rename(temporary, file);
  } catch {
    // The list still serves from memory; the next successful refresh writes it again.
    await fs.rm(temporary, { force: true }).catch(() => undefined);
  }
}

/** One fetch of a public source: a failure or a timeout gives null, never an error. */
export async function fetchPublicSource(url: string, as: "json" | "text", timeoutMs = 10_000): Promise<unknown> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      headers: { Accept: as === "json" ? "application/json" : "text/markdown, text/plain" },
      signal: controller.signal,
    });
    if (!response.ok) return null;
    return as === "json" ? await response.json() : await response.text();
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}
