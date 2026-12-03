import type { ReactNode } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * STUDIO-0133: the folded form of a pending decision card. One bar: the title,
 * a "Pending" mark and the word "Reopen", all one button at least 44 px tall so
 * a thumb reaches it on a phone. `trailing` keeps the card's own controls
 * (such as its X) beside the bar.
 */
export function CollapsedDecisionBar({
  title,
  onExpand,
  trailing,
  className,
}: {
  title: string;
  onExpand: () => void;
  trailing?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn("flex min-w-0 items-center gap-1", className)}
      data-testid="collapsed-decision-bar"
    >
      <button
        type="button"
        aria-expanded={false}
        aria-label={`Reopen ${title}`}
        onClick={onExpand}
        className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <ChevronUp aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
          {title}
        </span>
        <span
          className="shrink-0 rounded-sm bg-primary/10 px-1.5 py-0.5 text-xs font-medium text-foreground"
          data-testid="collapsed-decision-pending"
        >
          Pending
        </span>
        <span className="shrink-0 text-xs font-medium text-muted-foreground">Reopen</span>
      </button>
      {trailing}
    </div>
  );
}

/**
 * Folds an open card. Carries a word, and grows to 44 px on a touch screen.
 * `iconOnly` drops the word where the card keeps only a corner for its controls.
 */
export function CollapseDecisionButton({
  title,
  onCollapse,
  iconOnly = false,
  className,
}: {
  title: string;
  onCollapse: () => void;
  iconOnly?: boolean;
  className?: string;
}) {
  return (
    <Button
      type="button"
      size="sm"
      variant="ghost"
      aria-expanded
      aria-label={`Collapse ${title}`}
      onClick={onCollapse}
      data-testid="collapse-decision-button"
      className={cn(
        "h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground pointer-coarse:h-11 pointer-coarse:min-w-11",
        className,
      )}
    >
      <ChevronDown aria-hidden className="h-4 w-4" />
      {iconOnly ? null : "Collapse"}
    </Button>
  );
}
