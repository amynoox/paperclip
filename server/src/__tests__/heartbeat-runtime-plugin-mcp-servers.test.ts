/**
 * Legacy top-level plugin tools through a run's assigned MCP gateway.
 *
 * Plugins installed before plugin connectors keep their top-level tools
 * through one implicit connection installed for the whole company. A run's
 * gateway profile denies by default and selects tools by connection or
 * catalog entry, which a namespaced top-level tool (`<pluginKey>:<tool>`)
 * never carries. Run preparation therefore names each such tool the agent
 * may use, so an agent without an unscoped tools:use grant keeps calling it
 * through the run's gateway.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents, companies, companyMemberships, createDb, heartbeatRuns, issues, pluginConnectorLegacyAccess, plugins,
  principalPermissionGrants, toolApplications, toolConnectionInstalls, toolConnections, toolMcpGateways, toolProfileBindings,
  toolProfileEntries, toolProfiles,
} from "@paperclipai/db";
import { pluginManifestV1Schema, type PaperclipPluginManifestV1 } from "@paperclipai/shared";
import { mcpGatewayProtocolRoutes } from "../routes/tool-gateway.js";
import { buildPaperclipRuntimeMcpServers } from "../services/heartbeat.js";
import { resolveNativeRuntimeMcpSnapshot } from "../services/native-runtime/runtime-context.js";
import { toolAccessService } from "../services/tool-access.js";
import { createToolGatewayService } from "../services/tool-gateway.js";
import { setPluginConnectorWorkers } from "../services/plugin-connector-runtime.js";
import { completeLegacyPluginToolAccess } from "../services/plugin-connector-legacy-access.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import type { PluginToolDispatcher } from "../services/plugin-tool-dispatcher.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const actor = { actorType: "user" as const, actorId: "runtime-plugin-admin" };
const PLUGIN_KEY = "example.router";
const TOOL = `${PLUGIN_KEY}:route-task`;
const OTHER_TOOL = `${PLUGIN_KEY}:read-status`;

const manifest = pluginManifestV1Schema.parse({
  id: PLUGIN_KEY, apiVersion: 1, version: "1.0.0", displayName: "Router", description: "Legacy tools", author: "Tests",
  categories: ["connector"], capabilities: ["agent.tools.register"], entrypoints: { worker: "worker.js" },
  tools: [
    { name: "route-task", displayName: "Route task", description: "Route a task.", parametersSchema: { type: "object" } },
    { name: "read-status", displayName: "Read status", description: "Read a status.", parametersSchema: { type: "object" } },
  ],
}) as PaperclipPluginManifestV1;

const workers = {
  isRunning: () => true,
  getWorker: () => ({ status: "running" }),
  call: async (_id: string, method: string) => {
    if (method === "listConnectorTools") return { tools: [] };
    throw new Error(`unexpected ${method}`);
  },
} as unknown as PluginWorkerManager;

function dispatcher(onExecute: (toolName: string) => void): PluginToolDispatcher {
  // Like the real dispatcher, `pluginId` is the plugin's database id.
  const pluginId = randomUUID();
  return {
    initialize: async () => {}, teardown: () => {},
    listToolsForAgent: () => [TOOL, OTHER_TOOL].map((name) => ({ name, displayName: name, description: "Legacy tool.",
      parametersSchema: { type: "object" }, pluginId })),
    getTool: () => null,
    executeTool: async (toolName: string) => {
      onExecute(toolName);
      return { pluginId: PLUGIN_KEY, toolName, result: { content: "done" } };
    },
    registerPluginTools: () => {}, unregisterPluginTools: () => {}, toolCount: () => 2,
    getRegistry: () => { throw new Error("unused"); },
  };
}

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("heartbeat runtime plugin MCP servers", () => {
  let db: ReturnType<typeof createDb>;
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let keyDir: string;
  const originalApiUrl = process.env.PAPERCLIP_API_URL;

  beforeAll(async () => {
    keyDir = await mkdtemp(join(tmpdir(), "runtime-plugin-secrets-"));
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY_FILE", join(keyDir, "key"));
    temp = await startEmbeddedPostgresTestDatabase("paperclip-runtime-plugin-mcp-");
    db = createDb(temp.connectionString);
  }, 60_000);
  afterAll(async () => {
    await temp?.cleanup();
    vi.unstubAllEnvs();
    if (keyDir) await rm(keyDir, { recursive: true, force: true });
  });
  afterEach(async () => {
    setPluginConnectorWorkers(null);
    await db.delete(plugins);
    if (originalApiUrl === undefined) delete process.env.PAPERCLIP_API_URL;
    else process.env.PAPERCLIP_API_URL = originalApiUrl;
  });

  async function legacyInstallation() {
    process.env.PAPERCLIP_API_URL = "https://paperclip.example.test";
    const [company] = await db.insert(companies).values({ name: "Runtime plugin", issuePrefix: `RP${randomUUID().slice(0, 6)}` }).returning();
    await db.insert(companyMemberships).values({ companyId: company.id, principalType: "user", principalId: actor.actorId, status: "active", membershipRole: "admin" });
    const [agent] = await db.insert(agents).values({ companyId: company.id, name: "Router user", role: "engineer", adapterType: "process" }).returning();
    await db.insert(plugins).values({ pluginKey: PLUGIN_KEY, packageName: `@test/${PLUGIN_KEY}`, version: "1.0.0", manifestJson: manifest, status: "ready" });
    setPluginConnectorWorkers(workers);
    // The plugin was installed before plugin connectors: the migration
    // recorded it, and the carry-over gives the company one connection.
    await db.insert(pluginConnectorLegacyAccess).values({ companyId: company.id, pluginKey: PLUGIN_KEY });
    expect(await completeLegacyPluginToolAccess(db, PLUGIN_KEY)).toBe(1);
    const calls: string[] = [];
    const gateway = createToolGatewayService(db, { toolActionSigningSecret: "runtime-plugin-signing", pluginToolDispatcher: dispatcher((toolName) => { calls.push(toolName); }) });
    const startRun = async () => {
      const [issue] = await db.insert(issues).values({ companyId: company.id, title: "Route", status: "in_progress", assigneeAgentId: agent.id }).returning();
      const [run] = await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: agent.id, issueId: issue.id, scopeKind: "issue",
        invocationSource: "on_demand", status: "running", responsibleUserId: actor.actorId, contextSnapshot: { issueId: issue.id } }).returning();
      const [server] = await buildPaperclipRuntimeMcpServers({ db, agent, runId: run.id });
      expect(server).toBeDefined();
      return { gatewayPublicId: server!.url.split("/").at(-1)!, token: server!.token, url: server!.url, issueId: issue.id, runId: run.id };
    };
    return { company, agent, gateway, startRun, calls: () => calls.length };
  }

  it("lets an agent without an unscoped tools:use grant call a legacy plugin tool through its run gateway", async () => {
    const f = await legacyInstallation();
    expect(await db.select().from(principalPermissionGrants).where(and(
      eq(principalPermissionGrants.companyId, f.company.id),
      eq(principalPermissionGrants.principalId, f.agent.id),
    ))).toEqual([]);
    const run = await f.startRun();

    const [gateway] = await db.select().from(toolMcpGateways).where(eq(toolMcpGateways.gatewayPublicId, run.gatewayPublicId));
    expect(await db.select().from(toolProfileEntries).where(eq(toolProfileEntries.profileId, gateway!.profileId!)))
      .toEqual(expect.arrayContaining([expect.objectContaining({ selectorType: "tool_name", effect: "include", toolName: TOOL })]));
    expect((await f.gateway.listToolsForNamedGateway({ gatewayPublicId: run.gatewayPublicId, bearerToken: run.token }))
      .map((tool) => tool.name)).toContain(TOOL);
    await expect(f.gateway.executeTool({ gatewayPublicId: run.gatewayPublicId, sessionToken: run.token, tool: TOOL, parameters: {} }))
      .resolves.toMatchObject({ status: "completed" });
    expect(f.calls()).toBe(1);

    // Negative control: the same run profile without the tool-name entries,
    // as built before this change, refuses the call by default.
    await db.delete(toolProfileEntries).where(and(
      eq(toolProfileEntries.profileId, gateway!.profileId!),
      eq(toolProfileEntries.selectorType, "tool_name"),
    ));
    await expect(f.gateway.executeTool({ gatewayPublicId: run.gatewayPublicId, sessionToken: run.token, tool: TOOL, parameters: {} }))
      .rejects.toMatchObject({ reasonCode: "deny_default" });
    expect(f.calls()).toBe(1);
  });

  // STUDIO-0012: plugin tools serve only tasks in standard work mode. A plugin tool's read risk is inferred from its
  // name (read-status reads as a read tool), so the rule withholds every plugin tool, not only the write ones.
  it.each(["planning", "ask", "skill_test"] as const)("withholds plugin tools and rejects HTTP calls when the task changes to %s", async (workMode) => {
    const f = await legacyInstallation();
    const run = await f.startRun();
    const locator = { gatewayPublicId: run.gatewayPublicId, bearerToken: run.token };
    expect((await f.gateway.listToolsForNamedGateway(locator)).map((tool) => tool.name)).toEqual(expect.arrayContaining([TOOL, OTHER_TOOL]));
    await db.update(issues).set({ workMode }).where(eq(issues.id, run.issueId));
    // Its only tools are plugin tools, so the task gets no runtime MCP binding and no server.
    expect((await resolveNativeRuntimeMcpSnapshot({ db, agent: f.agent, runId: run.runId })).bindingId).toBeNull();
    expect(await buildPaperclipRuntimeMcpServers({ db, agent: f.agent, runId: run.runId })).toEqual([]);
    expect(await f.gateway.listToolsForNamedGateway(locator)).toEqual([]);
    await expect(f.gateway.executeTool({ gatewayPublicId: run.gatewayPublicId, sessionToken: run.token, tool: OTHER_TOOL, parameters: {} }))
      .rejects.toMatchObject({ status: 403, reasonCode: "deny_policy_block" });
    const app = express().use(express.json()).use(mcpGatewayProtocolRoutes(f.gateway));
    const invoke = () => request(app).post(new URL(run.url).pathname)
      .set("Authorization", `Bearer ${run.token}`)
      .send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: TOOL, arguments: {} } });
    const denied = await invoke().expect(403);
    expect(denied.body.error.data.reasonCode).toBe("deny_policy_block");
    expect(f.calls()).toBe(0);
    await db.update(issues).set({ workMode: "standard" }).where(eq(issues.id, run.issueId));
    await invoke().expect(200);
    expect(f.calls()).toBe(1);
  });

  // STUDIO-0012: only the legacy plugin connection is left out for a task outside standard work mode. Another
  // assigned connection keeps its server, and both builders pin the same assignment.
  it.each(["planning", "ask", "skill_test"] as const)("keeps the server of another assigned connection for a task in %s", async (workMode) => {
    const f = await legacyInstallation();
    const [legacy] = await db.select().from(pluginConnectorLegacyAccess).where(eq(pluginConnectorLegacyAccess.companyId, f.company.id));
    const [application] = await db.insert(toolApplications).values({
      companyId: f.company.id, applicationKey: `remote-${randomUUID().slice(0, 8)}`, name: "Remote MCP", type: "mcp_http", status: "active",
    }).returning();
    const [remote] = await db.insert(toolConnections).values({
      companyId: f.company.id, applicationId: application!.id, name: "Remote MCP", uid: `test/${randomUUID()}`,
      transport: "mcp_remote", status: "active", enabled: true, config: { url: "https://remote.example.test/mcp" },
    }).returning();
    const [profile] = await db.insert(toolProfiles).values({
      companyId: f.company.id, profileKey: `app:${remote!.id}`, name: "Remote MCP", defaultAction: "deny",
    }).returning();
    await db.insert(toolProfileEntries).values({
      companyId: f.company.id, profileId: profile!.id, selectorType: "connection", effect: "include", applicationId: application!.id, connectionId: remote!.id,
    });
    await db.insert(toolProfileBindings).values({ companyId: f.company.id, profileId: profile!.id, targetType: "agent", targetId: f.agent.id });
    await db.insert(toolConnectionInstalls).values({ companyId: f.company.id, connectionId: remote!.id, targetType: "agent", targetId: f.agent.id });
    const [issue] = await db.insert(issues).values({ companyId: f.company.id, title: "Plan", status: "in_progress", workMode, assigneeAgentId: f.agent.id }).returning();
    const [run] = await db.insert(heartbeatRuns).values({ companyId: f.company.id, agentId: f.agent.id, issueId: issue.id, scopeKind: "issue",
      invocationSource: "on_demand", status: "running", responsibleUserId: actor.actorId, contextSnapshot: { issueId: issue.id } }).returning();
    const digest = (connections: string[], tools: string[]) => createHash("sha256")
      .update(JSON.stringify({ version: 1, agentId: f.agent.id, connections: [...connections].sort(), tools: [...tools].sort() })).digest("hex");

    const restricted = await resolveNativeRuntimeMcpSnapshot({ db, agent: f.agent, runId: run.id });
    expect(restricted).toMatchObject({ bindingId: `native-mcp:${run.id}`, digest: digest([remote!.id], []) });
    const servers = await buildPaperclipRuntimeMcpServers({ db, agent: f.agent, runId: run.id, expectedAssignmentDigest: restricted.digest });
    expect(servers).toHaveLength(1);
    expect(servers[0]).toMatchObject({ name: "paperclip-assigned", connectionId: `assignment:${restricted.digest}` });

    // The same run in standard work mode pins the legacy plugin connection and its tools as well.
    await db.update(issues).set({ workMode: "standard" }).where(eq(issues.id, issue.id));
    const catalog = await toolAccessService(db).listCatalog(legacy!.connectionId!);
    const standard = await resolveNativeRuntimeMcpSnapshot({ db, agent: f.agent, runId: run.id });
    expect(standard.digest).toBe(digest([legacy!.connectionId!, remote!.id], catalog.map((entry) => entry.id)));
    const [server] = await buildPaperclipRuntimeMcpServers({ db, agent: f.agent, runId: run.id, expectedAssignmentDigest: standard.digest });
    expect(server?.connectionId).toBe(`assignment:${standard.digest}`);
  });

  it("keeps a legacy plugin tool turned off on its connector refused through the run gateway", async () => {
    const f = await legacyInstallation();
    const [legacy] = await db.select().from(pluginConnectorLegacyAccess).where(eq(pluginConnectorLegacyAccess.companyId, f.company.id));
    const access = toolAccessService(db);
    const catalog = await access.listCatalog(legacy!.connectionId!);
    expect(catalog.map((entry) => entry.toolName).sort()).toEqual(["read-status", "route-task"]);
    // The operator turns route-task off and keeps read-status on.
    await access.finishGalleryAppConnection(f.company.id, legacy!.connectionId!, {
      enabledCatalogEntryIds: catalog.filter((entry) => entry.toolName === "read-status").map((entry) => entry.id),
      askFirstCatalogEntryIds: [], access: "all_agents" }, actor);
    const run = await f.startRun();

    const [gateway] = await db.select().from(toolMcpGateways).where(eq(toolMcpGateways.gatewayPublicId, run.gatewayPublicId));
    const names = (await db.select().from(toolProfileEntries).where(and(
      eq(toolProfileEntries.profileId, gateway!.profileId!),
      eq(toolProfileEntries.selectorType, "tool_name"),
    ))).map((entry) => entry.toolName);
    expect(names).toEqual([OTHER_TOOL]);
    expect((await f.gateway.listToolsForNamedGateway({ gatewayPublicId: run.gatewayPublicId, bearerToken: run.token }))
      .map((tool) => tool.name)).not.toContain(TOOL);
    await expect(f.gateway.executeTool({ gatewayPublicId: run.gatewayPublicId, sessionToken: run.token, tool: TOOL, parameters: {} }))
      .rejects.toMatchObject({ reasonCode: expect.any(String) });
    expect(f.calls()).toBe(0);
    await expect(f.gateway.executeTool({ gatewayPublicId: run.gatewayPublicId, sessionToken: run.token, tool: OTHER_TOOL, parameters: {} }))
      .resolves.toMatchObject({ status: "completed" });
    expect(f.calls()).toBe(1);
  });
});
