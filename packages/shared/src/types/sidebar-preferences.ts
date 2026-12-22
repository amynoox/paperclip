export interface SidebarOrderPreference {
  orderedIds: string[];
  updatedAt: Date | null;
}

/**
 * The person's own sidebar choices across companies: the company order and, for the navigation,
 * the pinned pages (route keys) and the order of the phone's section rail (section keys).
 * `null` means the account has no value yet (the device keeps its own until it is written once).
 */
export interface UserSidebarPreference extends SidebarOrderPreference {
  pinnedNavigation: string[] | null;
  sectionRailOrder: string[] | null;
}
