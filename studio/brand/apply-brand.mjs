#!/usr/bin/env node
// Puts the product name of studio/brand/brand.json in the readable texts of built files.
//
// Only text is touched: JavaScript string literals, template chunks and regular
// expressions, JSON string values (parsed, never by a blind search), plus HTML,
// Markdown, text, SVG and web manifest files. Identifiers stay as they are: the lower-case and upper-case
// forms, the name glued to another word or after `-`, `.`, `/`, `@`, `$` or `_`
// (headers such as X-Paperclip-Run-Id, packages, env vars), object keys and import
// paths. brand.json lists the few phrases kept although readable (contracts read
// by other systems). A regular expression accepts both names, so texts already
// stored keep matching.
//
// Usage: node studio/brand/apply-brand.mjs [--check] [--dists-under <dir>]... <dir>...
//   --check            write nothing; exit 1 when a file would change
//   --dists-under DIR  also process every `dist` folder below DIR (node_modules skipped)
import { readFileSync, writeFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const brand = JSON.parse(readFileSync(join(here, "brand.json"), "utf8"));

function loadAcorn() {
  const fromServer = createRequire(join(here, "..", "..", "server", "package.json"));
  return fromServer("acorn");
}

const FORBIDDEN_BEFORE = /[A-Za-z0-9_@$.\/\\-]/;
const WORD_AFTER = /[A-Za-z0-9_]/;

// Index list of the occurrences of the old name that are readable words.
export function wordPositions(text, config = brand) {
  const from = config.replaces;
  const out = [];
  // A string that is exactly one of these names stays whole (the same words inside a sentence still change).
  if ((config.keepWholeString ?? []).includes(text)) return out;
  let i = text.indexOf(from);
  while (i !== -1) {
    const before = i > 0 ? text[i - 1] : "";
    const after = text[i + from.length] ?? "";
    // An escape such as \n or \t right before the word counts as a separator.
    const escaped = i >= 2 && text[i - 2] === "\\" && /[nrtbfv]/.test(before) && text[i - 3] !== "\\";
    const ok = (before === "" || escaped || !FORBIDDEN_BEFORE.test(before)) && !WORD_AFTER.test(after)
      && !text.slice(Math.max(0, i - 3), i).endsWith("(?:")
      && !config.keepWhenStartingWith.some(k => text.startsWith(k, i))
      && !config.keepWhenPrecededBy.some(k => text.slice(0, i).endsWith(k));
    if (ok) out.push(i);
    i = text.indexOf(from, i + from.length);
  }
  return out;
}

function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

export function brandText(text, config = brand) {
  const pos = wordPositions(text, config);
  let out = text;
  for (let k = pos.length - 1; k >= 0; k--) out = out.slice(0, pos[k]) + config.name + out.slice(pos[k] + config.replaces.length);
  for (const url of config.unlinkMarkdownTo) {
    out = out.replace(new RegExp(`\\[([^\\]\\n]+)\\]\\(${escapeRe(url)}[^)\\s]*\\)`, "g"), "$1");
  }
  return out;
}

export function brandPattern(pattern, config = brand) {
  const pos = wordPositions(pattern, config);
  let out = pattern;
  const both = `(?:${config.replaces}|${config.name})`;
  for (let k = pos.length - 1; k >= 0; k--) {
    const inClass = /\[[^\]]*$/.test(out.slice(0, pos[k]));
    if (!inClass) out = out.slice(0, pos[k]) + both + out.slice(pos[k] + config.replaces.length);
  }
  return out;
}

export function brandScript(code, config = brand, acorn = loadAcorn()) {
  if (!code.includes(config.replaces)) return { code, changed: 0, parsed: true };
  const options = { ecmaVersion: "latest", allowHashBang: true, allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true, allowImportExportEverywhere: true };
  let ast;
  try { ast = acorn.parse(code, { ...options, sourceType: "module" }); }
  catch { try { ast = acorn.parse(code, { ...options, sourceType: "script" }); } catch { return { code, changed: 0, parsed: false }; } }
  const edits = [];
  const visit = (node, parent, key) => {
    if (!node || typeof node.type !== "string") return;
    const isKey = parent && (parent.type === "Property" || parent.type === "PropertyDefinition" || parent.type === "MethodDefinition") && key === "key" && !parent.computed;
    const isSource = key === "source" && /^(Import|Export)/.test(parent?.type ?? "");
    if (node.type === "Literal" && typeof node.value === "string" && !isKey && !isSource) {
      const raw = code.slice(node.start + 1, node.end - 1);
      const next = brandText(raw, config);
      if (next !== raw) edits.push([node.start + 1, node.end - 1, next]);
    } else if (node.type === "TemplateElement") {
      const raw = code.slice(node.start, node.end);
      const next = brandText(raw, config);
      if (next !== raw) edits.push([node.start, node.end, next]);
    } else if (node.type === "Literal" && node.regex) {
      const raw = node.regex.pattern;
      const next = brandPattern(raw, config);
      if (next !== raw) edits.push([node.start + 1, node.start + 1 + raw.length, next]);
    }
    for (const k of Object.keys(node)) {
      if (k === "loc" || k === "range") continue;
      const child = node[k];
      if (Array.isArray(child)) { for (const c of child) visit(c, node, k); }
      else if (child && typeof child.type === "string") visit(child, node, k);
    }
  };
  visit(ast, null, null);
  edits.sort((a, b) => b[0] - a[0]);
  let out = code;
  for (const [s, e, text] of edits) out = out.slice(0, s) + text + out.slice(e);
  return { code: out, changed: edits.length, parsed: true };
}

const SCRIPT = /\.(m|c)?js$/;
const TEXT = /\.(html|md|txt|svg|webmanifest)$/;
const JSON_FILE = /\.json$/;

// JSON data: only string values change, never keys (parsed as one expression).
export function brandJson(text, config = brand, acorn = loadAcorn()) {
  const wrapped = brandScript("(" + text + "\n)", config, acorn);
  if (!wrapped.parsed) return { code: text, changed: 0, parsed: false };
  return { code: wrapped.code.slice(1, -2), changed: wrapped.changed, parsed: true };
}

function filesUnder(dir, acc = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const p = join(dir, entry.name);
    if (entry.isDirectory()) filesUnder(p, acc);
    else if (SCRIPT.test(entry.name) || TEXT.test(entry.name) || JSON_FILE.test(entry.name)) acc.push(p);
  }
  return acc;
}

