import { z } from "zod";

const sidebarOrderedIdSchema = z.string().guid();

export const sidebarOrderPreferenceSchema = z.object({
  orderedIds: z.array(sidebarOrderedIdSchema),
  updatedAt: z.coerce.date().nullable(),
});

export const upsertSidebarOrderPreferenceSchema = z.object({
  orderedIds: z.array(sidebarOrderedIdSchema),
});

export type UpsertSidebarOrderPreference = z.infer<typeof upsertSidebarOrderPreferenceSchema>;

/** A route key (pinned page) or a section key (rail order): short names, never work data. */
const sidebarNavigationKeySchema = z.string().trim().min(1).max(512);
export const sidebarNavigationKeysSchema = z.array(sidebarNavigationKeySchema).max(2000);

/** The person's own sidebar choices: each field given is replaced, each field left out is kept. */
export const upsertUserSidebarPreferenceSchema = z.object({
  orderedIds: z.array(sidebarOrderedIdSchema).optional(),
  pinnedNavigation: sidebarNavigationKeysSchema.optional(),
  sectionRailOrder: sidebarNavigationKeysSchema.optional(),
});

export type UpsertUserSidebarPreference = z.infer<typeof upsertUserSidebarPreferenceSchema>;
