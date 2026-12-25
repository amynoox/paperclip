import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { aiConnectionsApi } from "@/api/ai-connections";
import { agentsApi, type AiFallbackUsageView } from "@/api/agents";
import { Button } from "@/components/ui/button";
import { ToggleSwitch } from "@/components/ui/toggle-switch";
import { setupEfforts } from "@/lib/agent-setup-fields";
import { queryKeys } from "@/lib/queryKeys";
import { cn } from "@/lib/utils";
import { personalAiDefault } from "./model";

/**
 * STUDIO-0138, reworked by STUDIO-0145 as the role's "AI chain": an ordered
 * list of steps (engine, account, model, effort). The role runs on the highest
 * step whose subscription still has included usage; the server makes every
 * move between two runs. Step 1 is what the role runs on.
 */
export type AiFallbackStepValue =
  | { engine: "claude"; connectionId: string; grantId: string; model?: string; effort?: string; label?: string }
  | { engine: "codex"; connectionId?: string; grantId?: string; model?: string; effort?: string; label?: string };
export interface AiFallbackChainValue {
  enabled: boolean;
  steps: AiFallbackStepValue[];
}

const MAX_STEPS = 8;
const OWN = "own";
const ENGINES = { claude: { label: "Claude", adapter: "claude_local" }, codex: { label: "Codex", adapter: "codex_local" } } as const;
type Engine = keyof typeof ENGINES;
type UsageStep = AiFallbackUsageView["steps"][number];

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function readChain(value: unknown): AiFallbackChainValue {
  const raw = record(value);
  const steps = Array.isArray(raw.steps) ? raw.steps.filter((step): step is AiFallbackStepValue => {
    const engine = record(step).engine;
    return engine === "claude" || engine === "codex";
  }) : [];
  return { enabled: raw.enabled === true, steps };
}

/** Same rule as the server: engine, account, model and effort; an absent value is the role's own. */
function stepKey(step: AiFallbackStepValue) {
  return `${step.engine}:${step.connectionId ?? OWN}:${step.model ?? ""}:${step.effort ?? ""}`;
}

/** The server keeps a step's label up to 80 characters; a connection's name may be longer. */
function stepLabel({ name, ownership }: { name: string; ownership?: string }) {
  // The role's settings are read by the whole company: a person's own account is not named there.
  if (ownership === "personal") return undefined;
  return name.slice(0, 80).trim();
}

function clock(iso: string) {
  const date = new Date(iso);
  return Number.isFinite(date.getTime()) ? date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : iso;
}

const WINDOW_LABELS: Record<string, string> = {
  five_hour: "5 h", "codex.primary_window": "5 h", seven_day: "week", "codex.secondary_window": "week",
};
const STATE_WORDS: Record<string, string> = {
  included: "included", paid_credits: "paid credits", no_credits: "full, no paid credits", unknown: "full",
};

/** STUDIO-0142/0145: what the last read of the step's account said, from the server's cache. */
function StepUsage({ step, usage, ownIsNamed }: { step: AiFallbackStepValue; usage: UsageStep | undefined; ownIsNamed: boolean }) {
  const read = usage?.read;
  if (!read && step.engine === "codex" && !step.connectionId) {
    if (ownIsNamed) return <p className="text-xs text-muted-foreground">Uses the account set on the role itself. Its usage is not shown here.</p>;
    return <p className="text-xs text-muted-foreground">Each run uses the default account of the person it is for. Usage of yours not read yet.</p>;
  }
  if (!read) return <p className="text-xs text-muted-foreground">Usage not read yet.</p>;
  if (read.status !== "ok" || read.state === null) {
    return <p className="text-xs text-muted-foreground">
      Usage could not be read at {clock(read.checkedAt)}{read.errorCode ? ` (${read.errorCode})` : ""}: this step follows the failed runs.
    </p>;
  }
  const state = read.usageState ?? (read.state === "free" ? "included" : "unknown");
  return (
    <p className={cn("text-xs", state === "paid_credits" ? "text-red-600 dark:text-red-400" : "text-muted-foreground")}>
      Usage read {clock(read.checkedAt)}
      {read.windows.map(window => ` · ${WINDOW_LABELS[window.id] ?? window.label} ${window.usedPercent == null ? "?" : Math.round(window.usedPercent)} %`).join("")}
      {` · ${STATE_WORDS[state] ?? state}`}
    </p>
  );
}

