// @vitest-environment jsdom
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AiManagedConnectionSummary } from "@paperclipai/shared";
import { AiFallbackChainField, type AiFallbackChainValue } from "./AiFallbackChainField";

const mocks = vi.hoisted(() => ({ list: vi.fn(), aiFallbackUsage: vi.fn() }));
vi.mock("@/api/ai-connections", () => ({ aiConnectionsApi: { list: mocks.list } }));
vi.mock("@/api/agents", () => ({ agentsApi: { aiFallbackUsage: mocks.aiFallbackUsage } }));

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;
const account = (id: string, name: string, overrides: Partial<AiManagedConnectionSummary> = {}): AiManagedConnectionSummary => ({
  id, grantId: `${id}-grant`, companyId: "company", provider: "anthropic", method: "subscription", name,
  ownership: "shared", ownerUserId: "owner", isDefault: false, status: "connected", ...overrides,
});
const accounts = [account("ultra-1", "Ultra rôles 1"), account("ultra-2", "Ultra rôles 2"),
  account("key", "API key", { method: "api_key" }), account("gpt", "ChatGPT", { provider: "openai" })];

async function settle() {
  for (let i = 0; i < 5; i++) {
    await new Promise(resolve => setTimeout(resolve, 0));
    flushSync(() => {});
  }
}
let current: AiFallbackChainValue | undefined;
const onChange = vi.fn((next: AiFallbackChainValue) => { current = next; render(); });
function render() {
  flushSync(() => root.render(<QueryClientProvider client={client}>
    <AiFallbackChainField companyId="company" agentId="agent" value={current} onChange={onChange} />
  </QueryClientProvider>));
}
function button(label: string) {
  const found = Array.from(container.querySelectorAll("button")).find(item => item.textContent === label || item.getAttribute("aria-label") === label);
  expect(found, `Missing button: ${label}`).toBeDefined();
  return found!;
}

beforeEach(() => {
  vi.clearAllMocks();
  current = undefined;
  mocks.list.mockResolvedValue({ currentUserId: "owner", connections: accounts, canManageConnections: true });
  mocks.aiFallbackUsage.mockResolvedValue({ steps: [] });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
});

it("builds an ordered chain of Claude subscription accounts, then Codex, and reorders it", async () => {
  render();
  await settle();
  expect(container.textContent).toContain("AI fallback chain");
  // Only Claude subscription accounts are offered, with Codex.
  const options = Array.from(container.querySelectorAll("option")).map(option => option.textContent);
  expect(options).toEqual([]);
  flushSync(() => button("Add a step").click());
  flushSync(() => button("Add a step").click());
  flushSync(() => button("Add a step").click());
  expect(current?.steps).toEqual([
    { engine: "claude", connectionId: "ultra-1", grantId: "ultra-1-grant", label: "Ultra rôles 1" },
    { engine: "claude", connectionId: "ultra-2", grantId: "ultra-2-grant", label: "Ultra rôles 2" },
    { engine: "codex", label: "Codex" },
  ]);
  const choices = Array.from(container.querySelectorAll("select")[0]!.querySelectorAll("option")).map(option => option.textContent);
  expect(choices).toEqual(["Claude · Ultra rôles 1", "Claude · Ultra rôles 2"]);

  const checkbox = container.querySelector<HTMLElement>('[aria-label="Use the AI fallback chain"]')!;
  flushSync(() => checkbox.click());
  expect(current?.enabled).toBe(true);
  expect(container.textContent).not.toContain("A chain needs at least two steps.");

  flushSync(() => button("Move step 3 up").click());
  expect(current?.steps.map(step => step.engine)).toEqual(["claude", "codex", "claude"]);
  flushSync(() => button("Remove step 3").click());
  flushSync(() => button("Remove step 2").click());
  expect(current?.steps).toHaveLength(1);
  expect(container.textContent).toContain("A chain needs at least two steps.");
});

it("keeps the copies the server saved and sets a lighter model on a step", async () => {
  current = { enabled: true, saved: { claude: { adapterConfig: { model: "claude-fable-5-2" } } }, steps: [
    { engine: "claude", connectionId: "ultra-1", grantId: "ultra-1-grant" },
    { engine: "claude", connectionId: "ultra-1", grantId: "ultra-1-grant", model: "claude-opus-5-5" },
  ] };
  render();
  await settle();
  const model = container.querySelector<HTMLInputElement>('[aria-label="Model of step 1"]')!;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  flushSync(() => { setter.call(model, "claude-sonnet-5-5"); model.dispatchEvent(new Event("input", { bubbles: true })); });
  expect(current?.steps[0]).toMatchObject({ model: "claude-sonnet-5-5" });
  expect(current?.saved).toEqual({ claude: { adapterConfig: { model: "claude-fable-5-2" } } });
});

it("shows under each Claude step the last usage read of its account, from the server's cache", async () => {
  const checkedAt = "2026-12-04T09:41:00.000Z";
  const window = (id: string, label: string, usedPercent: number) => ({ id, label, usedPercent, resetsAt: null });
  mocks.aiFallbackUsage.mockResolvedValue({ steps: [
    { index: 0, connectionId: "ultra-1", grantId: "ultra-1-grant", last: false,
      read: { status: "ok", errorCode: null, checkedAt, state: "full", windows: [window("five_hour", "5 hour limit", 35), window("seven_day", "Weekly limit", 100)] } },
    { index: 1, connectionId: "ultra-2", grantId: "ultra-2-grant", last: false,
      read: { status: "error", errorCode: "rate_limited", checkedAt, state: null, windows: [] } },
    { index: 2, connectionId: "studio", grantId: "studio-grant", last: true,
      read: { status: "ok", errorCode: null, checkedAt, state: "full", windows: [window("five_hour", "5 hour limit", 100)] } },
    // A read for an account no longer on this step is not shown there.
    { index: 3, connectionId: "ultra-1", grantId: "ultra-1-grant", last: false, read: null },
  ] });
  current = { enabled: true, steps: [
    { engine: "claude", connectionId: "ultra-1", grantId: "ultra-1-grant" },
    { engine: "claude", connectionId: "ultra-2", grantId: "ultra-2-grant" },
    { engine: "claude", connectionId: "studio", grantId: "studio-grant" },
    { engine: "claude", connectionId: "ultra-2", grantId: "ultra-2-grant", model: "claude-opus-5-5" },
  ] };
  render();
  await settle();
  expect(mocks.aiFallbackUsage).toHaveBeenCalledWith("agent", "company");
  const steps = Array.from(container.querySelectorAll("li")).map(item => item.textContent ?? "");
  expect(steps[0]).toMatch(/Usage read at .* · 5 hour limit 35 % · Weekly limit 100 % · full, passed over/);
  expect(steps[1]).toMatch(/Usage could not be read at .* \(rate_limited\): this step follows the failed runs\./);
  expect(steps[2]).toContain("full, kept as the last resort");
  expect(steps[3]).not.toContain("Usage");
});
