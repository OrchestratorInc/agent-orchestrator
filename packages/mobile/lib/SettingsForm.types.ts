import type { ReactElement, ReactNode } from "react";
import { symbols, type IOSSymbol } from "./symbols";
import type { Theme } from "./theme";
import type { MaterialDrawableName } from "./toolbarIcon.types";

/**
 * The glyph at the start of each settings row, as SF Symbol and Material
 * Symbol. Android draws each from the shared drawable registry
 * (materialDrawable), so a row can only name a glyph listed here, and typecheck
 * holds every Material name to one the registry bundles.
 */
export const settingsIcons = {
	// A paired machine's row draws the shape chosen for it, by the names in
	// machineSymbolNames.
	server: symbols.server,
	cloud: symbols.cloud,
	terminal: symbols.terminal,
	desktop: symbols.desktop,
	laptop: symbols.laptop,
	miniPc: symbols.miniPc,
	workstation: symbols.workstation,
	scan: symbols.qrScanner,
	addMachine: symbols.add,
	account: symbols.account,
	signOut: symbols.signOut,
	appearance: { ios: "circle.lefthalf.filled", android: "contrast" },
	theme: symbols.palette,
	notifications: symbols.notifications,
	update: symbols.update,
	report: { ios: "ladybug", android: "bug_report" },
	emulateMachines: symbols.devices,
	device: symbols.phone,
	feature: { ios: "lightbulb", android: "lightbulb" },
	experimental: { ios: "testtube.2", android: "science" },
	// Orchestrator Cloud's page and its coding agents' pages.
	organization: { ios: "building.2", android: "group" },
	// Open a shared session, by the mark shared projects carry.
	shared: symbols.shared,
	// The organization's plan and its usage, on Orchestrator Cloud's page.
	plan: { ios: "gauge.medium", android: "speed" },
	usageWindow: { ios: "clock", android: "history" },
	usageWeek: { ios: "calendar", android: "data_usage" },
	runningSessions: { ios: "play.circle", android: "play_arrow" },
	totalSessions: { ios: "square.3.layers.3d", android: "stacks" },
	// The organization's usage credits, and running on them past the plan's limits.
	credits: { ios: "bolt.circle", android: "bolt" },
	creditOverflow: { ios: "arrow.up.forward.circle", android: "arrow_upward" },
	github: { ios: "chevron.left.forwardslash.chevron.right", android: "code" },
	credential: { ios: "key", android: "verified_user" },
	status: symbols.checkCircle,
	waiting: symbols.history,
	enterCode: { ios: "keyboard", android: "edit" },
	copy: symbols.copy,
	openExternal: symbols.openExternal,
	refresh: symbols.refresh,
	add: symbols.add,
	cancel: symbols.close,
	remove: symbols.delete,
	// The kinds of notification, on the Notifications page.
	chat: symbols.chat,
	review: symbols.fileSearch,
	edit: symbols.rename,
	checkmark: symbols.checkmark,
	// An artifact's share link: publishing it, who can open it, and a page's files.
	share: symbols.share,
	notPublished: symbols.globe,
	// The link serves an older version of the file: Republish updates it.
	outdated: { ios: "exclamationmark.circle", android: "difference" },
	publishedVersion: symbols.history,
	currentVersion: symbols.rename,
	fileSize: symbols.file,
	pageFiles: symbols.attach,
} as const satisfies Record<string, { ios: IOSSymbol; android: MaterialDrawableName }>;

export type SettingsIconName = keyof typeof settingsIcons;

/** What a row's value says about its state. The words carry it; the colour backs them up. */
export type SettingsTone = "default" | "good" | "warning" | "bad";

export function settingsToneColor(t: Theme, tone: SettingsTone | undefined): string {
	return tone === "good" ? t.green : tone === "warning" ? t.amber : tone === "bad" ? t.red : t.textSecondary;
}

/** A status row's dot: the tone's colour, or a quiet grey when there is nothing to say. */
export function settingsStatusDotColor(t: Theme, tone: SettingsTone | undefined): string {
	return tone && tone !== "default" ? settingsToneColor(t, tone) : t.textTertiary;
}

export type SettingsFormProps = { children?: ReactNode; testID?: string };

export type SettingsSectionProps = {
	title?: string;
	/** Explains the section, under its rows. */
	footer?: string;
	children?: ReactNode;
	testID?: string;
};

