import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  companyUserSidebarPreferences,
  userSidebarPreferences,
} from "@paperclipai/db";
import type {
  SidebarOrderPreference,
  UpsertUserSidebarPreference,
  UserSidebarPreference,
} from "@paperclipai/shared";

function normalizeOrderedIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];

  const orderedIds: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    orderedIds.push(trimmed);
  }
  return orderedIds;
}

function toPreference(orderedIds: unknown, updatedAt: Date | null): SidebarOrderPreference {
  return {
    orderedIds: normalizeOrderedIds(orderedIds),
    updatedAt,
  };
}

/**
 * STUDIO-0120: the person's navigation choices (pinned pages, section rail order) ride in the same
 * jsonb list as the company order, as one object after the company ids, so no schema change is
 * needed. Every reader of this column keeps only its string entries (normalizeOrderedIds), so the
 * object is invisible to the company order, including in a build without this change.
 */
const NAVIGATION_ENTRY = "studioNavigation";

type NavigationLists = { pinnedNavigation: string[] | null; sectionRailOrder: string[] | null };

function normalizeNavigationKeys(value: unknown): string[] | null {
  return Array.isArray(value) ? normalizeOrderedIds(value) : null;
}

function readNavigation(stored: unknown): NavigationLists {
  const lists: NavigationLists = { pinnedNavigation: null, sectionRailOrder: null };
  if (!Array.isArray(stored)) return lists;
  for (const item of stored) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const entry = (item as Record<string, unknown>)[NAVIGATION_ENTRY];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const fields = entry as Record<string, unknown>;
    lists.pinnedNavigation = normalizeNavigationKeys(fields.pinnedNavigation);
    lists.sectionRailOrder = normalizeNavigationKeys(fields.sectionRailOrder);
  }
  return lists;
}

function writeStored(orderedIds: string[], navigation: NavigationLists): unknown[] {
  const fields: Record<string, string[]> = {};
  if (navigation.pinnedNavigation) fields.pinnedNavigation = navigation.pinnedNavigation;
  if (navigation.sectionRailOrder) fields.sectionRailOrder = navigation.sectionRailOrder;
  return Object.keys(fields).length > 0 ? [...orderedIds, { [NAVIGATION_ENTRY]: fields }] : orderedIds;
}

function toUserPreference(stored: unknown, updatedAt: Date | null): UserSidebarPreference {
  return { ...toPreference(stored, updatedAt), ...readNavigation(stored) };
}

export function sidebarPreferenceService(db: Db) {
  /** Replaces the fields given and keeps the others, under a row lock so two devices cannot drop each other's field. */
  async function upsertUserPreferences(userId: string, patch: UpsertUserSidebarPreference): Promise<UserSidebarPreference> {
    return db.transaction(async (tx) => {
      const now = new Date();
      await tx.insert(userSidebarPreferences).values({ userId, companyOrder: [], updatedAt: now }).onConflictDoNothing();
      const [current] = await tx
        .select()
        .from(userSidebarPreferences)
        .where(eq(userSidebarPreferences.userId, userId))
        .for("update");
      const stored: unknown = current?.companyOrder ?? [];
      const navigation = readNavigation(stored);
      const orderedIds = normalizeOrderedIds(patch.orderedIds !== undefined ? patch.orderedIds : stored);
      if (patch.pinnedNavigation !== undefined) navigation.pinnedNavigation = normalizeOrderedIds(patch.pinnedNavigation);
      if (patch.sectionRailOrder !== undefined) navigation.sectionRailOrder = normalizeOrderedIds(patch.sectionRailOrder);
      // The column is typed string[] for the company order; the navigation object is read back by readNavigation.
      const next = writeStored(orderedIds, navigation) as string[];
      const [row] = await tx
        .update(userSidebarPreferences)
        .set({ companyOrder: next, updatedAt: now })
        .where(eq(userSidebarPreferences.userId, userId))
        .returning();
      return toUserPreference(row?.companyOrder ?? next, row?.updatedAt ?? now);
    });
  }

  return {
    async getCompanyOrder(userId: string): Promise<UserSidebarPreference> {
      const row = await db.query.userSidebarPreferences.findFirst({
        where: eq(userSidebarPreferences.userId, userId),
      });
      return toUserPreference(row?.companyOrder ?? [], row?.updatedAt ?? null);
    },

    /** The company order alone; the navigation lists stored beside it are kept. */
    async upsertCompanyOrder(userId: string, orderedIds: string[]): Promise<UserSidebarPreference> {
      return upsertUserPreferences(userId, { orderedIds });
    },

    upsertUserPreferences,

    async getProjectOrder(companyId: string, userId: string): Promise<SidebarOrderPreference> {
      const row = await db.query.companyUserSidebarPreferences.findFirst({
        where: and(
          eq(companyUserSidebarPreferences.companyId, companyId),
          eq(companyUserSidebarPreferences.userId, userId),
        ),
      });
      return toPreference(row?.projectOrder ?? [], row?.updatedAt ?? null);
    },

    async upsertProjectOrder(
      companyId: string,
      userId: string,
      orderedIds: string[],
    ): Promise<SidebarOrderPreference> {
      const now = new Date();
      const normalized = normalizeOrderedIds(orderedIds);
      const [row] = await db
        .insert(companyUserSidebarPreferences)
        .values({
          companyId,
          userId,
          projectOrder: normalized,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [companyUserSidebarPreferences.companyId, companyUserSidebarPreferences.userId],
          set: {
            projectOrder: normalized,
            updatedAt: now,
          },
        })
        .returning();
      return toPreference(row?.projectOrder ?? normalized, row?.updatedAt ?? now);
    },
  };
}
