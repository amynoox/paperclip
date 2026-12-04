// @vitest-environment node
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";

/** STUDIO-0140: the service worker shows each decision push and keeps the icon badge. */
function worker(options: { badging?: boolean; windows?: Array<{ url: string; navigate?: boolean }> } = {}) {
  const handlers = new Map<string, (event: unknown) => void>();
  const showNotification = vi.fn(async () => {});
  const setAppBadge = vi.fn(async () => {});
  const clearAppBadge = vi.fn(async () => {});
  const clients = (options.windows ?? []).map((entry) => ({
    url: entry.url,
    focus: vi.fn(async () => {}),
    ...(entry.navigate === false ? {} : { navigate: vi.fn(async () => ({})) }),
  }));
  const openWindow = vi.fn(async () => null);
  const source = readFileSync(new URL("../../public/sw.js", import.meta.url), "utf8");
  vm.runInNewContext(source, {
    self: {
      location: { origin: "https://board.example.test" },
      addEventListener: (type: string, fn: (event: unknown) => void) => handlers.set(type, fn),
      registration: { showNotification },
      navigator: options.badging === false ? {} : { setAppBadge, clearAppBadge },
      clients: { matchAll: vi.fn(async () => clients), openWindow, claim: vi.fn() },
      skipWaiting: vi.fn(),
    },
    URL, Response, Promise, caches: { keys: async () => [], open: async () => ({}) },
  });
  async function dispatch(type: string, event: Record<string, unknown>) {
    let pending: Promise<unknown> = Promise.resolve();
    handlers.get(type)!({ ...event, waitUntil: (promise: Promise<unknown>) => { pending = promise; } });
    await pending;
  }
  const push = (data: unknown) => dispatch("push", { data: data === undefined ? null : { json: () => {
    if (typeof data === "string") throw new SyntaxError("not json");
    return data;
  } } });
  return { push, dispatch, showNotification, setAppBadge, clearAppBadge, clients, openWindow };
}

describe("service worker decision push", () => {
  it("shows a BlackBird notification tagged per decision and sets the badge to the count", async () => {
    const w = worker();
    await w.push({ title: "BlackBird", body: "TR-12 · Ship the build?", url: "/TR/issues/TR-12#interaction-1", tag: "decision-1", badgeCount: 3 });
    expect(w.showNotification).toHaveBeenCalledWith("BlackBird", expect.objectContaining({
      body: "TR-12 · Ship the build?", tag: "decision-1", data: { url: "/TR/issues/TR-12#interaction-1" },
    }));
    expect(w.setAppBadge).toHaveBeenCalledWith(3);
    await w.push({ title: "BlackBird", body: "x", url: "/", tag: "decision-2", badgeCount: 0 });
    expect(w.clearAppBadge).toHaveBeenCalledTimes(1);
  });

  it("still shows a notification for an unreadable payload, without the Badging API, and never opens another origin", async () => {
    const w = worker({ badging: false });
    await w.push("garbage");
    expect(w.showNotification).toHaveBeenCalledWith("BlackBird", expect.objectContaining({ body: "", data: { url: "/" } }));
    for (const url of ["https://elsewhere.example.test/phish", "//elsewhere.example.test/phish", "/\\elsewhere.example.test/phish"]) {
      await w.push({ title: "BlackBird", body: "x", url, badgeCount: 1 });
      expect(w.showNotification).toHaveBeenLastCalledWith("BlackBird", expect.objectContaining({ data: { url: "/" } }));
    }
  });

  it("focuses an open window and navigates it to the card, or opens one", async () => {
    const open = worker({ windows: [{ url: "https://board.example.test/TR/dashboard" }] });
    const close = vi.fn();
    await open.dispatch("notificationclick", { notification: { close, data: { url: "/TR/issues/TR-12#interaction-1" } } });
    expect(close).toHaveBeenCalled();
    expect(open.clients[0]!.focus).toHaveBeenCalled();
    expect((open.clients[0] as unknown as { navigate: ReturnType<typeof vi.fn> }).navigate).toHaveBeenCalledWith("https://board.example.test/TR/issues/TR-12#interaction-1");
    expect(open.openWindow).not.toHaveBeenCalled();

    const none = worker();
    await none.dispatch("notificationclick", { notification: { close: vi.fn(), data: { url: "/TR/issues/TR-12" } } });
    expect(none.openWindow).toHaveBeenCalledWith("https://board.example.test/TR/issues/TR-12");
  });
});
