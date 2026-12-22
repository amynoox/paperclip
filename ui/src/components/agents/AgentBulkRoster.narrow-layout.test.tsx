// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Agent } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "@/lib/queryKeys";
import { AgentBulkRoster } from "./AgentBulkRoster";

vi.mock("@/api/agents", () => ({ agentsApi: { get: vi.fn() } }));
vi.mock("./AgentBulkSettingsSheet", () => ({ AgentBulkSettingsSheet: () => null }));
vi.mock("@/api/ai-connections", () => ({ aiConnectionsApi: {
  list: vi.fn(async () => ({ currentUserId: "board", connections: [] })),
} }));

describe("agent roster on a narrow column", () => {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(queryKeys.auth.session, { user: { id: "alice" } });
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    client.clear();
    container.remove();
  });

  it("marks every roster column so a narrow container can lay each agent out as a card", () => {
    const agent = { id: "draft", name: "Atlas", adapterType: "process", adapterConfig: {}, runtimeConfig: {},
      pauseReason: "setup", status: "paused", metadata: {} } as unknown as Agent;
    flushSync(() => root.render(<QueryClientProvider client={client}>
      <AgentBulkRoster companyId="company" agents={[agent]} visibleAgents={[agent]} renderAgent={item => <span>{item.name}</span>} />
    </QueryClientProvider>));
    const row = container.querySelector<HTMLTableRowElement>("tbody tr")!;
    const frame = container.querySelector(".agent-roster-frame");
    expect(frame?.querySelector("table.agent-roster")).not.toBeNull();
    expect([...row.querySelectorAll("td")].map(cell => cell.dataset.col)).toEqual(["select", "agent", "status", "harness", "model", "connection"]);
    expect([...container.querySelectorAll<HTMLElement>("thead th")].map(cell => cell.dataset.col)).toEqual(["select", "agent", "status", "harness", "model", "connection"]);
    expect(row.querySelector('td[data-col="connection"]')?.className).toContain("whitespace-nowrap");
  });
});
