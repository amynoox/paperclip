import { useCallback, useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Bell, BellOff, Loader2 } from "lucide-react";
import { pushApi } from "@/api/push";
import { Button } from "@/components/ui/button";
import { applicationServerKeyFromBase64Url, canOfferDecisionNotifications, syncAppBadge, type WebPushEnvironment } from "@/lib/web-push";

type State = "checking" | "off" | "on" | "busy" | "unavailable";

/**
 * STUDIO-0140: "Enable notifications" for the installed app. Shown only in the
 * app on the home screen, with Web Push supported and configured on the server,
 * and not yet subscribed; once on, it offers to turn them off. Each new decision
 * waiting for the reader then arrives as a notification, the Inbox count as badge.
 */
export function DecisionNotificationsControl({ companyId, badgeCount, environment }: { companyId: string | null | undefined; badgeCount?: number; environment?: WebPushEnvironment }) {
  const eligible = !!companyId && canOfferDecisionNotifications(environment);
  const publicKey = useQuery({
    queryKey: ["push", "public-key"],
    queryFn: () => pushApi.publicKey(),
    enabled: eligible,
    retry: false,
    staleTime: Infinity,
  });
  const [state, setState] = useState<State>("checking");
  const [error, setError] = useState<string | null>(null);
  const container = (environment?.navigator ?? (typeof navigator === "undefined" ? undefined : navigator))?.serviceWorker;
  const notification = (environment?.window ?? (typeof window === "undefined" ? undefined : window))?.Notification;

  useEffect(() => {
    if (!eligible || !publicKey.data || !container || !companyId) return;
    let cancelled = false;
    void (async () => {
      try {
        const registration = await container.ready;
        const existing = await registration.pushManager.getSubscription();
        if (cancelled) return;
        if (existing) {
          setState("on");
          // Keep the server's copy in step with this device (idempotent).
          void pushApi.subscribe(companyId, existing.toJSON()).catch(() => {});
        } else {
          setState(notification?.permission === "denied" ? "unavailable" : "off");
        }
      } catch {
        if (!cancelled) setState("unavailable");
      }
    })();
    return () => { cancelled = true; };
  }, [eligible, publicKey.data, container, notification, companyId]);

  const enable = useCallback(async () => {
    if (!container || !notification || !publicKey.data || !companyId) return;
    setError(null);
    setState("busy");
    try {
      // Asked first, straight from the tap: iOS only grants it inside a user gesture.
      const permission = await notification.requestPermission();
      if (permission !== "granted") {
        setState(permission === "denied" ? "unavailable" : "off");
        return;
      }
      const registration = await container.ready;
      const subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: applicationServerKeyFromBase64Url(publicKey.data.publicKey),
      });
      await pushApi.subscribe(companyId, subscription.toJSON());
      // iOS refuses the badge before permission and the page re-syncs it only when
      // the count changes: put the Inbox count on the icon as soon as it is granted.
      if (badgeCount !== undefined) syncAppBadge(badgeCount, environment);
      setState("on");
    } catch {
      setError("Notifications could not be turned on.");
      setState("off");
    }
  }, [container, notification, publicKey.data, companyId, badgeCount, environment]);

  const disable = useCallback(async () => {
    if (!container) return;
    setError(null);
    setState("busy");
    try {
      const registration = await container.ready;
      const subscription = await registration.pushManager.getSubscription();
      if (subscription) {
        await pushApi.unsubscribe(subscription.endpoint).catch(() => {});
        await subscription.unsubscribe();
      }
      syncAppBadge(0, environment);
      setState("off");
    } catch {
      setError("Notifications could not be turned off.");
      setState("on");
    }
  }, [container, environment]);

  if (!eligible || !publicKey.data || state === "checking" || state === "unavailable") return null;
  return (
    <span className="inline-flex items-center gap-2">
      {error ? <span className="text-xs text-destructive" role="status">{error}</span> : null}
      {state === "on" ? (
        <Button variant="ghost" size="sm" onClick={() => void disable()}>
          <BellOff className="size-4" />Turn off notifications
        </Button>
      ) : (
        <Button variant="outline" size="sm" disabled={state === "busy"} onClick={() => void enable()}>
          {state === "busy" ? <Loader2 className="size-4 animate-spin" /> : <Bell className="size-4" />}Enable notifications
        </Button>
      )}
    </span>
  );
}