function distsUnder(dir, acc = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === "node_modules" || entry.name === ".git") continue;
    const p = join(dir, entry.name);
    if (entry.name === "dist") acc.push(p); else distsUnder(p, acc);
  }
  return acc;
}

export function brandFile(file, acorn) {
  const before = readFileSync(file, "utf8");
  const exact = Object.entries(brand.exactInTextFiles ?? {});
  const isText = TEXT.test(file);
  if (!before.includes(brand.replaces) && !(isText && exact.some(([from]) => before.includes(from)))) {
    return { changed: 0, parsed: true, before, after: before };
  }
  let result = SCRIPT.test(file) ? brandScript(before, brand, acorn)
    : JSON_FILE.test(file) ? brandJson(before, brand, acorn)
    : { code: brandText(before), parsed: true };
  // Phrases written in another case in images and pages, listed one by one in brand.json.
  if (isText) for (const [from, to] of exact) result = { ...result, code: result.code.split(from).join(to) };
  return { changed: result.code === before ? 0 : (result.changed ?? 1), parsed: result.parsed, before, after: result.code };
}

function main(argv) {
  const check = argv.includes("--check");
  const dirs = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--check") continue;
    if (argv[i] === "--dists-under") { const d = resolve(argv[++i]); if (existsSync(d)) dirs.push(...distsUnder(d)); continue; }
    dirs.push(resolve(argv[i]));
  }
  const acorn = loadAcorn();
  let files = 0, edits = 0, unparsed = [];
  for (const dir of dirs) {
    if (!existsSync(dir) || !statSync(dir).isDirectory()) { console.error(`brand: no folder ${dir}`); process.exitCode = 2; continue; }
    for (const file of filesUnder(dir)) {
      const r = brandFile(file, acorn);
      if (!r.parsed) unparsed.push(file);
      if (r.after === r.before) continue;
      files++; edits += r.changed;
      if (!check) writeFileSync(file, r.after);
    }
  }
  console.log(`brand ${brand.name}: ${files} file(s) ${check ? "would change" : "changed"}, ${edits} text(s)`);
  for (const f of unparsed) console.warn(`brand: not parsed, left as is: ${f}`);
  if (check && files > 0) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
