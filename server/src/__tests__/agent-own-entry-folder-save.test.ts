import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { agents, authUsers, companies, companyMemberships, createDb, heartbeatRuns, principalPermissionGrants } from "@paperclipai/db";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { MAX_AGENT_FILE_BYTES, agentFileStore } from "../services/agent-file-store.js";
import { agentInstructionRevisionService } from "../services/agent-instruction-revisions.js";
import { agentInstructionWorkingCopyService } from "../services/agent-instruction-working-copies.js";
import { resolveManagedInstructionsRoot } from "../services/agent-instructions.js";

// STUDIO-0055: the end-of-run save of an agent's own folder keeps its notes and evidence but sets aside the run's
// edit of its own entry file (published by the Board). These cases lived in agent-directory-working-copies.test.ts,
// which upstream removed (#22831); they are carried here on the same harness.
const external = resolveExternalTestDatabaseUrl("PAPERCLIP_AGENT_DIRECTORY_TEST_DATABASE_URL");

describe("an agent's own entry file in the end-of-run folder save", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let copies: ReturnType<typeof agentInstructionWorkingCopyService>;
  let revisions: ReturnType<typeof agentInstructionRevisionService>;
  const previousHome = process.env.PAPERCLIP_HOME;
  let home: string;
  let companyId: string, agentId: string, userId: string, root: string;
  const entryFile = "policy/INSTRUCTIONS.txt";
  const initial = "﻿# Original\r\n☃\n";
  const target = () => ({ companyId, agentId });
  const board = () => ({ type: "board" as const, userId, source: "session" as const });
  async function run(options: { warm?: boolean; reuseRunId?: string } = {}) {
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "on_demand", responsibleUserId: userId });
    return (await copies.prepare({ ...target(), runId, cwd: home, ...options }))!;
  }
  beforeAll(async () => {
    home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "agent-own-entry-")));
    process.env.PAPERCLIP_HOME = home;
    if (!external) database = await startEmbeddedPostgresTestDatabase("agent-own-entry-db-");
    db = createDb(external ?? database.connectionString);
    copies = agentInstructionWorkingCopyService(db);
    revisions = agentInstructionRevisionService(db);
  }, 90_000);
  afterAll(async () => {
    if (previousHome === undefined) delete process.env.PAPERCLIP_HOME; else process.env.PAPERCLIP_HOME = previousHome;
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
    if (home) await fs.rm(home, { recursive: true, force: true });
  });
  beforeEach(async () => {
    companyId = randomUUID(); agentId = randomUUID(); userId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Instruction tests", issuePrefix: randomUUID().slice(0, 8) });
    await db.insert(authUsers).values({ id: userId, name: "Editor", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    root = resolveManagedInstructionsRoot({ ...target(), id: agentId, name: "Target", adapterConfig: {} });
    await db.insert(agents).values({ id: agentId, companyId, name: "Target", adapterConfig: { instructionsBundleMode: "managed", instructionsRootPath: root, instructionsEntryFile: entryFile } });
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: userId, membershipRole: "operator" },
      { companyId, principalType: "agent", principalId: agentId, membershipRole: "member" },
    ]);
    await db.insert(principalPermissionGrants).values({ companyId, principalType: "user", principalId: userId, permissionKey: "agents:configure", scope: { agentIds: [agentId] } });
    await fs.mkdir(path.dirname(path.join(root, entryFile)), { recursive: true });
    await fs.writeFile(path.join(root, entryFile), initial);
  });

  it("sets aside the run's edit of its own entry file and saves the rest of the folder", async () => {
    const copy = await run();
    await fs.writeFile(path.join(copy.localRoot, "evidence.md"), "kept evidence");
    await fs.writeFile(path.join(copy.localRoot, entryFile), "rewritten by the agent");
    expect(await copies.collectStopped({ companyId, runId: copy.runId })).toMatchObject({ state: "saved", receipt: { entryEditDiscarded: true } });
    expect(await fs.readFile(path.join(root, "evidence.md"), "utf8")).toBe("kept evidence");
    expect(await fs.readFile(path.join(root, entryFile), "utf8")).toBe(initial);
  });

  it.each(["directory", "link"] as const)("puts the published entry back when the run replaced it by a %s, and saves the rest", async (kind) => {
    const copy = await run();
    await fs.writeFile(path.join(copy.localRoot, "evidence.md"), "kept evidence");
    const entry = path.join(copy.localRoot, entryFile);
    await fs.rm(entry);
    if (kind === "directory") {
      await fs.mkdir(entry);
      await fs.writeFile(path.join(entry, "inside.md"), "not an entry");
    } else await fs.symlink(path.join(copy.localRoot, "evidence.md"), entry);
    expect(await copies.collectStopped({ companyId, runId: copy.runId })).toMatchObject({ state: "saved", receipt: { entryEditDiscarded: true } });
    expect(await fs.readFile(path.join(root, "evidence.md"), "utf8")).toBe("kept evidence");
    expect((await fs.lstat(path.join(root, entryFile))).isFile()).toBe(true);
    expect(await fs.readFile(path.join(root, entryFile), "utf8")).toBe(initial);
  });

  it("puts the published entry back when the run deleted it, and saves the rest", async () => {
    const copy = await run();
    await fs.writeFile(path.join(copy.localRoot, "evidence.md"), "kept evidence");
    await fs.rm(path.join(copy.localRoot, entryFile));
    expect(await copies.collectStopped({ companyId, runId: copy.runId })).toMatchObject({ state: "saved", receipt: { entryEditDiscarded: true } });
    expect(await fs.readFile(path.join(root, "evidence.md"), "utf8")).toBe("kept evidence");
    expect(await fs.readFile(path.join(root, entryFile), "utf8")).toBe(initial);
  });

  it("treats a file whose name differs from the entry only by case as an ordinary file", async () => {
    const copy = await run();
    const other = entryFile.replace("INSTRUCTIONS", "instructions");
    await fs.writeFile(path.join(copy.localRoot, other), "a note with a similar name");
    const saved = await copies.collectStopped({ companyId, runId: copy.runId });
    expect(saved?.state).toBe("saved");
    expect(saved?.receipt?.entryEditDiscarded).toBeUndefined();
    expect(await fs.readFile(path.join(root, other), "utf8")).toBe("a note with a similar name");
    expect(await fs.readFile(path.join(root, entryFile), "utf8")).toBe(initial);
  });

  it("saves the rest and never lets the run create its entry when none is published", async () => {
    await fs.rm(path.join(root, entryFile));
    const copy = await run();
    await fs.writeFile(path.join(copy.localRoot, "evidence.md"), "kept evidence");
    await fs.mkdir(path.dirname(path.join(copy.localRoot, entryFile)), { recursive: true });
    await fs.writeFile(path.join(copy.localRoot, entryFile), "created by the agent");
    expect(await copies.collectStopped({ companyId, runId: copy.runId })).toMatchObject({ state: "saved", receipt: { entryEditDiscarded: true } });
    expect(await fs.readFile(path.join(root, "evidence.md"), "utf8")).toBe("kept evidence");
    await expect(fs.stat(path.join(root, entryFile))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses the agent's rename of its own entry file, or of another file onto it, and lets it rename its other files", async () => {
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "on_demand", responsibleUserId: userId });
    const self = { type: "agent" as const, companyId, agentId, runId, onBehalfOfUserId: userId };
    const store = agentFileStore(db);
    const hash = (text: string) => createHash("sha256").update(text).digest("hex");
    await fs.writeFile(path.join(root, "notes.md"), "a note");
    await expect(store.rename({ ...target(), path: entryFile, renameTo: "policy/OTHER.txt", bytes: Buffer.from("rewritten"), baseHash: hash(initial) }, self))
      .rejects.toMatchObject({ status: 403, details: { code: "AGENT_ENTRY_SELF_EDIT_REFUSED" } });
    await expect(store.rename({ ...target(), path: "notes.md", renameTo: entryFile, bytes: Buffer.from("a note"), baseHash: hash("a note") }, self))
      .rejects.toMatchObject({ status: 403, details: { code: "AGENT_ENTRY_SELF_EDIT_REFUSED" } });
    expect(await fs.readFile(path.join(root, entryFile), "utf8")).toBe(initial);
    await store.rename({ ...target(), path: "notes.md", renameTo: "notes-2.md", bytes: Buffer.from("a note"), baseHash: hash("a note") }, self);
    expect(await fs.readFile(path.join(root, "notes-2.md"), "utf8")).toBe("a note");
    await expect(fs.stat(path.join(root, "notes.md"))).rejects.toMatchObject({ code: "ENOENT" });
    const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
    expect((agent.adapterConfig as Record<string, unknown>).instructionsEntryFile).toBe(entryFile);
  });

  it("does not mark a Board publication made during the run", async () => {
    const copy = await run();
    const current = (await revisions.readCurrent(target(), board()))!;
    await revisions.commit({ ...target(), entryFile, baseRevisionId: current.revision.id, content: "# Board update\n", source: "api" }, board());
    await fs.writeFile(path.join(copy.localRoot, "evidence.md"), "kept evidence");
    const saved = await copies.collectStopped({ companyId, runId: copy.runId });
    expect(saved?.state).toBe("saved");
    expect(saved?.receipt?.entryEditDiscarded).toBeUndefined();
    expect(await fs.readFile(path.join(root, entryFile), "utf8")).toBe("# Board update\n");
    expect(await fs.readFile(path.join(root, "evidence.md"), "utf8")).toBe("kept evidence");
  });

  // The run started with no entry in its baseline: the copy is compared with the published entry under the lock and
  // that entry is put back into it, so the save keeps the run's notes and evidence instead of failing on a missing
  // entry ("The configured instruction entry cannot be deleted").
  it("saves the run's evidence when the Board publishes the first entry during the run", async () => {
    await fs.rm(path.join(root, entryFile));
    const copy = await run();
    expect(await revisions.readCurrent(target(), board())).toBeNull();
    await revisions.commit({ ...target(), entryFile, baseRevisionId: null, content: "# Published during the run\n", source: "api" }, board());
    await fs.writeFile(path.join(copy.localRoot, "evidence.md"), "kept evidence");
    const saved = await copies.collectStopped({ companyId, runId: copy.runId });
    expect(saved?.state).toBe("saved");
    expect(saved?.errorMessage ?? null).toBeNull();
    expect(await fs.readFile(path.join(root, "evidence.md"), "utf8")).toBe("kept evidence");
    expect(await fs.readFile(path.join(root, entryFile), "utf8")).toBe("# Published during the run\n");
  });

  it("saves the run's note when the Board renames the entry during the run", async () => {
    const copy = await run();
    const renamed = "policy/RENAMED.txt";
    const hash = (text: string) => createHash("sha256").update(text).digest("hex");
    await agentFileStore(db).rename({ ...target(), path: entryFile, renameTo: renamed, bytes: Buffer.from(initial), baseHash: hash(initial) }, board());
    await fs.writeFile(path.join(copy.localRoot, "notes.md"), "kept note");
    const saved = await copies.collectStopped({ companyId, runId: copy.runId });
    expect(saved?.state).toBe("saved");
    expect(saved?.errorMessage ?? null).toBeNull();
    expect(await fs.readFile(path.join(root, "notes.md"), "utf8")).toBe("kept note");
    expect(await fs.readFile(path.join(root, renamed), "utf8")).toBe(initial);
    await expect(fs.stat(path.join(root, entryFile))).rejects.toMatchObject({ code: "ENOENT" });
    const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
    expect((agent.adapterConfig as Record<string, unknown>).instructionsEntryFile).toBe(renamed);
  });

  it("keeps a local warm copy reusable after the run edited its own entry", async () => {
    const copy = await run({ warm: true });
    await fs.writeFile(path.join(copy.localRoot, entryFile), "rewritten by the agent");
    await fs.writeFile(path.join(copy.localRoot, "memory.txt"), "turn 1");
    expect(await copies.checkpointWarm({ companyId, runId: copy.runId })).toMatchObject({ state: "warm_saved", receipt: { entryEditDiscarded: true } });
    expect(await fs.readFile(path.join(copy.localRoot, entryFile), "utf8")).toBe(initial);
    expect(await fs.readFile(path.join(root, "memory.txt"), "utf8")).toBe("turn 1");
    await copies.release(companyId, copy.runId);
    expect(await copies.canReuseWarm(companyId, agentId, copy.runId)).toBe(true);
    const next = await run({ warm: true, reuseRunId: copy.runId });
    expect(next.executionRoot).toBe(copy.executionRoot);
  });

  // Upstream's case "reports an oversized run file without a partial save and removes its temporary copy", with
  // the run's entry edit: the edit was put back before the failure, and the receipt still says so.
  it("keeps the set-aside mark when the save then fails on a storage limit", async () => {
    const copy = await run();
    const handle = await fs.open(path.join(copy.localRoot, "too-large.bin"), "w");
    try { await handle.truncate(MAX_AGENT_FILE_BYTES + 1); } finally { await handle.close(); }
    await fs.writeFile(path.join(copy.localRoot, entryFile), "changed instructions");
    const failed = await copies.collectStopped({ companyId, runId: copy.runId });
    expect(failed).toMatchObject({ state: "unavailable", errorCode: "AGENT_FILES_LIMIT_EXCEEDED", candidateHash: null, nextAttemptAt: null, attempts: 1 });
    expect(failed?.errorMessage).toContain('"too-large.bin" exceeds the 256 MiB');
    expect(failed?.receipt?.entryEditDiscarded).toBe(true);
    expect(await fs.readFile(path.join(root, entryFile), "utf8")).toBe(initial);
    await expect(fs.stat(path.join(root, "too-large.bin"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  // Upstream's case "keeps the entry's 1 MiB limit and cleans up failed synchronization" failed the whole save.
  // Deliberate change: the agent's own edit of its entry file, oversized or not, is set aside before the size
  // check (here: before the scan); nothing else changed, and the published entry stays intact (the 1 MiB limit
  // still applies to the Board's writes).
  it("sets aside an oversized rewrite of its own entry file instead of failing the save", async () => {
    const copy = await run();
    await fs.writeFile(path.join(copy.localRoot, entryFile), "a".repeat(1024 * 1024 + 1));
    const result = await copies.collectStopped({ companyId, runId: copy.runId });
    expect(result).toMatchObject({ state: "unchanged", receipt: { entryEditDiscarded: true } });
    expect(await fs.readFile(path.join(root, entryFile), "utf8")).toBe(initial);
  });

  // Upstream's case "retires loaded instruction edits while allowing ordinary personal-file edits to stay warm"
  // carried a warm run's edit of its loaded entry into the next run. Deliberate change: the edit is set aside and
  // the published entry put back in the live copy, so the loaded instructions did not change, the warm copy stays
  // reusable, and the next run gets the published entry.
  it("gives the next warm run the published entry after a warm run rewrote it", async () => {
    const copy = await run({ warm: true });
    await fs.writeFile(path.join(copy.localRoot, entryFile), "# New loaded policy\n");
    expect((await copies.checkpointWarm({ companyId, runId: copy.runId }))?.state).toBe("warm_saved");
    expect(await copies.canReuseWarm(companyId, agentId, copy.runId)).toBe(true);
    await copies.collectStopped({ companyId, runId: copy.runId });
    const fresh = await run({ warm: true });
    expect(fresh.executionRoot).not.toBe(copy.executionRoot);
    expect(await fs.readFile(path.join(fresh.localRoot, entryFile), "utf8")).toBe(initial);
  });
});
