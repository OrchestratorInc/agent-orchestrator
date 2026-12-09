// Shared layout tokens for onboarding-style modals and panels (new task,
// clone repo, add project, cloud credential/sign-in). Keeps shell classes in
// one place so cloud flows don't drift from the local onboarding language.

/** Centered Radix/shadcn dialog shell (CloudLocalSignInDialog). */
export const centeredOnboardingDialogClass =
	"fixed left-1/2 top-1/2 z-overlay flex max-h-[min(640px,calc(100svh-24px))] w-[min(560px,calc(100vw-24px))] max-w-none -translate-x-1/2 -translate-y-1/2 flex-col gap-0 overflow-hidden rounded-lg border border-(--color-border-overlay) bg-popover p-0 text-popover-foreground shadow-(--shadow-popover) data-[state=open]:animate-modal-in data-[state=closed]:animate-modal-out motion-reduce:animate-none";

/** Embedded panel inside the create-project source dialog (ImportSourcePicker, cloud card).
 * Capped to the viewport and laid out as a column so its body
 * (onboardingPanelBodyClass, min-h-0 + overflow-y-auto) scrolls when a long
 * form (e.g. Coder template options) outgrows the window. Inside a dialog
 * marked data-dialog-frame="inner", Interface v2 draws the dialog frame on it. */
export const onboardingPanelClass =
	"onboarding-panel relative flex max-h-[calc(100svh-48px)] w-full max-w-[min(560px,calc(100vw-24px))] flex-col overflow-hidden rounded-lg border border-(--color-border-overlay) bg-popover text-popover-foreground shadow-(--shadow-popover)";

export const onboardingPanelTitleClass = "settings-dialog-title px-4 pt-3";
export const onboardingPanelDescriptionClass =
	"px-4 pb-3 pt-1 text-control leading-5 text-muted-foreground";
export const onboardingPanelBodyClass = "flex min-h-0 flex-col gap-5 overflow-y-auto px-4 pb-4";
export const onboardingFormLabelClass = "text-control font-semibold text-[var(--color-text-import-title)]";
export const onboardingFieldHintClass = "text-pretty text-label leading-5 text-muted-foreground";
export const onboardingFieldErrorClass = "text-pretty text-label leading-5 text-destructive";
export const onboardingAlertErrorClass =
	"rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-pretty text-label leading-5 text-destructive";
export const onboardingFooterActionsClass = "flex shrink-0 items-center justify-between gap-3 pt-3";
export const onboardingFooterActionsEndClass = "flex shrink-0 items-center justify-end gap-3 pt-3";
