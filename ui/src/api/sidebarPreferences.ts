import type {
  SidebarOrderPreference,
  UpsertSidebarOrderPreference,
  UpsertUserSidebarPreference,
  UserSidebarPreference,
} from "@paperclipai/shared";
import { api } from "./client";

export const sidebarPreferencesApi = {
  /** The person's own choices across companies: company order, pinned pages, section rail order. */
  getCompanyOrder: () => api.get<UserSidebarPreference>("/sidebar-preferences/me"),
  /** Each field given is replaced on the account, each field left out is kept. */
  updateCompanyOrder: (data: UpsertUserSidebarPreference) =>
    api.put<UserSidebarPreference>("/sidebar-preferences/me", data),
  getProjectOrder: (companyId: string) =>
    api.get<SidebarOrderPreference>(`/companies/${companyId}/sidebar-preferences/me`),
  updateProjectOrder: (companyId: string, data: UpsertSidebarOrderPreference) =>
    api.put<SidebarOrderPreference>(`/companies/${companyId}/sidebar-preferences/me`, data),
};
