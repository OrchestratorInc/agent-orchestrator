export type OpenURLPromptProps = {
	/** The prompt is up while this is true; it opens afresh each time this turns true. */
	visible: boolean;
	/** The address entered, trimmed and never empty. Called after `onDismiss`. */
	onSubmit(url: string): void;
	/** The prompt has closed, by either button or by dismissing it. */
	onDismiss(): void;
	/**
	 * The page's own address. The field starts with it selected, as a browser's
	 * address bar does: typing replaces it, and it can be edited instead.
	 */
	defaultValue?: string;
};

export const openURLPromptCopy = {
	title: "Open URL",
	message: "Opens in the page you're viewing.",
	label: "Address",
	placeholder: "example.com",
	open: "Open",
	cancel: "Cancel",
} as const;
