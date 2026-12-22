// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { queryKeys } from "@/lib/queryKeys";
import { sectionRailOrderKey } from "@/lib/section-rail";
import { pinnedNavigationKey, usePinnedNavigation } from "./usePinnedNavigation";
import { useSectionRailOrder } from "./useSectionRailOrder";

const sidebarApi = vi.hoisted(() => ({
  getCompanyOrder: vi.fn(),
  updateCompanyOrder: vi.fn(),
  getProjectOrder: vi.fn(),
  updateProjectOrder: vi.fn(),
}));
vi.mock("../api/sidebarPreferences", () => ({ sidebarPreferencesApi: sidebarApi }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Preference = { orderedIds: string[]; updatedAt: null; pinnedNavigation: string[] | null; sectionRailOrder: string[] | null };
const preference = (fields: Partial<Preference> = {}): Preference => ({
  orderedIds: [], updatedAt: null, pinnedNavigation: null, sectionRailOrder: null, ...fields,
});

let host: HTMLDivElement;
let root: Root;
let client: QueryClient;
let pins: ReturnType<typeof usePinnedNavigation>;
let rail: ReturnType<typeof useSectionRailOrder>;
// Each test uses its own person: the device-to-account copy runs once per person and page.
let userId: string;
let counter = 0;

function Harness() {
  pins = usePinnedNavigation(userId);
  rail = useSectionRailOrder(userId);
  return null;
}

/** The desktop menu, the phone rail and an agent page each mount the pinned list. */
function ThreeConsumers() {
  usePinnedNavigation(userId);
  usePinnedNavigation(userId);
  return <Harness />;
}

/** Lets queries, mutations and the query client's batched notifications (timers) settle. */
async function flush(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
}

async function mount(node: React.ReactNode = <Harness />) {
  await act(async () => root.render(<QueryClientProvider client={client}>{node}</QueryClientProvider>));
  await flush();
}

const stored = (key: string | null) => JSON.parse(localStorage.getItem(key!) ?? "null");

beforeEach(() => {
  counter += 1;
  userId = `nav-user-${counter}`;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  for (const fn of Object.values(sidebarApi)) fn.mockReset();
  sidebarApi.updateCompanyOrder.mockImplementation(async (data: Partial<Preference>) => preference(data));
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } } });
  client.setQueryData(queryKeys.auth.session, { user: { id: userId } });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  client.clear();
  localStorage.clear();
});

it("shows the account value over the device value and copies it to the device", async () => {
  localStorage.setItem(pinnedNavigationKey(userId)!, JSON.stringify(["/device"]));
  localStorage.setItem(sectionRailOrderKey(userId)!, JSON.stringify(["agents"]));
  sidebarApi.getCompanyOrder.mockResolvedValue(preference({ pinnedNavigation: ["/account", "/issues"], sectionRailOrder: ["issues", "more"] }));

  await mount();

  expect(pins.pins).toEqual(["/account", "/issues"]);
  expect(rail.order).toEqual(["issues", "more"]);
  expect(stored(pinnedNavigationKey(userId))).toEqual(["/account", "/issues"]);
  expect(stored(sectionRailOrderKey(userId))).toEqual(["issues", "more"]);
  expect(sidebarApi.updateCompanyOrder).not.toHaveBeenCalled();
});

it("writes the device value to an account that has none, once for every mounted list", async () => {
  localStorage.setItem(pinnedNavigationKey(userId)!, JSON.stringify(["/issues", "agent-chat:c:a"]));
  localStorage.setItem(sectionRailOrderKey(userId)!, JSON.stringify(["more", "issues"]));
  sidebarApi.getCompanyOrder.mockResolvedValue(preference({ orderedIds: ["company-1"] }));

  await mount(<ThreeConsumers />);

  const calls = sidebarApi.updateCompanyOrder.mock.calls.map(([data]) => data);
  expect(calls).toHaveLength(2);
  expect(calls).toContainEqual({ pinnedNavigation: ["/issues", "agent-chat:c:a"] });
  expect(calls).toContainEqual({ sectionRailOrder: ["more", "issues"] });
  expect(pins.pins).toEqual(["/issues", "agent-chat:c:a"]);
  expect(rail.order).toEqual(["more", "issues"]);
  const cached = client.getQueryData<Preference>(queryKeys.sidebarPreferences.companyOrder(userId));
  expect(cached).toMatchObject({ orderedIds: ["company-1"], pinnedNavigation: ["/issues", "agent-chat:c:a"], sectionRailOrder: ["more", "issues"] });

  // A later mount on the same page does not write again.
  await act(async () => root.render(<QueryClientProvider client={client}><span /></QueryClientProvider>));
  await mount();
  expect(sidebarApi.updateCompanyOrder).toHaveBeenCalledTimes(2);
});

