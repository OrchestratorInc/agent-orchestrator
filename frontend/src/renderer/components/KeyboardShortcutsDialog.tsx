import {
	APP_SHORTCUTS,
	isSplitPaneShortcut,
	effectiveShortcutBindings,
	SHORTCUT_CATEGORIES,
	shortcutBindingKeys,
	type AppShortcutId,
	type ShortcutCategory,
} from "../../shared/shortcuts";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { shortcutCategoryLabelKeys, shortcutLabelKey } from "../i18n/key-maps";
import type { MessageKey } from "../i18n/messages";
import { useRestoreFocusOnClose } from "../hooks/useRestoreFocusOnClose";
import { useKeybindingsStore } from "../stores/keybindings-store";
import { useUiStore, type ChatFollowUpMode, type ChatSendKeyMode } from "../stores/ui-store";
import { useSplitPanesEnabled } from "../lib/split-panes";
import { Button } from "./ui/button";
import { CloseButton } from "./ui/close-button";
import { CommandDialog, CommandEmpty, CommandFooter, CommandGroup, CommandInput, CommandItem, CommandList, CommandShortcut } from "./ui/command";
import { shortcutKeysDescription } from "./ShortcutKeys";

type ShortcutRow = {
	id: string;
	label: string;
	/** Every binding, first the main one; each is a list of keys. */
	bindings: readonly (readonly string[])[];
};

type ShortcutSection = { id: string; title: string; rows: ShortcutRow[] };

// Fixed, context-sensitive keys that belong to a surface rather than the app:
// the chat composer, terminal, file editor and Browser panel handle them
// themselves, so they are listed here for reference and are not customizable.
function contextualShortcuts(
	isMac: boolean,
	chatSendKeyMode: ChatSendKeyMode,
	chatFollowUpMode: ChatFollowUpMode,
): readonly { id: string; label: MessageKey; bindings: readonly (readonly string[])[] }[] {
	const primary = isMac ? "⌘" : "Ctrl";
	const sendBinding: readonly string[] = chatSendKeyMode === "mod-enter" ? [primary, "Enter"] : ["Enter"];
	const followUpRows: { id: string; label: MessageKey; bindings: readonly (readonly string[])[] }[] =
		chatFollowUpMode === "steer"
			? [
				{ id: "steer", label: "shortcut.context.steer", bindings: [sendBinding] },
				...(chatSendKeyMode === "enter" ? [{ id: "queue", label: "shortcut.context.queue" as MessageKey, bindings: [[primary, "Enter"]] }] : []),
			]
			: chatSendKeyMode === "enter"
				? [{ id: "steer", label: "shortcut.context.steer", bindings: [[primary, "Enter"]] }]
				: [];
	return [
		{ id: "send", label: "shortcut.context.send", bindings: [sendBinding] },
		...followUpRows,
		{ id: "stop", label: "shortcut.context.stop", bindings: [["Esc"]] },
		{ id: "find", label: "shortcut.context.find", bindings: [[primary, "F"]] },
		{ id: "text-size", label: "shortcut.context.textSize", bindings: [[primary, "+"], [primary, "−"]] },
		{ id: "save", label: "shortcut.context.save", bindings: [[primary, "S"]] },
		{ id: "address-bar", label: "shortcut.context.addressBar", bindings: [[primary, "L"]] },
		{ id: "reload", label: "shortcut.context.reload", bindings: [[primary, "R"]] },
	];
}

type KeyboardShortcutsDialogProps = {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onCustomize?: () => void;
	isMac?: boolean;
	orchestratorV2?: boolean;
};

