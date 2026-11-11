import type { Db } from "@paperclipai/db";
import { reconcileSteeredIdentity, storedSteeringAcknowledgement, type RunIdentityContext } from "./run-identity.js";
import { NativeSessionSteeringError, steerNativeSession } from "./native-runtime/native-session-executor.js";
import { AdapterSteeringError, steerAdapterInteractive } from "./adapter-interactive-control.js";

export function steeringDeliveryIsUncertain(error: unknown, attempted: boolean): boolean {
  return attempted && (error instanceof AdapterSteeringError ? error.deliveryUncertain :
    !(error instanceof NativeSessionSteeringError) || error.code === "steering_timeout");
}

export async function deliverSteeredMessage(db: Db, input: {
  executor?: Pick<Db, "select">;
  companyId: string;
  runId: string;
  messageId: string;
  message: string;
  identity: RunIdentityContext | null;
  onAcknowledged?: () => Promise<void>;
  /** The locked queue's protocol; host-owned adapter control has its own transport. */
  protocol?: "paperclip_runner_v1" | "adapter_interactive_v1" | "legacy";
}) {
  const delivery = {
    runId: input.runId, correlationId: input.messageId, message: input.message,
    onAcknowledged: input.onAcknowledged ?? (input.identity ? () => reconcileSteeredIdentity(db, input.identity!) : undefined),
  };
  return await storedSteeringAcknowledgement(input.executor ?? db, input.identity ?? {
    companyId: input.companyId, runId: input.runId, messageId: input.messageId,
  }) ?? await (input.protocol === "adapter_interactive_v1"
    ? steerAdapterInteractive({ ...delivery, companyId: input.companyId })
    : steerNativeSession(delivery));
}
