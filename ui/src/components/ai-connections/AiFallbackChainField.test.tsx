// @vitest-environment jsdom
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AiManagedConnectionSummary } from "@paperclipai/shared";
import { AiFallbackChainField } from "./AiFallbackChainField";

const mocks = vi.hoisted(() => ({ list: vi.fn(), aiFallbackUsage: vi.fn(), adapterModels: vi.fn(), update: vi.fn() }));
vi.mock("@/api/ai-connections", () => ({ aiConnectionsApi: { list: mocks.list } }));
vi.mock("@/api/agents", () => ({
  agentsApi: { aiFallbackUsage: mocks.aiFallbackUsage, adapterModels: mocks.adapterModels, update: mocks.update },
}));

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;
const account = (id: string, name: string, overrides: Partial<AiManagedConnectionSummary> = {}): AiManagedConnectionSummary => ({
  id, grantId: `${id}-grant`, companyId: "company", provider: "anthropic", method: "subscription", name,
  ownership: "shared", ownerUserId: "owner", isDefault: false, status: "connected", ...overrides,
});
const accounts = [account("ultra-1", "ULTRA 1"), account("ultra-2", "ULTRA 2"),
  account("key", "API key", { method: "api_key" }),
  account("gpt", "OpenAI studio", { provider: "openai" }),
  account("secretary", "OpenAI Secretary (secretary only)", { provider: "openai", agentPermitted: false }),
  account("mine", "My Claude", { ownership: "personal", accountLabel: "me@example.test" }),
  account("my-gpt", "My OpenAI", { ownership: "personal", provider: "openai", isDefault: true, accountLabel: "me@example.test" })];