type RowBase = {
	icon: SettingsIconName;
	label: string;
	testID?: string;
};

/** Opens another page. iOS adds the disclosure chevron; Material lists don't. */
export type SettingsLinkRowProps = RowBase & {
	/** The current setting, shown beside the label (under it on Android). */
	value?: string;
	onPress(): void;
};

/** A label and a value, with nothing to tap. */
export type SettingsValueRowProps = RowBase & {
	value?: string;
	tone?: SettingsTone;
	/** Shows the platform's spinner in place of the value. */
	loading?: boolean;
	/** The value in full under the label, for a message too long for one line (Android always puts it there). */
	wraps?: boolean;
};

/** An action that runs in place: a native button row. */
export type SettingsButtonRowProps = RowBase & {
	value?: string;
	tone?: SettingsTone;
	/** Removes or signs out of something: drawn in red, with the destructive role on iOS. */
	destructive?: boolean;
	disabled?: boolean;
	/** Shows the platform's spinner and holds the row until it clears. */
	loading?: boolean;
	onPress(): void;
};

/**
 * A row that opens a page and says a live status under its name, such as a
 * paired machine. The status is quiet: the words in the secondary ink behind
 * a dot in the tone's colour, so a healthy row never shouts. iOS adds the
 * disclosure chevron; Material lists don't.
 */
/**
 * The signed-in account, as the desktop's account row shows it: the person's
 * photo (or initials), their name, and the email under it when the name is not
 * already the email.
 */
export type SettingsAccountRowProps = {
	name: string;
	email?: string;
	avatar: ReactElement;
	/** In place of the email: what is wrong with the account (a session that expired). */
	status?: { label: string; tone?: SettingsTone };
	/** The row's own action, named at its end; the whole row does it. */
	action?: string;
	onPress?: () => void;
	loading?: boolean;
	testID?: string;
};

export type SettingsStatusRowProps = RowBase & {
	status: string;
	tone?: SettingsTone;
	/**
	 * Drawn in place of the row's glyph: a React Native image such as a coding
	 * agent's logo, about the glyph column's size. Leave it out for the glyph.
	 */
	leading?: ReactElement;
	onPress(): void;
};

/**
 * A measured amount, as the desktop's usage rows show it: the label, the
 * amount beside it, and under them the platform's own progress bar and a line
 * such as when the limit resets. Without `fraction` it draws no bar, for a
 * count. Nothing to tap.
 */
export type SettingsMeterRowProps = RowBase & {
	value: string;
	/** 0–1. Leave it out for a count with no bar. */
	fraction?: number;
	/** The bar's colour: the accent, amber from 80%, red at the limit. */
	severity?: "normal" | "warn" | "critical";
	/** Colours the value too, for a count at its limit. */
	tone?: SettingsTone;
	detail?: string;
};

/** The meter's colour, as the conversation's usage meters draw theirs. */
export function settingsMeterColor(t: Theme, severity: SettingsMeterRowProps["severity"]): string {
	return severity === "critical" ? t.red : severity === "warn" ? t.amber : t.accent;
}

export type SettingsToggleRowProps = RowBase & {
	value: boolean;
	disabled?: boolean;
	onValueChange(next: boolean): void;
};

export type SettingsOption<T extends string> = { value: T; label: string };

export type SettingsPickerRowProps<T extends string> = RowBase & {
	options: readonly SettingsOption<T>[];
	selectedValue: T;
	onValueChange(next: T): void;
	disabled?: boolean;
	/**
	 * "segmented" lays a short choice out as Material's segmented buttons on
	 * Android, its single-select case. iOS keeps the menu picker either way.
	 */
	appearance?: "menu" | "segmented";
};

export type SettingsChoiceOption<T extends string> = SettingsOption<T> & {
	/** A native preview drawn beside the label, such as a theme swatch. */
	accessory?: ReactNode;
};

/**
 * A whole section that picks one of a list: iOS's inline picker with its
 * checkmark, Android's radio-button list.
 */
export type SettingsChoiceSectionProps<T extends string> = {
	/** Names the choice for screen readers; the page title already shows it. */
	label: string;
	/** Heads the choices, on a page that holds more than this one choice. */
	title?: string;
	options: readonly SettingsChoiceOption<T>[];
	selectedValue: T;
	onValueChange(next: T): void;
	footer?: string;
	testID?: string;
};
