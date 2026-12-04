import { useId } from "react";
import { useQuery } from "@tanstack/react-query";
import { aiConnectionsApi } from "@/api/ai-connections";
import { agentsApi, type AiFallbackUsageView } from "@/api/agents";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";

/**
 * STUDIO-0138: the ordered accounts an agent moves along when a run stops on a
 * usage limit. The server makes every move between two runs and comes back up
 * the chain once the provider's reported reset has passed.
 */
export type AiFallbackStepValue =
  | { engine: "claude"; connectionId: string; grantId: string; model?: string; label?: string }
  | { engine: "codex"; model?: string; effort?: string; label?: string };
export interface AiFallbackChainValue {
  enabled: boolean;
  steps: AiFallbackStepValue[];
  saved?: Record<string, unknown>;
}

const CODEX = "codex";

type UsageStep = AiFallbackUsageView["steps"][number];

function clock(iso: string) {
  const date = new Date(iso);
  return Number.isFinite(date.getTime()) ? date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : iso;
}

/** STUDIO-0142: what the last read of the step's account said, from the server's cache. */
function StepUsage({ usage }: { usage: UsageStep | undefined }) {
  if (!usage) return null;
  const read = usage.read;
  if (!read) return <p className="w-full text-xs text-muted-foreground">Usage not read yet.</p>;
  if (read.status !== "ok" || read.state === null) {
    return <p className="w-full text-xs text-muted-foreground">
      Usage could not be read at {clock(read.checkedAt)}{read.errorCode ? ` (${read.errorCode})` : ""}: this step follows the failed runs.
    </p>;
  }
  return (
    <p className="w-full text-xs text-muted-foreground">
      Usage read at {clock(read.checkedAt)}
      {read.windows.map(window => ` · ${window.label} ${window.usedPercent == null ? "?" : Math.round(window.usedPercent)} %`).join("")}
      {read.state === "full" && (usage.last ? " · full, kept as the last resort" : " · full, passed over")}
    </p>
  );
}

function readValue(value: unknown): AiFallbackChainValue {
  const record = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const steps = Array.isArray(record.steps) ? record.steps.filter((step): step is AiFallbackStepValue =>
    Boolean(step) && typeof step === "object" && ((step as { engine?: unknown }).engine === "claude" || (step as { engine?: unknown }).engine === "codex")) : [];
  return { ...(record as Partial<AiFallbackChainValue>), enabled: record.enabled === true, steps };
}

