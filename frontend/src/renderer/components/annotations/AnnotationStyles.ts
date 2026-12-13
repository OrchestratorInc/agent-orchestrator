// Share the visual treatment without changing the host's button, form or focus handling.
export const annotationPin = "annotation-pin inline-flex shrink-0 items-center justify-center rounded-full bg-(--color-annotation-accent) text-caption font-semibold text-(color:--color-annotation-foreground) tabular-nums";
export const annotationAnchor = `${annotationPin} size-5 rounded-bl-none`;
export const annotationNumber = `${annotationPin} mt-0.5 size-5`;
export const annotationComposer = "annotation-enter rounded-(--radius-annotation-composer) border border-border bg-background p-2 focus-within:border-(--color-annotation-accent)";
export const annotationToolbar = "annotation-enter rounded-(--radius-annotation-toolbar) border border-(--color-border-overlay) bg-overlay shadow-(--shadow-popover)";
export const annotationCard = "annotation-enter relative flex h-14 w-50 min-w-0 shrink-0 self-start rounded-lg border border-border bg-interactive-hover transition-colors";
export const annotationQuoteEdge = "min-w-0 border-l-2 border-(--color-annotation-accent) pl-2";