function isMacPlatform(): boolean {
	if (typeof navigator === "undefined") return false;
	const platform =
		(navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ?? navigator.platform;
	return platform.toLowerCase().includes("mac");
}

/**
 * Spells modifiers one way, so "cmd b", "⌘B" and "command+b" find the same row.
 * A "+" between keys joins them; a "+" on its own or last ("+", "⌘+", "ctrl++")
 * is the plus key, found as "plus".
 */
function searchText(value: string): string {
	// The plus key is read before modifiers are spelled out, which adds spaces.
	return value.toLowerCase()
		// Spoken chords ("Command + B") join with " + ".
		.replace(/\s\+\s/g, " ")
		.replace(/\+\+/g, " plus ")
		.replace(/^\+|(?<=\s)\+|\+(?=\s|$)/g, " plus ")
		.replace(/\+/g, " ")
		.replace(/command|cmd|⌘/g, " meta ").replace(/control|ctrl|⌃/g, " ctrl ")
		.replace(/option|opt|alt|⌥/g, " alt ").replace(/shift|⇧/g, " shift ")
		.trim();
}

function rowHaystack(row: ShortcutRow, sectionTitle: string): string {
	const keys = row.bindings.map((keys) => `${keys.join(" ")} ${shortcutKeysDescription(keys)}`).join(" ");
	return searchText(`${row.label} ${sectionTitle} ${keys}`);
}

/** macOS writes a chord as one run of glyphs (⌘1–9, ⌃Tab); elsewhere keys are joined with "+". */
function chordText(keys: readonly string[], isMac: boolean): string {
	return keys.map((key) => (key === "1-9" ? "1–9" : key)).join(isMac ? "" : "+");
}

function buildSections(
	t: TFunction,
	isMac: boolean,
	overrides: Parameters<typeof effectiveShortcutBindings>[2],
	include: (id: AppShortcutId) => boolean,
	chatSendKeyMode: ChatSendKeyMode,
	chatFollowUpMode: ChatFollowUpMode,
	orchestratorV2: boolean,
): ShortcutSection[] {
	const sections: ShortcutSection[] = SHORTCUT_CATEGORIES.map((category: ShortcutCategory) => ({
		id: category,
		title: t(shortcutCategoryLabelKeys[category]),
		rows: APP_SHORTCUTS.filter((shortcut) => shortcut.category === category && include(shortcut.id)).map((shortcut) => ({
			id: shortcut.id,
			label: t(shortcutLabelKey(shortcut.id, orchestratorV2)),
			bindings: effectiveShortcutBindings(shortcut.id, isMac, overrides).map((binding) => shortcutBindingKeys(binding, isMac)),
		})),
	}));
	sections.push({
		id: "context",
		title: t("shortcut.category.context"),
		rows: contextualShortcuts(isMac, chatSendKeyMode, chatFollowUpMode).map((shortcut) => ({ id: `context:${shortcut.id}`, label: t(shortcut.label), bindings: shortcut.bindings })),
	});
	return sections.filter((section) => section.rows.length > 0);
}

/**
 * One row, drawn like a Cmd+K row: the command on the left and its keys at
 * the end. Alternative bindings follow the main one, so nothing hides in a
 * tooltip. The keys are glyphs for the eye and spelled out for screen readers.
 */
function ShortcutItem({ row, isMac }: { row: ShortcutRow; isMac: boolean }) {
	const { t } = useTranslation();
	return (
		<CommandItem value={row.id}>
			<span className="min-w-0 flex-1 truncate">{row.label}</span>
			{row.bindings.length === 0 ? (
				<span className="shrink-0 text-caption text-muted-foreground">{t("shortcut.unassigned")}</span>
			) : (
				<span className="inline-flex shrink-0 items-center gap-1.5" data-slot="shortcut-bindings">
					{row.bindings.map((keys, index) => (
						<span key={`${keys.join("+")}-${index}`} className="inline-flex items-center gap-1.5">
							{index > 0 ? <span className="text-passive" aria-hidden="true">/</span> : null}
							<CommandShortcut keys={[chordText(keys, isMac)]} />
							<span className="sr-only">{shortcutKeysDescription(keys)}</span>
						</span>
					))}
				</span>
			)}
		</CommandItem>
	);
}

function FooterHint({ keys, label }: { keys: readonly string[]; label: string }) {
	return (
		<span className="inline-flex shrink-0 items-center gap-1.5">
			<CommandShortcut keys={keys} variant="caps" />
			<span>{label}</span>
		</span>
	);
}

export const KeyboardShortcutsDialog = memo(function KeyboardShortcutsDialog({
	open,
	onOpenChange,
	onCustomize,
	isMac = isMacPlatform(),
	orchestratorV2 = false,
}: KeyboardShortcutsDialogProps) {
	const { t } = useTranslation();
	const restoreFocusOnClose = useRestoreFocusOnClose(open);
	const customizingRef = useRef(false);
	const [query, setQuery] = useState("");
	// Each opening starts with every shortcut listed, however the list closed
	// (Esc, the ✕, Customize, or the shortcut pressed again).
	useEffect(() => { if (!open) setQuery(""); }, [open]);
	const overrides = useKeybindingsStore((state) => state.overrides);
	const dictation = useUiStore((state) => state.dictation);
	const chatSendKeyMode = useUiStore((state) => state.chatSendKeyMode);
	const chatFollowUpMode = useUiStore((state) => state.chatFollowUpMode);
	const splitPanes = useSplitPanesEnabled();
	const helpBindings = effectiveShortcutBindings("keyboard-shortcuts", isMac, overrides);

	const sections = useMemo(() => {
		return buildSections(t, isMac, overrides, (id) =>
			// The dialog's own chord sits in the footer, so it is not repeated as a row.
			id !== "keyboard-shortcuts" &&
			(id !== "dictate" || dictation) &&
			(!isSplitPaneShortcut(id) || splitPanes), chatSendKeyMode, chatFollowUpMode, orchestratorV2);
	}, [chatFollowUpMode, chatSendKeyMode, dictation, isMac, orchestratorV2, overrides, splitPanes, t]);

	const shownSections = useMemo(() => {
		const needles = searchText(query).split(/\s+/).filter(Boolean);
		if (needles.length === 0) return sections;
		return sections
			.map((section) => ({ ...section, rows: section.rows.filter((row) => {
				const haystack = rowHaystack(row, section.title);
				const words = haystack.split(/\s+/);
				// A lone letter is a key or a word's start: "cmd shift b" finds
				// ⇧⌘B, not every row with "tab" in it.
				return needles.every((needle) => needle.length === 1 ? words.some((word) => word.startsWith(needle)) : haystack.includes(needle));
			}) }))
			.filter((section) => section.rows.length > 0);
	}, [query, sections]);

	return (
		<CommandDialog
			// The same surface as Cmd+K: an overlay and trapped focus without the
			// body-wide scroll and pointer lock.
			modal={false}
			open={open}
			onOpenChange={onOpenChange}
			title={t("shortcut.dialogTitle")}
			description={t("shortcut.dialogDescription")}
			contentProps={{
				onEscapeKeyDown: (event) => {
					if (event.isComposing) event.preventDefault();
				},
				onCloseAutoFocus: (event) => {
					if (!customizingRef.current) { restoreFocusOnClose(event); return; }
					customizingRef.current = false;
					event.preventDefault();
					// The settings page has replaced the prior surface by the time
					// the dialog finishes closing; focus its command search.
					requestAnimationFrame(() => document.querySelector<HTMLInputElement>('[data-section="keyboard-shortcuts"] input[role="searchbox"]')?.focus());
				},
			}}
			commandProps={{ shouldFilter: false, loop: true, label: t("shortcut.dialogTitle") }}
		>
			<CommandInput
				value={query}
				onValueChange={setQuery}
				placeholder={t("shortcut.searchPlaceholder")}
				aria-label={t("shortcut.searchPlaceholder")}
				trailing={
					<span className="-my-1 -mr-1.5 inline-flex shrink-0 items-center gap-1">
						{onCustomize ? (
							<Button type="button" variant="ghost" size="sm" onClick={() => { customizingRef.current = true; onCustomize(); }}>
								{t("shortcut.customize")}
							</Button>
						) : null}
						<CloseButton aria-label={t("common.close")} size="icon-sm" onClick={() => onOpenChange(false)} />
					</span>
				}
			/>
			<CommandList>
				<CommandEmpty>{t("shortcut.noMatching")}</CommandEmpty>
				{shownSections.map((section) => (
					<CommandGroup key={section.id} heading={section.title}>
						{section.rows.map((row) => <ShortcutItem key={row.id} row={row} isMac={isMac} />)}
					</CommandGroup>
				))}
			</CommandList>
			<CommandFooter aria-hidden="true">
				<FooterHint keys={["↑", "↓"]} label={t("command.navigate")} />
				<FooterHint keys={["Esc"]} label={t("command.close")} />
				{helpBindings[0] ? (
					<span className="ml-auto inline-flex min-w-0 items-center gap-1.5">
						<CommandShortcut keys={shortcutBindingKeys(helpBindings[0], isMac)} variant="caps" />
						<span className="truncate">{t("shortcut.dialogTitle")}</span>
					</span>
				) : null}
			</CommandFooter>
		</CommandDialog>
	);
});
