// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DecisionNotificationsControl } from "./DecisionNotificationsControl";
import { useCoordinatorAttentionCount } from "@/hooks/useCoordinatorAttentionCount";
import { applicationServerKeyFromBase64Url, canOfferDecisionNotifications, syncAppBadge, type WebPushEnvironment } from "@/lib/web-push";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.hoisted(() => ({
  publicKey: vi.fn(),
  subscribe: vi.fn(async () => ({ subscribed: true })),
  unsubscribe: vi.fn(async () => ({ removed: true })),
  summary: vi.fn(),
}));
vi.mock("@/api/push", () => ({ pushApi: { publicKey: api.publicKey, subscribe: api.subscribe, unsubscribe: api.unsubscribe } }));
vi.mock("@/api/attention", () => ({ attentionApi: { summary: api.summary, list: vi.fn(), taskIndex: vi.fn() } }));
// The official count hook reads only for a signed-in person.
vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({ useCoordinatorWorkspaceEnabled: () => ({ userId: "board-user", loaded: true }) }));

// A fabricated P-256 point, never a real server key.
const PUBLIC_KEY = "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";

function fakeDevice(options: { installed?: boolean; subscribed?: boolean; permission?: NotificationPermission; grant?: NotificationPermission } = {}) {
  const json = { endpoint: "https://web.push.apple.com/device-1", expirationTime: null, keys: { p256dh: "p", auth: "a" } };
  const subscription = { endpoint: json.endpoint, toJSON: () => json, unsubscribe: vi.fn(async () => true) };
  let current: typeof subscription | null = options.subscribed ? subscription : null;
  const pushManager = {
    getSubscription: vi.fn(async () => current),
    subscribe: vi.fn(async (_options: PushSubscriptionOptionsInit) => { current = subscription; return subscription; }),
  };
  const notification = { permission: options.permission ?? "default", requestPermission: vi.fn(async () => options.grant ?? "granted") };
  const navigatorStub = { serviceWorker: { ready: Promise.resolve({ pushManager }) }, standalone: options.installed ?? true,
    setAppBadge: vi.fn(async () => {}), clearAppBadge: vi.fn(async () => {}) };
  const windowStub = { matchMedia: () => ({ matches: false }), PushManager: function PushManager() {}, Notification: notification };
  const environment = { window: windowStub, navigator: navigatorStub } as unknown as WebPushEnvironment;
  return { environment, pushManager, notification, subscription, json, navigatorStub, unsubscribe: () => { current = null; } };
}

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.clearAllMocks();
  api.publicKey.mockResolvedValue({ publicKey: PUBLIC_KEY });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
let badgeApiInstalled = false;
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  if (badgeApiInstalled) {
    delete (navigator as { setAppBadge?: unknown }).setAppBadge;
    delete (navigator as { clearAppBadge?: unknown }).clearAppBadge;
    badgeApiInstalled = false;
  }
});

async function flush() { for (let i = 0; i < 4; i += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); }
async function render(environment: WebPushEnvironment, companyId: string | null = "company-1", badgeCount?: number) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => root.render(<QueryClientProvider client={client}><DecisionNotificationsControl companyId={companyId} badgeCount={badgeCount} environment={environment} /></QueryClientProvider>));
  await flush();
}
const button = (text: string) => [...container.querySelectorAll("button")].find((entry) => entry.textContent?.includes(text));
async function click(text: string) { await act(async () => { button(text)!.click(); }); await flush(); }