async function settle() {
  for (let i = 0; i < 6; i++) {
    await new Promise(resolve => setTimeout(resolve, 0));
    flushSync(() => {});
  }
}
let runtimeConfig: Record<string, unknown> = {};
function render() {
  flushSync(() => root.render(<QueryClientProvider client={client}>
    <AiFallbackChainField companyId="company" agentId="agent" runtimeConfig={runtimeConfig} />
  </QueryClientProvider>));
}
function button(label: string) {
  const found = Array.from(container.querySelectorAll("button")).find(item => item.textContent === label || item.getAttribute("aria-label") === label);
  expect(found, `Missing button: ${label}`).toBeDefined();
  return found!;
}
function select(label: string) {
  const found = container.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`);
  expect(found, `Missing select: ${label}`).not.toBeNull();
  return found!;
}
function choose(label: string, value: string) {
  const element = select(label);
  flushSync(() => { element.value = value; element.dispatchEvent(new Event("change", { bubbles: true })); });
}
const optionsOf = (label: string) => Array.from(select(label).options).map(option => option.textContent);

beforeEach(() => {
  vi.clearAllMocks();
  runtimeConfig = { heartbeat: { enabled: true } };
  mocks.list.mockResolvedValue({ currentUserId: "owner", connections: accounts, canManageConnections: true });
  mocks.aiFallbackUsage.mockResolvedValue({ steps: [], current: -1, pending: false });
  mocks.adapterModels.mockImplementation(async (_company: string, type: string) => type === "claude_local"
    ? [{ id: "claude-opus-5-5", label: "Opus 5.5" }, { id: "claude-sonnet-5-5", label: "Sonnet 5.5" }]
    : [{ id: "gpt-5.5", label: "GPT-5.5" }]);
  mocks.update.mockResolvedValue({});
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
});

it("builds steps with four selects each and saves the chain on its own", async () => {
  render();
  await settle();
  expect(container.textContent).toContain("AI chain");
  expect(container.querySelector("#ai-chain")).not.toBeNull();
  flushSync(() => button("+ Add a step").click());
  flushSync(() => button("+ Add a step").click());
  flushSync(() => button("+ Add a step").click());
  await settle();
  // Four selects per step: engine, account, model, effort.
  expect(container.querySelectorAll('[data-testid="ai-chain-step-1"] select')).toHaveLength(4);
  expect(container.querySelectorAll("select")).toHaveLength(12);
  // STUDIO-0203: every subscription the person may use that is open to the role, shared ones first; Codex starts with its own sign-in.
  expect(optionsOf("Account of step 1")).toEqual(["ULTRA 1 · Shared", "ULTRA 2 · Shared", "My Claude · Personal"]);
  choose("Engine of step 3", "codex");
  expect(optionsOf("Account of step 3")).toEqual(["Own sign-in (responsible user) · yours: My OpenAI", "OpenAI studio · Shared", "My OpenAI · Personal"]);
  expect(optionsOf("Model of step 1")).toEqual(["Agent's own", "Opus 5.5", "Sonnet 5.5"]);
  expect(optionsOf("Effort of step 1")[0]).toBe("Agent's own");
  expect(container.textContent).toContain("Each run uses the default account of the person it is for. Usage of yours not read yet.");

  // A second Codex step on a shared OpenAI subscription is allowed.
  flushSync(() => button("+ Add a step").click());
  choose("Engine of step 4", "codex");
  choose("Account of step 4", "gpt:gpt-grant");
  choose("Model of step 1", "claude-sonnet-5-5");
  choose("Effort of step 1", "high");

  flushSync(() => button("Use the AI chain").click());
  expect(container.textContent).toContain("The role runs on the highest step whose subscription still has included usage. It moves down when a step is full and comes back up by itself, always between two runs.");
  flushSync(() => button("Save").click());
  await settle();
  expect(mocks.update).toHaveBeenCalledWith("agent", { runtimeConfig: { heartbeat: { enabled: true }, aiFallback: { enabled: true, steps: [
    { engine: "claude", connectionId: "ultra-1", grantId: "ultra-1-grant", label: "ULTRA 1", model: "claude-sonnet-5-5", effort: "high" },
    { engine: "claude", connectionId: "ultra-2", grantId: "ultra-2-grant", label: "ULTRA 2" },
    { engine: "codex" },
    { engine: "codex", connectionId: "gpt", grantId: "gpt-grant", label: "OpenAI studio" },
  ] } } }, "company");
});

it("STUDIO-0203: does not name the viewer's account when the role is set on one account", async () => {
  runtimeConfig = { aiConnection: { provider: "openai", method: "subscription", mode: "shared", connectionId: "elsewhere", grantId: "elsewhere-grant" },
    aiFallback: { enabled: false, steps: [{ engine: "codex" }] } };
  render();
  await settle();
  expect(optionsOf("Account of step 1")[0]).toBe("Account set on the role");
  expect(container.textContent).toContain("Uses the account set on the role itself.");
  expect(container.textContent).not.toContain("yours: My OpenAI");
});

it("STUDIO-0203: tells the role's own sign-in from the step the role is on, and trusts the server for an older one", async () => {
  // On step 1's account, its own sign-in kept aside: removing step 1 does not make that account the role's own.
  const step = { engine: "codex", connectionId: "gpt", grantId: "gpt-grant" };
  runtimeConfig = { aiConnection: { provider: "openai", method: "subscription", mode: "shared", connectionId: "gpt", grantId: "gpt-grant" },
    aiFallback: { enabled: true, steps: [step, { engine: "codex" }], saved: { codex: { aiConnection: { provider: "openai", method: "subscription", mode: "responsible_user" } } } } };
  render();
  await settle();
  flushSync(() => button("Remove step 1").click());
  expect(optionsOf("Account of step 1")[0]).toBe("Own sign-in (responsible user) · yours: My OpenAI");

  mocks.aiFallbackUsage.mockResolvedValue({ steps: [{ index: 1, engine: "codex", connectionId: null, grantId: null, last: true, readable: false, ownNamed: true, read: null }], current: 0, pending: false });
  await client.invalidateQueries();
  await settle();
  expect(optionsOf("Account of step 1")[0]).toBe("Account set on the role");
});

it("STUDIO-0203: saves a shared account by its name, cut to what the server keeps, and a personal one without its name", async () => {
  const name = "A shared account with a very long name ".repeat(3).trim();
  mocks.list.mockResolvedValue({ currentUserId: "owner", canManageConnections: true, connections: [account("long", name), account("mine", "My own account", { ownership: "personal", accountLabel: "me@example.test" })] });
  render();
  await settle();
  flushSync(() => button("+ Add a step").click());
  flushSync(() => button("+ Add a step").click());
  flushSync(() => button("Save").click());
  await settle();
  const [step, mine] = mocks.update.mock.calls[0]![1].runtimeConfig.aiFallback.steps;
  expect(step).toMatchObject({ engine: "claude", connectionId: "long" });
  expect(step.label.length).toBeLessThanOrEqual(80);
  expect(name.startsWith(step.label)).toBe(true);
  // Every member reads the role's settings: the account is found again by its id, for the one who may see it.
  expect(mine).toMatchObject({ connectionId: "mine", grantId: "mine-grant" });
  expect(mine.label).toBeUndefined();
  expect(optionsOf("Account of step 2")).toContain("My own account · Personal");
  expect(container.textContent).not.toContain("me@example.test");
});

it("refuses a duplicate step before saving and reorders steps", async () => {
  runtimeConfig = { aiFallback: { enabled: true, steps: [
    { engine: "claude", connectionId: "ultra-1", grantId: "ultra-1-grant" },
    { engine: "codex" },
  ] } };
  render();
  await settle();
  flushSync(() => button("+ Add a step").click());
  choose("Engine of step 3", "codex");
  expect(container.textContent).toContain("Step 3 repeats step 2 (same engine, account, model and effort).");
  expect(button("Save").disabled).toBe(true);
  choose("Model of step 3", "gpt-5.5");
  expect(button("Save").disabled).toBe(false);
  flushSync(() => button("Move step 3 up").click());
  expect(select("Model of step 2").value).toBe("gpt-5.5");
  flushSync(() => button("Remove step 2").click());
  flushSync(() => button("Remove step 2").click());
  expect(container.textContent).toContain("A chain in use needs at least two steps.");
});

it("says when the role runs on hand settings, on none of the steps", async () => {
  const handLine = "The role runs on settings set by hand, on none of these steps: the chain leaves it there until it is saved again.";
  runtimeConfig = { aiFallback: { enabled: true, steps: [
    { engine: "claude", connectionId: "ultra-1", grantId: "ultra-1-grant" },
    { engine: "claude", connectionId: "ultra-2", grantId: "ultra-2-grant" },
  ] } };
  render();
  await settle();
  expect(container.textContent).toContain(handLine);
  expect(container.textContent).not.toContain("runs now");
  // A switch still to come, or a role on a step: no such line.
  flushSync(() => root.unmount());
  mocks.aiFallbackUsage.mockResolvedValue({ steps: [], current: -1, pending: true });
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render();
  await settle();
  expect(container.textContent).toContain("Saved during a run: the role takes its step before its next run.");
  expect(container.textContent).not.toContain(handLine);
});

it("shows the usage line, the runs now badge on the current step and the last resort", async () => {
  const checkedAt = "2026-12-04T09:41:00.000Z";
  const window = (id: string, label: string, usedPercent: number) => ({ id, label, usedPercent, resetsAt: null });
  mocks.aiFallbackUsage.mockResolvedValue({ current: 1, pending: false, steps: [
    { index: 0, engine: "claude", connectionId: "ultra-1", grantId: "ultra-1-grant", last: false, readable: true,
      read: { status: "ok", errorCode: null, checkedAt, state: "full", usageState: "no_credits",
        windows: [window("five_hour", "5 hour limit", 100), window("seven_day", "Weekly limit", 63)] } },
    { index: 1, engine: "claude", connectionId: "ultra-2", grantId: "ultra-2-grant", last: false, readable: true,
      read: { status: "ok", errorCode: null, checkedAt, state: "free", usageState: "included",
        windows: [window("five_hour", "5 hour limit", 41), window("seven_day", "Weekly limit", 63)] } },
    { index: 2, engine: "codex", connectionId: "gpt", grantId: "gpt-grant", last: true, readable: true,
      read: { status: "ok", errorCode: null, checkedAt, state: "full", usageState: "paid_credits",
        windows: [window("codex.primary_window", "5h", 100), window("codex.secondary_window", "Weekly", 20)] } },
  ] });
  runtimeConfig = { aiFallback: { enabled: true, steps: [
    { engine: "claude", connectionId: "ultra-1", grantId: "ultra-1-grant" },
    { engine: "claude", connectionId: "ultra-2", grantId: "ultra-2-grant" },
    { engine: "codex", connectionId: "gpt", grantId: "gpt-grant" },
  ] } };
  render();
  await settle();
  const step = (n: number) => container.querySelector(`[data-testid="ai-chain-step-${n}"]`)?.textContent ?? "";
  expect(step(1)).toMatch(/Usage read .* · 5 h 100 % · week 63 % · full, no paid credits/);
  expect(step(1)).not.toContain("runs now");
  expect(step(2)).toMatch(/Usage read .* · 5 h 41 % · week 63 % · included/);
  expect(step(2)).toContain("runs now");
  expect(step(2)).toContain("Claude");
  expect(step(3)).toContain("last resort");
  expect(step(3)).toContain("Codex");
  expect(step(3)).toContain("paid credits");
  expect(step(3)).toContain("After its included usage: paid credits · urgent Discord alert");
  expect(step(2)).not.toContain("last resort");
});
