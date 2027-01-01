import type { ReviewerPickerProps } from "./reviewer-picker.types";

export type ReviewerChoiceSheetProps = {
	alert?: string;
	/** Undefined while the reviewers are read, and when none can run. */
	reviewer?: ReviewerPickerProps;
	loading: boolean;
	/** Present while something is picked over the project's reviewer, who it names. */
	useDefault?: { label: string; onPress(): void };
};

export const NO_REVIEWERS = "No reviewer agents are available. Install or sign in to an agent on desktop.";
