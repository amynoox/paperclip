import test from "node:test";
import assert from "node:assert/strict";
import { brandText, brandPattern, brandScript, brandJson } from "./apply-brand.mjs";

test("readable words take the new name", () => {
  assert.equal(brandText("Sign in to Paperclip Cloud"), "Sign in to BlackBird Cloud");
  assert.equal(brandText("You are Paperclip's built-in agent."), "You are BlackBird's built-in agent.");
  assert.equal(brandText("Enable Paperclip-managed sign-in"), "Enable BlackBird-managed sign-in");
  assert.equal(brandText("Paperclip"), "BlackBird");
  assert.equal(brandText("[Paperclip request: 12]"), "[BlackBird request: 12]");
  assert.equal(brandText("No host home or Paperclip/provider credentials"), "No host home or BlackBird/provider credentials");
  assert.equal(brandText("line\\nPaperclip is ready"), "line\\nBlackBird is ready");
});

test("identifiers and contracts stay", () => {
  for (const s of [
    "X-Paperclip-Run-Id", "@paperclipai/shared", "PAPERCLIP_API_URL", "paperclip issue list",
    "PaperclipRunner", "Paperclip Review", "check_name=Paperclip%20Review", "Paperclip/1.0", "Paperclip/ChatAttachments/2",
    "user.name=Paperclip", "https://paperclip.dev/schemas/prp/v1/result.schema.json",
    "Paperclip connections", "Paperclip projects",
  ]) assert.equal(brandText(s), s, s);
});

test("help links to the upstream site lose the link, keep the words", () => {
  assert.equal(brandText("Exported from [Paperclip](https://paperclip.ing) on 2026"), "Exported from BlackBird on 2026");
  assert.equal(brandText("See [docs](https://paperclip.ing/docs) now"), "See docs now");
});

test("a regular expression accepts both names", () => {
  assert.equal(brandPattern("^Paperclip exhausted\\b"), "^(?:Paperclip|BlackBird) exhausted\\b");
  assert.equal(brandPattern(brandPattern("^Paperclip x")), "^(?:Paperclip|BlackBird) x");
});

test("scripts: literals, templates and regexes change; keys and imports do not", () => {
  const code = [
    'import a from "./Paperclip thing.js";',
    'const o = { "Paperclip": 1, label: "Connect with Paperclip" };',
    "const t = `Open ${x} in Paperclip: ${y}`;",
    "const r = /^Paperclip exhausted/;",
    'const h = { "X-Paperclip-Run-Id": id };',
    "const Paperclip = 3;",
  ].join("\n");
  const { code: out, parsed } = brandScript(code);
  assert.ok(parsed);
  assert.match(out, /import a from "\.\/Paperclip thing\.js"/);
  assert.match(out, /\{ "Paperclip": 1, label: "Connect with BlackBird" \}/);
  assert.match(out, /`Open \$\{x\} in BlackBird: \$\{y\}`/);
  assert.match(out, /\/\^\(\?:Paperclip\|BlackBird\) exhausted\//);
  assert.match(out, /"X-Paperclip-Run-Id"/);
  assert.match(out, /const Paperclip = 3;/);
  assert.equal(brandScript(out).code, out, "a second pass changes nothing");
});

test("runtime gateway names stay: Codex makes MCP server names of them", () => {
  const code = 'servers.push({ name: "Paperclip connections", url }); servers.unshift({ name: "Paperclip projects", url });';
  const { code: out } = brandScript(code);
  assert.equal(out, code);
  assert.equal(brandText("Removing the key stops new Paperclip connections."), "Removing the key stops new BlackBird connections.");
  assert.equal(brandText("Paperclip projects and tasks"), "BlackBird projects and tasks");
});

test("a file that does not parse is left as is", () => {
  const bad = 'const s = "Paperclip" +;';
  const r = brandScript(bad);
  assert.equal(r.parsed, false);
  assert.equal(r.code, bad);
});

test("JSON: values change, keys and identifiers do not", () => {
  const source = { Paperclip: "Paperclip Notebook", slug: "paperclip-notebook", key: "enablePaperclipNotebook" };
  const json = JSON.stringify(source, null, 2) + "\n";
  const r = brandJson(json);
  assert.ok(r.parsed);
  assert.deepEqual(JSON.parse(r.code), { ...source, Paperclip: "BlackBird Notebook" });
  assert.ok(r.code.endsWith("}\n"));
  assert.equal(brandJson(r.code).code, r.code, "a second pass changes nothing");
});
