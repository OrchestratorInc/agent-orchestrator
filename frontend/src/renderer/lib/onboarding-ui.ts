// Shared layout tokens for onboarding-style modals and panels (new task,
// clone repo, add project, cloud credential/sign-in). Keeps shell classes in
// one place so cloud flows don't drift from the local onboarding language.

/** Size and layout for a centred onboarding dialog (CloudLocalSignInDialog,
 * the automation editor). The frame is DialogContent's. */
export const centeredOnboardingDialogClass =
	"flex max-h-[min(640px,calc(100svh-24px))] w-[min(560px,calc(100vw-24px))] max-w-none flex-col gap-0 overflow-hidden p-0";

/** The create-project source panels (ImportSourcePicker, the cloud cards).
 * Capped to the viewport and laid out as a column so its body
 * (onboardingPanelBodyClass, min-h-0 + overflow-y-auto) scrolls when a long
 * form (e.g. Coder template options) outgrows the window. */
const onboardingPanelLayoutClass =
	"onboarding-panel relative flex max-h-[calc(100svh-48px)] w-full max-w-[min(560px,calc(100vw-24px))] flex-col overflow-hidden";

/** On a page the panel draws its own card; inside a dialog the dialog's frame is the card. */
export function onboardingPanelClass(inDialog?: boolean): string {
	return inDialog
		? onboardingPanelLayoutClass
		: `${onboardingPanelLayoutClass} rounded-lg border border-(--color-border-overlay) bg-popover text-popover-foreground shadow-(--shadow-popover)`;
}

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