function Chip({ tone, children }: { tone: "claude" | "codex" | "paid"; children: React.ReactNode }) {
  const tones = {
    claude: "bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-200",
    codex: "bg-green-100 text-green-800 dark:bg-green-950 dark:text-green-200",
    paid: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-200",
  };
  return <span className={cn("rounded px-1.5 py-0.5 text-[11px] font-medium", tones[tone])}>{children}</span>;
}

const selectClass = "h-8 w-full min-w-0 rounded-md border border-input bg-background px-2 text-sm";

export function AiFallbackChainField({ companyId, agentId, runtimeConfig, readOnly }: {
  companyId: string;
  agentId: string;
  /** The agent's stored runtime config; the block saves the chain into it on its own. */
  runtimeConfig: Record<string, unknown> | null | undefined;
  readOnly?: boolean;
}) {
  const baseId = useId();
  const queryClient = useQueryClient();
  const stored = useMemo(() => readChain(record(runtimeConfig).aiFallback), [runtimeConfig]);
  const storedHash = JSON.stringify(stored);
  const [draft, setDraft] = useState<AiFallbackChainValue>(stored);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sectionRef = useRef<HTMLElement>(null);

  // A fresh stored chain replaces the draft unless the draft has unsaved edits.
  useEffect(() => {
    if (!dirty) setDraft(stored);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storedHash]);

  // The agents list links to `/agents/<ref>/runtime#ai-chain`.
  useEffect(() => {
    if (typeof window !== "undefined" && window.location.hash === "#ai-chain") sectionRef.current?.scrollIntoView?.({ block: "start" });
  }, []);

  const accounts = useQuery({
    queryKey: ["ai-connections", companyId, agentId],
    queryFn: () => aiConnectionsApi.list(companyId, agentId),
  });
  const usage = useQuery({
    queryKey: ["agents", companyId, agentId, "ai-fallback-usage"],
    queryFn: () => agentsApi.aiFallbackUsage(agentId, companyId),
    enabled: stored.steps.length > 0,
    refetchInterval: 60_000,
  });
  const engines = new Set(draft.steps.map(step => step.engine));
  const claudeModels = useQuery({
    queryKey: ["ai-chain-models", companyId, "claude_local", agentId],
    queryFn: () => agentsApi.adapterModels(companyId, "claude_local", { agentId }),
    enabled: engines.has("claude"),
  });
  const codexModels = useQuery({
    queryKey: ["ai-chain-models", companyId, "codex_local", agentId],
    queryFn: () => agentsApi.adapterModels(companyId, "codex_local", { agentId }),
    enabled: engines.has("codex"),
  });

  // STUDIO-0203: every subscription this person may use and that is open to the role, shared ones first.
  const usable = (provider: "anthropic" | "openai") => (accounts.data?.connections ?? []).filter(account =>
    account.provider === provider && account.method === "subscription" && account.agentPermitted !== false)
    .sort((a, b) => Number(a.ownership === "personal") - Number(b.ownership === "personal"));
  const claudeAccounts = usable("anthropic");
  const openaiAccounts = usable("openai");
  const ownDefault = accounts.data
    ? personalAiDefault(accounts.data.connections, { companyId, provider: "openai" }, accounts.data.currentUserId) : undefined;

  // As on the server: the role's own OpenAI account, unless that is one of the chain's. When set, every run uses it, whoever it is for.
  const codexIds = new Set(draft.steps.flatMap(step => step.engine === "codex" && step.connectionId ? [step.connectionId] : []));
  const fallback = record(record(runtimeConfig).aiFallback);
  const present = record(record(runtimeConfig).aiConnection);
  const kept = record(record(record(fallback.saved).codex).aiConnection);
  // On a step's account the present settings are that step's: the role's own are the ones kept aside.
  const onStep = fallback.pendingApply ? fallback.pendingApply === "saved"
    : stored.steps.some(step => step.engine === "codex" && step.connectionId !== undefined && step.connectionId === present.connectionId);
  const ownBinding = (onStep && Object.keys(kept).length ? [kept] : [present, kept])
    .find(binding => binding.provider === "openai" && !(typeof binding.connectionId === "string" && codexIds.has(binding.connectionId)));
  // The server also knows an account the role had in an older revision. A chain not saved yet has only what is here.
  const ownIsNamed = (usage.data?.steps ?? []).find(step => step.engine === "codex" && !step.connectionId)?.ownNamed
    ?? typeof ownBinding?.connectionId === "string";

  const save = useMutation({
    mutationFn: (chain: AiFallbackChainValue) => agentsApi.update(agentId, {
      runtimeConfig: { ...record(runtimeConfig), aiFallback: { enabled: chain.enabled, steps: chain.steps } },
    }, companyId),
    onSuccess: async () => {
      setDirty(false);
      setError(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(agentId) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.agents.list(companyId) }),
        queryClient.invalidateQueries({ queryKey: ["agents", companyId, agentId, "ai-fallback-usage"] }),
      ]);
    },
    onError: (err: unknown) => setError(err instanceof Error ? err.message : "The AI chain could not be saved."),
  });

  const update = (next: Partial<AiFallbackChainValue>) => {
    setDraft(current => ({ ...current, ...next }));
    setDirty(true);
    setError(null);
  };
  const setStep = (index: number, step: AiFallbackStepValue) => update({ steps: draft.steps.map((current, i) => i === index ? step : current) });
  const move = (index: number, offset: number) => {
    const steps = [...draft.steps];
    const [step] = steps.splice(index, 1);
    steps.splice(index + offset, 0, step!);
    update({ steps });
  };
  const chooseEngine = (index: number, engine: Engine) => {
    if (engine === "codex") return setStep(index, { engine: "codex" });
    const account = claudeAccounts[0];
    if (account) setStep(index, { engine: "claude", connectionId: account.id, grantId: account.grantId, label: stepLabel(account) });
  };
  const chooseAccount = (index: number, step: AiFallbackStepValue, choice: string) => {
    const { connectionId: _c, grantId: _g, label: _l, ...rest } = step;
    if (step.engine === "codex" && choice === OWN) return setStep(index, { ...rest, engine: "codex" });
    const account = (step.engine === "claude" ? claudeAccounts : openaiAccounts).find(item => `${item.id}:${item.grantId}` === choice);
    if (account) setStep(index, { ...rest, engine: step.engine, connectionId: account.id, grantId: account.grantId, label: stepLabel(account) } as AiFallbackStepValue);
  };
  const setField = (index: number, step: AiFallbackStepValue, field: "model" | "effort", value: string) => {
    const next = { ...step } as Record<string, unknown>;
    if (value) next[field] = value; else delete next[field];
    // A model change can leave an effort the new model does not offer: back to the agent's own.
    if (field === "model" && step.effort && !setupEfforts(ENGINES[step.engine].adapter, value).includes(step.effort)) delete next.effort;
    setStep(index, next as AiFallbackStepValue);
  };
  const addStep = () => {
    const used = new Set(draft.steps.map(stepKey));
    const candidates: AiFallbackStepValue[] = [
      ...claudeAccounts.map(account => ({ engine: "claude" as const, connectionId: account.id, grantId: account.grantId, label: stepLabel(account) })),
      { engine: "codex" },
      ...openaiAccounts.map(account => ({ engine: "codex" as const, connectionId: account.id, grantId: account.grantId, label: stepLabel(account) })),
    ];
    const next = candidates.find(step => !used.has(stepKey(step))) ?? candidates[0];
    if (next) update({ steps: [...draft.steps, next] });
  };

  const problem = (() => {
    const seen = new Map<string, number>();
    for (const [index, step] of draft.steps.entries()) {
      const earlier = seen.get(stepKey(step));
      if (earlier !== undefined) return `Step ${index + 1} repeats step ${earlier + 1} (same engine, account, model and effort).`;
      seen.set(stepKey(step), index);
    }
    if (draft.enabled && draft.steps.length < 2) return "A chain in use needs at least two steps.";
    return null;
  })();

  const savedKeys = stored.steps.map(stepKey);
  const runsNow = (index: number, step: AiFallbackStepValue) =>
    stored.enabled && usage.data?.current === index && savedKeys[index] === stepKey(step) && !usage.data?.pending;
  const usageOf = (step: AiFallbackStepValue, index: number) => {
    const steps = usage.data?.steps ?? [];
    const same = (entry: UsageStep) => entry.connectionId === (step.connectionId ?? null) && entry.grantId === (step.grantId ?? null)
      && (entry.engine ?? step.engine) === step.engine;
    return steps.find(entry => entry.index === index && same(entry)) ?? steps.find(same);
  };
  const modelOptions = (engine: Engine) => (engine === "claude" ? claudeModels.data : codexModels.data) ?? [];
  const last = draft.steps.length - 1;

  return (
    <section id="ai-chain" ref={sectionRef} className="scroll-mt-4 space-y-3 rounded-md border border-border p-3" aria-labelledby={`${baseId}-title`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id={`${baseId}-title`} className="text-sm font-medium">AI chain</h3>
        <label className="flex items-center gap-2 text-xs">
          <ToggleSwitch checked={draft.enabled} disabled={readOnly} aria-label="Use the AI chain"
            onCheckedChange={checked => update({ enabled: checked })} />
          {draft.enabled ? "On" : "Off"}
        </label>
      </div>
      {draft.enabled && (
        <p className="text-xs text-muted-foreground">
          The role runs on the highest step whose subscription still has included usage. It moves down when a step is full and comes back up by itself, always between two runs.
        </p>
      )}
      {usage.data?.pending && !dirty && (
        <p className="text-xs text-muted-foreground">Saved during a run: the role takes its step before its next run.</p>
      )}
      {stored.enabled && usage.data?.current === -1 && !usage.data.pending && !dirty && (
        <p className="text-xs text-muted-foreground">The role runs on settings set by hand, on none of these steps: the chain leaves it there until it is saved again.</p>
      )}
      <ol className="space-y-2">
        {draft.steps.map((step, index) => {
          const fieldId = `${baseId}-step-${index}`;
          const accountList = step.engine === "claude" ? claudeAccounts : openaiAccounts;
          const accountChoice = step.connectionId ? `${step.connectionId}:${step.grantId}` : OWN;
          const accountKnown = accountChoice === OWN || accountList.some(item => `${item.id}:${item.grantId}` === accountChoice);
          const models = modelOptions(step.engine);
          const efforts = setupEfforts(ENGINES[step.engine].adapter, step.model ?? "");
          const stepUsage = usageOf(step, index);
          const paid = stepUsage?.read?.usageState === "paid_credits";
          return (
            <li key={index} className="space-y-2 rounded border border-border/60 p-2" data-testid={`ai-chain-step-${index + 1}`}>
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-xs font-medium">Step {index + 1}</span>
                <Chip tone={step.engine}>{ENGINES[step.engine].label}</Chip>
                {paid && <Chip tone="paid">paid credits</Chip>}
                {runsNow(index, step) && <span className="rounded bg-foreground px-1.5 py-0.5 text-[11px] font-medium text-background">runs now</span>}
                {index === last && draft.steps.length > 1 && (
                  <span className="rounded border border-border px-1.5 py-0.5 text-[11px] font-medium">last resort</span>
                )}
              </div>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <label className="min-w-0 space-y-0.5 text-[11px] text-muted-foreground" htmlFor={`${fieldId}-engine`}>
                  <span>Engine</span>
                  <select id={`${fieldId}-engine`} aria-label={`Engine of step ${index + 1}`} className={selectClass} value={step.engine} disabled={readOnly}
                    onChange={event => chooseEngine(index, event.target.value as Engine)}>
                    <option value="claude" disabled={!claudeAccounts.length && step.engine !== "claude"}>Claude</option>
                    <option value="codex">Codex</option>
                  </select>
                </label>
                <label className="min-w-0 space-y-0.5 text-[11px] text-muted-foreground" htmlFor={`${fieldId}-account`}>
                  <span>Account</span>
                  <select id={`${fieldId}-account`} aria-label={`Account of step ${index + 1}`} className={selectClass} value={accountChoice} disabled={readOnly}
                    onChange={event => chooseAccount(index, step, event.target.value)}>
                    {!accountKnown && <option value={accountChoice}>{step.label ?? "An account you cannot see"}</option>}
                    {step.engine === "codex" && <option value={OWN}>{ownIsNamed ? "Account set on the role" : `Own sign-in (responsible user)${ownDefault ? ` · yours: ${ownDefault.name}` : ""}`}</option>}
                    {accountList.map(item => <option key={`${item.id}:${item.grantId}`} value={`${item.id}:${item.grantId}`}>{`${item.name} · ${item.ownership === "personal" ? "Personal" : "Shared"}`}</option>)}
                  </select>
                </label>
                <label className="min-w-0 space-y-0.5 text-[11px] text-muted-foreground" htmlFor={`${fieldId}-model`}>
                  <span>Model</span>
                  <select id={`${fieldId}-model`} aria-label={`Model of step ${index + 1}`} className={selectClass} value={step.model ?? ""} disabled={readOnly}
                    onChange={event => setField(index, step, "model", event.target.value)}>
                    <option value="">Agent's own</option>
                    {step.model && !models.some(model => model.id === step.model) && <option value={step.model}>{step.model}</option>}
                    {models.map(model => <option key={model.id} value={model.id}>{model.label || model.id}</option>)}
                  </select>
                </label>
                <label className="min-w-0 space-y-0.5 text-[11px] text-muted-foreground" htmlFor={`${fieldId}-effort`}>
                  <span>Effort</span>
                  <select id={`${fieldId}-effort`} aria-label={`Effort of step ${index + 1}`} className={selectClass} value={step.effort ?? ""} disabled={readOnly}
                    onChange={event => setField(index, step, "effort", event.target.value)}>
                    <option value="">Agent's own</option>
                    {step.effort && !efforts.includes(step.effort) && <option value={step.effort}>{step.effort}</option>}
                    {efforts.map(effort => <option key={effort} value={effort}>{effort}</option>)}
                  </select>
                </label>
              </div>
              <StepUsage step={step} usage={stepUsage} ownIsNamed={ownIsNamed} />
              {index === last && draft.steps.length > 1 && (
                <p className="text-xs text-muted-foreground">After its included usage: paid credits · urgent Discord alert</p>
              )}
              <div className="flex flex-wrap gap-1">
                <Button type="button" size="sm" variant="outline" disabled={readOnly || index === 0} aria-label={`Move step ${index + 1} up`} onClick={() => move(index, -1)}>↑</Button>
                <Button type="button" size="sm" variant="outline" disabled={readOnly || index === last} aria-label={`Move step ${index + 1} down`} onClick={() => move(index, 1)}>↓</Button>
                <Button type="button" size="sm" variant="outline" disabled={readOnly} aria-label={`Remove step ${index + 1}`}
                  onClick={() => update({ steps: draft.steps.filter((_, i) => i !== index) })}>✕</Button>
              </div>
            </li>
          );
        })}
      </ol>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant="outline" disabled={readOnly || draft.steps.length >= MAX_STEPS} onClick={addStep}>+ Add a step</Button>
        <Button type="button" size="sm" className="bg-black text-white hover:bg-black/85 dark:bg-black dark:text-white"
          disabled={readOnly || !dirty || Boolean(problem) || save.isPending} onClick={() => save.mutate(draft)}>
          {save.isPending ? "Saving…" : "Save"}
        </Button>
        {problem && <span className="text-xs text-destructive">{problem}</span>}
        {error && <span className="text-xs text-destructive">{error}</span>}
        {accounts.isError && <span className="text-xs text-destructive">The accounts could not be loaded.</span>}
      </div>
    </section>
  );
}
