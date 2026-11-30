import { useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { QueryClient, QueryClientContext, useQuery } from "@tanstack/react-query";
import type { UserSidebarPreference } from "@paperclipai/shared";
import { sidebarPreferencesApi } from "../api/sidebarPreferences";
import { queryKeys } from "../lib/queryKeys";
import { useAccountBoundMutation } from "./useAccountBoundMutation";

/**
 * STUDIO-0120: a navigation list kept on the person's account (user sidebar preferences, shared by
 * every device), with the browser's localStorage as a fast cache and as the fallback when the
 * account cannot be read (server unreachable, no query client).
 *
 * - The account value wins: once read, it is shown and copied to localStorage.
 * - The account has no value yet and this device has one: the device value is written to the
 *   account once (checked again against a fresh read, so a value another device wrote first wins).
 * - Writes go to localStorage and, when the account value is known, to the account (optimistic,
 *   rolled back with an error message when the server refuses).
 */
export type AccountNavigationField = "pinnedNavigation" | "sectionRailOrder";

type Options = {
  userId: string | null | undefined;
  field: AccountNavigationField;
  /** localStorage key for this person on this device; null when signed out. */
  storageKey: string | null;
  /** Window event that tells every instance of the hook that the stored value changed. */
  eventName: string;
  parse: (value: string | null) => string[];
  /** Shown while neither the account nor this device holds a value (official default pins); never written. */
  fallback?: string[];
  /** Message shown when the browser refuses to store the value. */
  storageErrorMessage: string;
  /** Message shown when the account refuses the value. */
  accountErrorMessage: string;
};

type Write = { next: string[]; migration: boolean };
type WriteContext = { previous: UserSidebarPreference | undefined };

const EMPTY = "[]";
const NO_ENTRIES: string[] = [];
/** Instances share one query client: a field of one person is written from the device at most once per page. */
const migrations = new Set<string>();
/** Used only when no QueryClientProvider is mounted: the hook then works on this device alone. */
let deviceOnlyClient: QueryClient | null = null;

function readRaw(key: string | null): string | null {
  try {
    return key ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

/** This device's stored value; null only when signed in and nothing was ever stored here. */
function readStored(key: string | null): string | null {
  if (!key) return EMPTY;
  try {
    return localStorage.getItem(key);
  } catch {
    return EMPTY;
  }
}

function accountList(preference: UserSidebarPreference | undefined, field: AccountNavigationField): string[] | null {
  const value = preference?.[field];
  return Array.isArray(value) ? value : null;
}

export function useAccountNavigationList({
  userId, field, storageKey, eventName, parse, fallback, storageErrorMessage, accountErrorMessage,
}: Options) {
  const contextClient = useContext(QueryClientContext);
  const client = contextClient ?? (deviceOnlyClient ??= new QueryClient());
  const accountEnabled = Boolean(contextClient && userId);
  const queryKey = useMemo(() => queryKeys.sidebarPreferences.companyOrder(userId ?? "__anon__"), [userId]);
  const { data, isSuccess } = useQuery({
    queryKey,
    queryFn: () => sidebarPreferencesApi.getCompanyOrder(),
    enabled: accountEnabled,
  }, client);
  const account = accountEnabled ? accountList(data, field) : null;

  const [failure, setFailure] = useState<{ key: string; message: string } | null>(null);
  const subscribe = useCallback((notify: () => void) => {
    const storage = (event: StorageEvent) => { if (event.key === storageKey || event.key === null) notify(); };
    const updated = (event: Event) => { if ((event as CustomEvent<string>).detail === storageKey) notify(); };
    window.addEventListener("storage", storage);
    window.addEventListener(eventName, updated);
    return () => { window.removeEventListener("storage", storage); window.removeEventListener(eventName, updated); };
  }, [storageKey, eventName]);
  const snapshot = useSyncExternalStore(subscribe, () => readStored(storageKey), () => EMPTY);
  const local = useMemo(() => (snapshot === null ? fallback ?? NO_ENTRIES : parse(snapshot)), [parse, snapshot, fallback]);
  const value = account ?? local;

  /** Writes the device copy; false when the browser refuses it. */
  const writeLocal = useCallback((next: string[] | null) => {
    if (!storageKey) return true;
    try {
      if (next === null) localStorage.removeItem(storageKey);
      else localStorage.setItem(storageKey, JSON.stringify(next));
      window.dispatchEvent(new CustomEvent(eventName, { detail: storageKey }));
      return true;
    } catch {
      return false;
    }
  }, [storageKey, eventName]);

  const migrationToken = `${field}:${userId ?? ""}`;
  const mutation = useAccountBoundMutation<UserSidebarPreference, Error, Write, WriteContext>({
    mutationFn: async ({ next, migration }) => {
      if (migration) {
        const fresh = await sidebarPreferencesApi.getCompanyOrder();
        if (accountList(fresh, field)) return fresh;
      }
      return sidebarPreferencesApi.updateCompanyOrder(
        field === "pinnedNavigation" ? { pinnedNavigation: next } : { sectionRailOrder: next },
      );
    },
    onMutate: async ({ next }) => {
      await client.cancelQueries({ queryKey });
      const previous = client.getQueryData<UserSidebarPreference>(queryKey);
      if (previous) client.setQueryData<UserSidebarPreference>(queryKey, { ...previous, [field]: next });
      return { previous };
    },
    onError: (_error, { migration }, context) => {
      if (context?.previous) client.setQueryData(queryKey, context.previous);
      if (migration) migrations.delete(migrationToken);
      else if (storageKey) setFailure({ key: storageKey, message: accountErrorMessage });
    },
    onSuccess: (preference) => {
      client.setQueryData<UserSidebarPreference>(queryKey, (current) =>
        current ? { ...current, [field]: preference[field] ?? null } : preference);
    },
  }, client);

  // The account wins: keep the device copy equal to it, so the next load shows it at once.
  useEffect(() => {
    if (!storageKey || !account) return;
    if (readRaw(storageKey) === JSON.stringify(account)) return;
    writeLocal(account);
  }, [storageKey, account, writeLocal]);

  // First load after the update: the account has no value, this device has one; write it once.
  const accountMissing = accountEnabled && isSuccess && data !== undefined && data[field] === null;
  useEffect(() => {
    if (!accountMissing || !storageKey || migrations.has(migrationToken)) return;
    const device = parse(readRaw(storageKey));
    if (device.length === 0) return;
    migrations.add(migrationToken);
    mutation.mutate({ next: device, migration: true });
  }, [accountMissing, storageKey, migrationToken, parse, mutation]);

  /** The value shown now: the account's when known, else this device's. */
  const current = useCallback((): string[] => {
    const known = accountEnabled ? accountList(client.getQueryData<UserSidebarPreference>(queryKey), field) : null;
    if (known) return known;
    const stored = readStored(storageKey);
    return stored === null ? fallback ?? NO_ENTRIES : parse(stored);
  }, [accountEnabled, client, queryKey, field, parse, storageKey, fallback]);

  /** `next` null clears the device copy (default order) and stores an empty list on the account. */
  const commit = useCallback((next: string[] | null) => {
    if (!storageKey) return;
    const stored = writeLocal(next);
    setFailure(stored ? null : { key: storageKey, message: storageErrorMessage });
    if (accountEnabled && client.getQueryData(queryKey) !== undefined) {
      mutation.mutate({ next: next ?? [], migration: false });
    }
  }, [storageKey, writeLocal, storageErrorMessage, accountEnabled, client, queryKey, mutation]);

  return {
    value,
    current,
    commit,
    enabled: Boolean(storageKey),
    error: failure && failure.key === storageKey ? failure.message : null,
  };
}