describe("Enable notifications (STUDIO-0140)", () => {
  it("is not shown outside the installed app and asks the server nothing", async () => {
    const device = fakeDevice({ installed: false });
    await render(device.environment);
    expect(container.textContent).toBe("");
    expect(api.publicKey).not.toHaveBeenCalled();
    expect(canOfferDecisionNotifications({ window: { matchMedia: () => ({ matches: true }) } as never, navigator: { serviceWorker: {} } as never })).toBe(false);
  });

  it("is not shown when the server has no push keys", async () => {
    api.publicKey.mockRejectedValue(Object.assign(new Error("push not configured"), { status: 503 }));
    const device = fakeDevice();
    await render(device.environment);
    expect(api.publicKey).toHaveBeenCalledTimes(1);
    expect(container.textContent).toBe("");
  });

  it("asks permission on the tap, subscribes with the server key, saves the subscription and then offers to turn off", async () => {
    const device = fakeDevice();
    await render(device.environment);
    expect(button("Enable notifications")).toBeTruthy();
    await click("Enable notifications");
    expect(device.notification.requestPermission).toHaveBeenCalledTimes(1);
    const options = device.pushManager.subscribe.mock.calls[0]![0];
    expect(options.userVisibleOnly).toBe(true);
    expect([...(options.applicationServerKey as Uint8Array)]).toEqual([...applicationServerKeyFromBase64Url(PUBLIC_KEY)]);
    expect((options.applicationServerKey as Uint8Array)).toHaveLength(65);
    expect(api.subscribe).toHaveBeenCalledWith("company-1", device.json);
    expect(button("Enable notifications")).toBeUndefined();
    expect(button("Turn off notifications")).toBeTruthy();
  });

  it("puts the Inbox count on the app icon as soon as notifications are turned on", async () => {
    const device = fakeDevice();
    await render(device.environment, "company-1", 3);
    expect(device.navigatorStub.setAppBadge).not.toHaveBeenCalled();
    await click("Enable notifications");
    expect(api.subscribe).toHaveBeenCalledTimes(1);
    expect(device.navigatorStub.setAppBadge).toHaveBeenCalledWith(3);
  });

  it("stays off when permission is refused and saves nothing", async () => {
    const device = fakeDevice({ grant: "denied" });
    await render(device.environment, "company-1", 3);
    await click("Enable notifications");
    expect(device.navigatorStub.setAppBadge).not.toHaveBeenCalled();
    expect(device.pushManager.subscribe).not.toHaveBeenCalled();
    expect(api.subscribe).not.toHaveBeenCalled();
    expect(container.textContent).toBe("");
  });

  it("when already subscribed, re-saves the subscription and turns off with unsubscribe and DELETE", async () => {
    const device = fakeDevice({ subscribed: true, permission: "granted" });
    await render(device.environment);
    expect(button("Enable notifications")).toBeUndefined();
    expect(api.subscribe).toHaveBeenCalledWith("company-1", device.json);
    await click("Turn off notifications");
    expect(api.unsubscribe).toHaveBeenCalledWith(device.subscription.endpoint);
    expect(device.subscription.unsubscribe).toHaveBeenCalledTimes(1);
    expect(device.navigatorStub.clearAppBadge).toHaveBeenCalled();
    expect(button("Enable notifications")).toBeTruthy();
  });
});

describe("app icon badge (STUDIO-0140)", () => {
  it("sets the count, clears it at zero and does nothing without the Badging API", () => {
    const device = fakeDevice();
    syncAppBadge(4, device.environment);
    expect(device.navigatorStub.setAppBadge).toHaveBeenCalledWith(4);
    syncAppBadge(0, device.environment);
    expect(device.navigatorStub.clearAppBadge).toHaveBeenCalledTimes(1);
    expect(() => syncAppBadge(3, { navigator: {} as Navigator })).not.toThrow();
  });

  it("follows the Inbox decision count each time it is read, not before the first read", async () => {
    const setAppBadge = vi.fn(async () => {});
    const clearAppBadge = vi.fn(async () => {});
    Object.defineProperty(navigator, "setAppBadge", { value: setAppBadge, configurable: true });
    Object.defineProperty(navigator, "clearAppBadge", { value: clearAppBadge, configurable: true });
    badgeApiInstalled = true;
    let resolveSummary!: (value: unknown) => void;
    api.summary.mockReturnValueOnce(new Promise((resolve) => { resolveSummary = resolve; }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    function Badge() { return <output>{useCoordinatorAttentionCount("company-1")}</output>; }
    await act(async () => root.render(<QueryClientProvider client={client}><MemoryRouter initialEntries={["/PAP/dashboard"]}><Badge /></MemoryRouter></QueryClientProvider>));
    await flush();
    expect(setAppBadge).not.toHaveBeenCalled();
    expect(clearAppBadge).not.toHaveBeenCalled();
    await act(async () => resolveSummary({ companyId: "company-1", generatedAt: new Date().toISOString(), totalCount: 6, decisionCount: 2, deskBadgeCount: 0, countsBySourceKind: {} }));
    await flush();
    expect(setAppBadge).toHaveBeenLastCalledWith(2);
    api.summary.mockResolvedValueOnce({ companyId: "company-1", generatedAt: new Date(Date.now() + 1000).toISOString(), totalCount: 1, decisionCount: 0, deskBadgeCount: 0, countsBySourceKind: {} });
    await act(async () => { await client.invalidateQueries(); });
    await flush();
    expect(clearAppBadge).toHaveBeenCalledTimes(1);
  });
});
