import { api } from "./client";

/** STUDIO-0140: Web Push of the installed app (board user). */
export const pushApi = {
  publicKey: () => api.get<{ publicKey: string }>("/push/public-key"),
  subscribe: (companyId: string, subscription: PushSubscriptionJSON) =>
    api.post<{ subscribed: true }>("/push/subscriptions", { companyId, subscription }),
  unsubscribe: (endpoint: string) => api.deleteWithBody<{ removed: boolean }>("/push/subscriptions", { endpoint }),
};
