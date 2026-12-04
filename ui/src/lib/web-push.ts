/**
 * STUDIO-0140: browser side of the decision notifications of the installed app.
 * The owner adds the app to his iPhone home screen; Web Push and the icon badge
 * only exist there (iOS 16.4+), so the controls show only in that app.
 */

type BadgeNavigator = Navigator & {
  standalone?: boolean;
  setAppBadge?: (count?: number) => Promise<void>;
  clearAppBadge?: () => Promise<void>;
};

export type WebPushEnvironment = {
  window?: Window & typeof globalThis;
  navigator?: Navigator;
};

function env(environment: WebPushEnvironment = {}) {
  const win = environment.window ?? (typeof window === "undefined" ? undefined : window);
  const nav = (environment.navigator ?? (typeof navigator === "undefined" ? undefined : navigator)) as BadgeNavigator | undefined;
  return { win, nav };
}

/** Running as the app installed on the home screen (or as an installed desktop app). */
export function isInstalledApp(environment?: WebPushEnvironment): boolean {
  const { win, nav } = env(environment);
  if (nav?.standalone === true) return true;
  try {
    return Boolean(win?.matchMedia?.("(display-mode: standalone)").matches);
  } catch {
    return false;
  }
}

export function isWebPushSupported(environment?: WebPushEnvironment): boolean {
  const { win, nav } = env(environment);
  return Boolean(win && nav && "serviceWorker" in nav && "PushManager" in win && "Notification" in win);
}

/** The installed app can offer decision notifications on this device. */
export function canOfferDecisionNotifications(environment?: WebPushEnvironment): boolean {
  return isInstalledApp(environment) && isWebPushSupported(environment);
}

/** VAPID public key (base64url) to the bytes pushManager.subscribe expects. */
export function applicationServerKeyFromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const padded = `${value}${"=".repeat((4 - (value.length % 4)) % 4)}`.replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let index = 0; index < raw.length; index += 1) bytes[index] = raw.charCodeAt(index);
  return bytes;
}

/**
 * Put the Inbox decision count on the app icon. A push sets it while the app is
 * closed; the page sets it again whenever it reads the count, so opening the app
 * re-syncs the icon with the Inbox. Absent API (most browsers): nothing happens.
 */
export function syncAppBadge(count: number, environment?: WebPushEnvironment): void {
  const { nav } = env(environment);
  if (!nav || typeof nav.setAppBadge !== "function") return;
  const value = Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0;
  const pending = value > 0 ? nav.setAppBadge(value) : typeof nav.clearAppBadge === "function" ? nav.clearAppBadge() : nav.setAppBadge(0);
  void Promise.resolve(pending).catch(() => {});
}
