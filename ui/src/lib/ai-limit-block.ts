import type { AiLimitBlock, IssueRetryNowResponse } from "@paperclipai/shared";
import { formatMonitorAbsolute } from "./issue-monitor";

/** Studio (STUDIO-0204): what a task says while every AI account of its agent's chain is out of allowance. */
export const AI_LIMIT_RESUME_HINT = "Work starts on its own as soon as an account can be used.";

export function describeAiLimitBlock(block: AiLimitBlock, now: Date | string = new Date()): string {
  const account = block.accountName ?? `Step ${block.step} (${block.engine === "codex" ? "Codex" : "Claude"})`;
  const at = formatMonitorAbsolute(block.resetAt, {}, now);
  return block.resetReported ? `${account} is expected back first: ${at}` : `${account} gave no return time; next check: ${at}`;
}

/** The server's answer to Retry now, with its time in the reader's own time zone. */
export function retryNowMessage(response: IssueRetryNowResponse): string {
  const block = response.outcome === "waiting" ? response.scheduledRetry?.aiLimitBlock : null;
  return block ? `Every AI account of this agent's chain is out of allowance. ${describeAiLimitBlock(block)}. ${AI_LIMIT_RESUME_HINT}` : response.message;
}