export function AiFallbackChainField({ companyId, agentId, value, readOnly, onChange }: {
  companyId: string;
  agentId: string;
  value: unknown;
  readOnly?: boolean;
  onChange: (next: AiFallbackChainValue) => void;
}) {
  const baseId = useId();
  const chain = readValue(value);
  const accounts = useQuery({
    queryKey: ["ai-connections", companyId, agentId],
    queryFn: () => aiConnectionsApi.list(companyId, agentId),
  });
  const usage = useQuery({
    queryKey: ["agents", companyId, agentId, "ai-fallback-usage"],
    queryFn: () => agentsApi.aiFallbackUsage(agentId, companyId),
    enabled: chain.steps.some(step => step.engine === "claude"),
    refetchInterval: 60_000,
  });
  const usageOf = (step: AiFallbackStepValue, index: number) => step.engine !== "claude" ? undefined
    : usage.data?.steps.find(entry => entry.index === index && entry.connectionId === step.connectionId && entry.grantId === step.grantId);
  const claudeAccounts = (accounts.data?.connections ?? []).filter(account => account.provider === "anthropic" && account.method === "subscription");
  const hasCodex = chain.steps.some(step => step.engine === "codex");
  const update = (steps: AiFallbackStepValue[], enabled = chain.enabled) => onChange({ ...chain, enabled, steps });
  const setStep = (index: number, step: AiFallbackStepValue) => update(chain.steps.map((current, i) => i === index ? step : current));
  const move = (index: number, offset: number) => {
    const steps = [...chain.steps];
    const [step] = steps.splice(index, 1);
    steps.splice(index + offset, 0, step!);
    update(steps);
  };
  const choose = (index: number, choice: string) => {
    const previous = chain.steps[index];
    if (choice === CODEX) return setStep(index, { engine: "codex", ...(previous?.label ? { label: previous.label } : {}) });
    const account = claudeAccounts.find(candidate => `${candidate.id}:${candidate.grantId}` === choice);
    if (!account) return;
    setStep(index, { engine: "claude", connectionId: account.id, grantId: account.grantId, label: account.name,
      ...(previous?.engine === "claude" && previous.model ? { model: previous.model } : {}) });
  };
  const firstAccount = claudeAccounts[0];
  const addStep = () => {
    const used = new Set(chain.steps.map(step => step.engine === "claude" ? `${step.connectionId}:${step.grantId}` : CODEX));
    const free = claudeAccounts.find(account => !used.has(`${account.id}:${account.grantId}`));
    if (free) update([...chain.steps, { engine: "claude", connectionId: free.id, grantId: free.grantId, label: free.name }]);
    else if (!hasCodex) update([...chain.steps, { engine: "codex", label: "Codex" }]);
    else if (firstAccount) update([...chain.steps, { engine: "claude", connectionId: firstAccount.id, grantId: firstAccount.grantId, label: firstAccount.name }]);
  };
  const tooShort = chain.enabled && chain.steps.length < 2;

  return (
    <section className="space-y-2 rounded-md border border-border p-3" aria-labelledby={`${baseId}-title`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id={`${baseId}-title`} className="text-sm font-medium">AI fallback chain</h3>
        <label className="flex items-center gap-2 text-xs">
          <Checkbox checked={chain.enabled} disabled={readOnly} aria-label="Use the AI fallback chain"
            onCheckedChange={checked => update(chain.steps, checked === true)} />
          On
        </label>
      </div>
      <p className="text-xs text-muted-foreground">
        When a run stops on a usage limit, the agent moves to the next step. It comes back up the chain once the provider's reset has passed, always between two runs.
        Before a run, BlackBird also reads each Claude account's usage (one read per account, shared by all agents, kept two minutes): a step under its limits is used again at once, a full step is passed over. The last step is never passed over by this read.
        The first step is the agent's own account. A Codex step uses the model and effort the agent last had on Codex unless you set them here.
      </p>
      <ol className="space-y-2">
        {chain.steps.map((step, index) => {
          const selectId = `${baseId}-step-${index}`;
          const choice = step.engine === "codex" ? CODEX : `${step.connectionId}:${step.grantId}`;
          const known = step.engine === "codex" || claudeAccounts.some(account => `${account.id}:${account.grantId}` === choice);
          return (
            <li key={`${choice}-${index}`} className="flex flex-wrap items-center gap-2 rounded border border-border/60 p-2">
              <span className="w-12 shrink-0 text-xs text-muted-foreground">Step {index + 1}</span>
              <label htmlFor={selectId} className="sr-only">Account of step {index + 1}</label>
              <select id={selectId} value={choice} disabled={readOnly}
                className="h-8 min-w-0 flex-1 basis-48 rounded-md border border-input bg-background px-2 text-sm"
                onChange={event => choose(index, event.target.value)}>
                {!known && <option value={choice}>{step.engine === "claude" ? step.label ?? "Unavailable account" : "Codex"}</option>}
                {claudeAccounts.map(account => (
                  <option key={`${account.id}:${account.grantId}`} value={`${account.id}:${account.grantId}`}>Claude · {account.name}</option>
                ))}
                {(!hasCodex || step.engine === "codex") && <option value={CODEX}>Codex</option>}
              </select>
              <Input aria-label={`Model of step ${index + 1}`} placeholder={step.engine === "codex" ? "Last Codex model" : "Agent's model"}
                className="h-8 min-w-0 flex-1 basis-32" value={step.model ?? ""} disabled={readOnly}
                onChange={event => setStep(index, { ...step, model: event.target.value.trim() ? event.target.value : undefined } as AiFallbackStepValue)} />
              {step.engine === "codex" && (
                <Input aria-label={`Effort of step ${index + 1}`} placeholder="Last Codex effort" className="h-8 w-28"
                  value={step.effort ?? ""} disabled={readOnly}
                  onChange={event => setStep(index, { ...step, effort: event.target.value.trim() ? event.target.value : undefined })} />
              )}
              <div className="flex gap-1">
                <Button type="button" size="sm" variant="ghost" disabled={readOnly || index === 0} aria-label={`Move step ${index + 1} up`} onClick={() => move(index, -1)}>↑</Button>
                <Button type="button" size="sm" variant="ghost" disabled={readOnly || index === chain.steps.length - 1} aria-label={`Move step ${index + 1} down`} onClick={() => move(index, 1)}>↓</Button>
                <Button type="button" size="sm" variant="ghost" disabled={readOnly} aria-label={`Remove step ${index + 1}`} onClick={() => update(chain.steps.filter((_, i) => i !== index))}>✕</Button>
              </div>
              <StepUsage usage={usageOf(step, index)} />
            </li>
          );
        })}
      </ol>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant="outline" disabled={readOnly || chain.steps.length >= 8 || (!firstAccount && hasCodex)} onClick={addStep}>Add a step</Button>
        {tooShort && <span className="text-xs text-destructive">A chain needs at least two steps.</span>}
        {accounts.isError && <span className="text-xs text-destructive">The accounts could not be loaded.</span>}
      </div>
    </section>
  );
}
