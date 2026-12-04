import type { KeyboardEvent, MouseEvent } from "react";
import type { Agent } from "@paperclipai/shared";
import { useNavigate } from "@/lib/router";
import { agentDetailHref } from "@/pages/agent-detail-navigation";
import { agentRouteRef, cn } from "@/lib/utils";

const ENGINE_LABELS = { claude: "Claude", codex: "Codex" } as const;

/** "Claude · ULTRA 1 · claude-opus-5-5 · high": what the role runs on, from the server's cache only. */
export function aiChainNowText(now: NonNullable<Agent["aiChainNow"]>) {
  return [ENGINE_LABELS[now.engine], now.accountName, now.model, now.effort].filter(Boolean).join(" · ");
}

/**
 * STUDIO-0145: one line under a role in the agents list. Red when the role
 * runs on paid credits. A tap opens the role's AI chain.
 */
export function AiChainNowLine({ agent }: { agent: Agent }) {
  const navigate = useNavigate();
  const now = agent.aiChainNow;
  if (!now) return null;
  const open = (event: MouseEvent | KeyboardEvent) => {
    event.preventDefault();
    event.stopPropagation();
    navigate(`${agentDetailHref(agentRouteRef(agent), "runtime")}#ai-chain`);
  };
  return (
    <span role="link" tabIndex={0} data-testid="ai-chain-now"
      title={now.paidCredits ? "Runs on paid credits. Open the AI chain" : "Open the AI chain"}
      className={cn("max-w-full truncate text-xs underline-offset-2 hover:underline",
        now.paidCredits ? "font-medium text-red-600 dark:text-red-400" : "text-muted-foreground")}
      onClick={open}
      onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") open(event); }}>
      {aiChainNowText(now)}{now.paidCredits ? " · paid credits" : ""}
    </span>
  );
}
