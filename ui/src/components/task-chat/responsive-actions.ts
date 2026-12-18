/**
 * STUDIO-0113: the answer controls of a card must stay inside a phone screen.
 *
 * Below `sm` the actions stack, one full-width button per line; from `sm` they
 * sit in one wrapping row as before.
 */
export const RESPONSIVE_ACTION_ROW_CLASS =
  "flex flex-col items-stretch gap-2 sm:flex-row sm:flex-wrap sm:items-center";

/**
 * The shared button is one line high and never wraps; a long label written by
 * an agent then pushes the button out of the card. Here it wraps inside the
 * button, which keeps the usual height for a short label.
 */
export const RESPONSIVE_ACTION_BUTTON_CLASS =
  "h-auto min-h-9 max-w-full whitespace-normal py-2 text-center [overflow-wrap:anywhere]";

/**
 * Upstream's decision footer (DecisionCardFooter) puts its actions in a row sized to its content. Given to that
 * footer, below `sm` this lets that row take the card's full width, so a stacked action row inside it can too.
 */
export const FULL_WIDTH_ACTIONS_BELOW_SM_CLASS = "max-sm:[&>[data-decision-actions]]:w-full";
