import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";

/** `connectionId`: that connection was signed in again, turned on or off, so its last usage read no longer describes it. */
export type HeldAccountFact = { companyId: string; connectionId?: string };

/**
 * STUDIO-0204: an AI account, a default, an agent's chain or a usage limit
 * changed; once this transaction commits, held work is judged again. Await it
 * inside the transaction that writes the change.
 */
export async function notifyHeldAccountRecheck(transaction: object, fact: HeldAccountFact) {
  await notifyDeliveryWork(transaction, DELIVERY_QUEUES.heldAccountRecheck, JSON.stringify(fact));
}

/**
 * STUDIO-0205: a run that never started is dropped because its task belongs to
 * another role. When it carried a question for its role, the question waits
 * again, and nothing else would say so. Await it in the transaction that drops the run.
 */
export async function notifyDroppedCardRun(transaction: object, run: { companyId: string; contextSnapshot: Record<string, unknown> | null }) {
  if (typeof run.contextSnapshot?.interactionId === "string") await notifyHeldAccountRecheck(transaction, { companyId: run.companyId });
}

export function readHeldAccountFact(hint: string): HeldAccountFact | null {
  try {
    const value = JSON.parse(hint) as Partial<HeldAccountFact> | null;
    if (!value || typeof value.companyId !== "string") return null;
    return { companyId: value.companyId, ...(typeof value.connectionId === "string" ? { connectionId: value.connectionId } : {}) };
  } catch {
    return null;
  }
}