it("keeps a value another device wrote first instead of copying this device's", async () => {
  localStorage.setItem(pinnedNavigationKey(userId)!, JSON.stringify(["/device"]));
  // A cached read from before the other device wrote says "no value"; the fresh read before the copy finds one.
  client.setQueryData(queryKeys.sidebarPreferences.companyOrder(userId), preference());
  sidebarApi.getCompanyOrder.mockResolvedValue(preference({ pinnedNavigation: ["/other-device"] }));

  await mount();

  expect(sidebarApi.updateCompanyOrder).not.toHaveBeenCalled();
  expect(pins.pins).toEqual(["/other-device"]);
  expect(stored(pinnedNavigationKey(userId))).toEqual(["/other-device"]);
});

it("does not write an empty device to the account", async () => {
  sidebarApi.getCompanyOrder.mockResolvedValue(preference());

  await mount();

  expect(sidebarApi.updateCompanyOrder).not.toHaveBeenCalled();
  // Nothing stored anywhere: the official default pin is shown, and it is not written to the account.
  expect(pins.pins).toEqual(["/apps"]);
  expect(rail.order).toEqual([]);
});

it("writes toggles, reorders, rail saves and resets to the account and the device", async () => {
  sidebarApi.getCompanyOrder.mockResolvedValue(preference({ pinnedNavigation: ["/a"], sectionRailOrder: ["x"] }));
  await mount();

  await act(async () => pins.toggle("/b"));
  await flush();
  expect(pins.pins).toEqual(["/a", "/b"]);
  expect(sidebarApi.updateCompanyOrder).toHaveBeenLastCalledWith({ pinnedNavigation: ["/a", "/b"] });
  expect(stored(pinnedNavigationKey(userId))).toEqual(["/a", "/b"]);

  await act(async () => pins.reorder(["/b", "/a"]));
  await flush();
  expect(sidebarApi.updateCompanyOrder).toHaveBeenLastCalledWith({ pinnedNavigation: ["/b", "/a"] });

  await act(async () => rail.save(["y", "x"]));
  await flush();
  expect(rail.order).toEqual(["y", "x"]);
  expect(sidebarApi.updateCompanyOrder).toHaveBeenLastCalledWith({ sectionRailOrder: ["y", "x"] });

  await act(async () => rail.reset());
  await flush();
  expect(rail.order).toEqual([]);
  expect(sidebarApi.updateCompanyOrder).toHaveBeenLastCalledWith({ sectionRailOrder: [] });
  expect(pins.pins).toEqual(["/b", "/a"]);
  expect(pins.error).toBeNull();
});

it("rolls back an account write the server refuses and says so", async () => {
  sidebarApi.getCompanyOrder.mockResolvedValue(preference({ pinnedNavigation: ["/a"] }));
  await mount();
  let fail!: (error: Error) => void;
  sidebarApi.updateCompanyOrder.mockReturnValue(new Promise((_resolve, reject) => { fail = reject; }));

  await act(async () => pins.toggle("/b"));
  await flush();
  expect(pins.pins).toEqual(["/a", "/b"]);

  await act(async () => fail(new Error("server down")));
  await flush();
  expect(pins.pins).toEqual(["/a"]);
  expect(stored(pinnedNavigationKey(userId))).toEqual(["/a"]);
  expect(pins.error).toBe("Couldn’t save pinned items to your account. Try again.");
});

it("falls back to the device when the account cannot be read", async () => {
  localStorage.setItem(pinnedNavigationKey(userId)!, JSON.stringify(["/device"]));
  localStorage.setItem(sectionRailOrderKey(userId)!, JSON.stringify(["more"]));
  sidebarApi.getCompanyOrder.mockRejectedValue(new Error("offline"));

  await mount();
  expect(pins.pins).toEqual(["/device"]);
  expect(rail.order).toEqual(["more"]);

  await act(async () => pins.toggle("/issues"));
  await act(async () => rail.save(["issues", "more"]));
  expect(pins.pins).toEqual(["/device", "/issues"]);
  expect(rail.order).toEqual(["issues", "more"]);
  expect(stored(pinnedNavigationKey(userId))).toEqual(["/device", "/issues"]);
  expect(sidebarApi.updateCompanyOrder).not.toHaveBeenCalled();
  expect(pins.error).toBeNull();
});

it("works on the device alone without a query client or a signed-in person", async () => {
  localStorage.setItem(pinnedNavigationKey(userId)!, JSON.stringify(["/device"]));
  await act(async () => root.render(<Harness />));
  expect(pins.pins).toEqual(["/device"]);
  await act(async () => pins.toggle("/issues"));
  expect(pins.pins).toEqual(["/device", "/issues"]);
  expect(sidebarApi.getCompanyOrder).not.toHaveBeenCalled();

  userId = "";
  await act(async () => root.render(<Harness />));
  expect(pins.canPin).toBe(false);
  expect(rail.canOrder).toBe(false);
  expect(pins.pins).toEqual([]);
});
