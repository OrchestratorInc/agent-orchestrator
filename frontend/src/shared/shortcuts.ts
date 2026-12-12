// Pure, platform-parameterized shortcut matchers shared by the main process
// (Electron `before-input-event`) and any renderer code. Kept free of Electron
// and DOM types so it is trivially unit-testable and usable on both sides.

export type ShortcutChord = {
	key: string;
	// Physical key (KeyboardEvent.code / Electron input.code), independent of
	// layout and modifiers. Needed for chords whose character shifts — e.g.
	// Ctrl+Shift+` reports key "~" on a US layout but code "Backquote".
	code?: string;
	ctrl: boolean;
	meta: boolean;
	shift: boolean;
	alt: boolean;
};

export const SET_CLOSE_SHELL_TERMINAL_SHORTCUT_ENABLED_CHANNEL =
	"app:set-close-shell-terminal-shortcut-enabled";
export const SET_TERMINAL_FOCUSED_CHANNEL = "terminal:set-focused";
export const TERMINAL_FONT_SIZE_SHORTCUT_CHANNEL = "terminal:font-size-shortcut";

export function terminalFontSizeDelta(chord: ShortcutChord, isMac: boolean): -1 | 0 | 1 {
	const hasPrimaryModifier = isMac
		? chord.meta && !chord.ctrl
		: chord.ctrl && !chord.meta;
	if (!hasPrimaryModifier || chord.alt) return 0;
	if (chord.key === "+" || chord.key === "=" || chord.code === "NumpadAdd") return 1;
	if (chord.key === "-" || chord.code === "NumpadSubtract") return -1;
	return 0;
}

/** The renderer reports whether an artifact viewer that can zoom is under the pointer or holds focus. */
export const SET_ARTIFACT_ZOOM_ENGAGED_CHANNEL = "artifactZoom:setEngaged";
/** Main sends the zoom chord it claimed for an engaged artifact viewer. */
export const ARTIFACT_ZOOM_SHORTCUT_CHANNEL = "artifactZoom:shortcut";
export type ArtifactZoomAction = "in" | "out" | "reset";
/**
 * The renderer reports whether a full-screen artifact viewer or an artifact
 * preview is open; main then reports Escape pressed anywhere in the shell,
 * also inside a framed page, whose keys never reach the shell's document.
 */
export const SET_ARTIFACT_ESCAPE_ARMED_CHANNEL = "artifactEscape:setArmed";
/** Main reports a plain Escape press while an artifact viewer or preview is open. */
export const ARTIFACT_ESCAPE_CHANNEL = "artifactEscape:pressed";

/**
 * The artifact zoom a chord asks for: Cmd+= / Cmd+- / Cmd+0 on macOS, Ctrl
 * elsewhere, the same chords as the app's View zoom.
 */
export function artifactZoomAction(chord: Pick<ShortcutChord, "alt" | "code" | "ctrl" | "key" | "meta">, isMac: boolean): ArtifactZoomAction | undefined {
	const hasPrimaryModifier = isMac ? chord.meta && !chord.ctrl : chord.ctrl && !chord.meta;
	if (!hasPrimaryModifier || chord.alt) return undefined;
	if (chord.key === "=" || chord.key === "+" || chord.code === "NumpadAdd") return "in";
	if (chord.key === "-" || chord.key === "_" || chord.code === "NumpadSubtract") return "out";
	if (chord.key === "0" || chord.code === "Numpad0") return "reset";
	return undefined;
}

export type AppShortcutId =
	| "find-in-chat"
	| "add-selection-to-chat"
	| "new-session"
	| "new-shell-terminal"
	| "close-shell-terminal"
	| "reopen-closed-tab"
	| "keyboard-shortcuts"
	| "command-palette"
	| "quick-open-file"
	| "open-settings"
	| "toggle-sidebar"
	| "toggle-inspector"
	| "toggle-terminal"
	| "toggle-diff"
	| "jump-to-session"
	| "previous-session"
	| "next-session"
	| "previous-attention-session"
	| "next-attention-session"
	| "history-back"
	| "history-forward"
	| "previous-tab"
	| "next-tab"
	| "archive-session"
	| "open-in-editor"
	| "copy-session-path"
	| "model-picker"
	| "split-shell-terminal"
	| "split-shell-terminal-down"
	| "dictate"
	| "open-orchestrator"
	| "toggle-browser-devtools";

export type ShortcutCategory = "General" | "Navigation" | "Session" | "Panels";

export type ShortcutBinding = {
	key: string;
	code?: string;
	ctrl: boolean;
	meta: boolean;
	shift: boolean;
	alt: boolean;
};

export type KeybindingOverrides = Partial<Record<AppShortcutId, readonly ShortcutBinding[]>>;

export type ShortcutDefinition = {
	id: AppShortcutId;
	label: string;
	category: ShortcutCategory;
	/** Indexed project selection is a family of nine bindings, not one command. */
	customizable?: boolean;
};

export const SHORTCUT_CATEGORIES: readonly ShortcutCategory[] = ["General", "Navigation", "Session", "Panels"];

/** Shortcuts that only act, and are only listed, while split panes are on. */
export function isSplitPaneShortcut(id: AppShortcutId): boolean {
	return id === "split-shell-terminal" || id === "split-shell-terminal-down";
}

// The user-facing shortcut catalog. Bindings live exclusively in
// defaultShortcutBindings so runtime matching and displayed labels cannot drift.
export const APP_SHORTCUTS: readonly ShortcutDefinition[] = [
	{ id: "find-in-chat", label: "Find in chat or board", category: "Session" },
	{ id: "add-selection-to-chat", label: "Add selection to chat", category: "Session" },
	{ id: "new-session", label: "New session", category: "General" },
	{ id: "command-palette", label: "Open command palette", category: "General" },
	{ id: "quick-open-file", label: "Quick open file", category: "General" },
	{ id: "open-settings", label: "Open settings", category: "General" },
	{ id: "keyboard-shortcuts", label: "Show keyboard shortcuts", category: "General" },
	{ id: "previous-session", label: "Previous session", category: "Navigation" },
	{ id: "next-session", label: "Next session", category: "Navigation" },
	{ id: "jump-to-session", label: "Jump to session 1–9", category: "Navigation", customizable: false },
	{ id: "previous-attention-session", label: "Previous session needing attention", category: "Navigation" },
	{ id: "next-attention-session", label: "Next session needing attention", category: "Navigation" },
	{ id: "history-back", label: "Go back", category: "Navigation" },
	{ id: "history-forward", label: "Go forward", category: "Navigation" },
	{ id: "previous-tab", label: "Previous tab", category: "Navigation" },
	{ id: "next-tab", label: "Next tab", category: "Navigation" },
	{ id: "new-shell-terminal", label: "New terminal", category: "Session" },
	{ id: "split-shell-terminal", label: "New terminal on the right", category: "Session" },
	{ id: "split-shell-terminal-down", label: "New terminal below", category: "Session" },
	{ id: "close-shell-terminal", label: "Close tab", category: "Session" },
	{ id: "reopen-closed-tab", label: "Reopen closed tab", category: "Session" },
	{ id: "archive-session", label: "Archive session", category: "Session" },
	{ id: "open-in-editor", label: "Open in editor", category: "Session" },
	{ id: "copy-session-path", label: "Copy session path", category: "Session" },
	{ id: "model-picker", label: "Choose model", category: "Session" },
	{ id: "dictate", label: "Dictate", category: "Session" },
	{ id: "open-orchestrator", label: "Open orchestrator", category: "Session" },
	{ id: "toggle-sidebar", label: "Toggle sidebar", category: "Panels" },
	{ id: "toggle-inspector", label: "Toggle inspector", category: "Panels" },
	{ id: "toggle-terminal", label: "Toggle terminal", category: "Panels" },
	{ id: "toggle-diff", label: "Toggle diff", category: "Panels" },
	{ id: "toggle-browser-devtools", label: "Toggle browser DevTools", category: "Panels" },
];

const binding = (
	key: string,
	modifiers: Partial<Pick<ShortcutBinding, "ctrl" | "meta" | "shift" | "alt" | "code">>,
): ShortcutBinding => ({
	key,
	ctrl: false,
	meta: false,
	shift: false,
	alt: false,
	...modifiers,
});

export function defaultShortcutBindings(id: AppShortcutId, isMac: boolean): readonly ShortcutBinding[] {
	const primary = isMac ? { meta: true } : { ctrl: true };
	switch (id) {
		// A focused terminal keeps Ctrl+F for its own find bar
		// (see shortcutYieldsToTerminal). Ctrl+Shift+F is not a terminal shortcut,
		// so it runs the command from anywhere, like the Shift variants of the other
		// terminal-colliding keys.
		case "find-in-chat":
			return isMac ? [binding("f", primary)] : [binding("f", { ctrl: true }), binding("f", { ctrl: true, shift: true })];
		case "add-selection-to-chat":
			return [binding("l", primary)];
		case "new-session":
			return [isMac ? binding("n", { meta: true }) : binding("n", { ctrl: true, shift: true })];
		// Plain Ctrl+T/W/B are readline/fzf/tmux keys, so on Windows/Linux they
		// yield to a focused terminal (see app-shortcuts.ts). The Shift variants
		// are never terminal input and work from anywhere.
		case "new-shell-terminal":
			return isMac
				? [binding("t", { meta: true })]
				: [binding("t", { ctrl: true }), binding("`", { ctrl: true, shift: true, code: "Backquote" })];
		case "close-shell-terminal":
			return isMac
				? [binding("w", { meta: true })]
				: [binding("w", { ctrl: true }), binding("w", { ctrl: true, shift: true })];
		case "reopen-closed-tab":
			return [binding("t", { ...primary, shift: true })];
		case "keyboard-shortcuts":
			return [binding("/", primary)];
		case "command-palette":
			return [binding("k", primary), binding("p", { ...primary, shift: true })];
		case "quick-open-file":
			return [binding("p", primary)];
		case "open-settings":
			return [binding(",", primary)];
		case "toggle-sidebar":
			return isMac
				? [binding("b", { meta: true })]
				: [binding("b", { ctrl: true }), binding("e", { ctrl: true, shift: true })];
		case "toggle-inspector":
			return isMac
				? [binding("b", { meta: true, shift: true }), binding("b", { meta: true, alt: true, code: "KeyB" })]
				: [binding("b", { ctrl: true, shift: true })];
		case "toggle-terminal":
			return isMac
				? [binding("`", { ctrl: true, code: "Backquote" }), binding("j", { meta: true })]
				: [binding("`", { ctrl: true, code: "Backquote" })];
		// ⌘⇧D splits a terminal below on macOS, so the diff takes ⌥⇧D there.
		// Option+letter types a character on macOS (⌥⇧D is "Î"), so the
		// binding also matches the physical key.
		case "toggle-diff":
			return [isMac ? binding("d", { alt: true, shift: true, code: "KeyD" }) : binding("d", { ctrl: true, shift: true })];
		case "jump-to-session":
			return [binding("1-9", primary)];
		case "previous-session":
			return isMac
				? [binding("[", { meta: true, shift: true, code: "BracketLeft" }), binding("ArrowUp", { meta: true, alt: true })]
				: [binding("PageUp", { ctrl: true }), binding("[", { ctrl: true, shift: true, code: "BracketLeft" })];
		case "next-session":
			return isMac
				? [binding("]", { meta: true, shift: true, code: "BracketRight" }), binding("ArrowDown", { meta: true, alt: true })]
				: [binding("PageDown", { ctrl: true }), binding("]", { ctrl: true, shift: true, code: "BracketRight" })];
		case "previous-attention-session":
			return [binding("ArrowUp", { ...primary, alt: true, shift: true })];
		case "next-attention-session":
			return [binding("ArrowDown", { ...primary, alt: true, shift: true })];
		case "history-back":
			return [isMac ? binding("[", { meta: true, code: "BracketLeft" }) : binding("ArrowLeft", { alt: true })];
		case "history-forward":
			return [isMac ? binding("]", { meta: true, code: "BracketRight" }) : binding("ArrowRight", { alt: true })];
		case "previous-tab":
			return isMac
				? [binding("Tab", { ctrl: true, shift: true }), binding("ArrowLeft", { meta: true, alt: true })]
				: [binding("Tab", { ctrl: true, shift: true })];
		case "next-tab":
			return isMac
				? [binding("Tab", { ctrl: true }), binding("ArrowRight", { meta: true, alt: true })]
				: [binding("Tab", { ctrl: true })];
		case "archive-session":
			return [binding("a", { ...primary, shift: true })];
		case "open-in-editor":
			return [isMac ? binding("o", { meta: true }) : binding("o", { ctrl: true, shift: true })];
		case "copy-session-path":
			return [isMac ? binding("c", { meta: true, shift: true }) : binding("l", { ctrl: true, shift: true })];
		case "model-picker":
			return [binding("m", { ...primary, shift: true })];
		// ⌘D splits a new terminal to the right and ⌘⇧D one below, as in macOS
		// terminals. Elsewhere Ctrl+D is end-of-input in a terminal and
		// Alt+Shift switches keyboard layouts, so they take Ctrl+Alt+Shift.
		case "split-shell-terminal":
			return [isMac ? binding("d", { meta: true }) : binding("d", { ctrl: true, alt: true, shift: true })];
		case "split-shell-terminal-down":
			return [isMac ? binding("d", { meta: true, shift: true }) : binding("_", { ctrl: true, alt: true, shift: true })];
		// ⌥D on macOS (it types "∂", so the physical key matches too). Plain
		// Ctrl+D is end-of-input in a terminal, so other platforms add Alt.
		case "dictate":
			return [isMac ? binding("d", { alt: true, code: "KeyD" }) : binding("d", { ctrl: true, alt: true })];
		// Ctrl+Shift+O is Open in editor on Windows/Linux (plain Ctrl+O is
		// readline), so that platform takes G for "go to orchestrator".
		case "open-orchestrator":
			return [isMac ? binding("o", { meta: true, shift: true }) : binding("g", { ctrl: true, shift: true })];
		case "toggle-browser-devtools":
			return [isMac ? binding("i", { meta: true, alt: true }) : binding("i", { ctrl: true, shift: true })];
	}
}

export function effectiveShortcutBindings(
	id: AppShortcutId,
	isMac: boolean,
	overrides: KeybindingOverrides = {},
): readonly ShortcutBinding[] {
	return overrides[id] ?? defaultShortcutBindings(id, isMac);
}

function normalizedKey(key: string): string {
	if (key === "Up") return "arrowup";
	if (key === "Down") return "arrowdown";
	return key.toLowerCase();
}

// What the same physical key types with Shift on a US layout.
const SHIFTED_KEY: Record<string, string> = { "[": "{", "]": "}", "`": "~" };
const NAVIGATION_KEYS = new Set([
	"arrowdown", "arrowleft", "arrowright", "arrowup", "left", "right",
	"end", "home", "pagedown", "pageup", "tab",
]);

// `code` is a physical position, so honoring it for an ordinary printable key
// would fire on whatever another layout puts there (Dvorak's physical "[" types
// "/", and ⌘/ must stay ⌘/). Fall back to the physical key only when the logical
// key is neither a named navigation key nor one printable ASCII character
// (⌥B -> "∫", German "Ü", "Dead", "Unidentified"), or it is the US-shifted form
// of the bound key ("{" for "[").
function codeFallbackApplies(chordKey: string, candidateKey: string): boolean {
	if (NAVIGATION_KEYS.has(normalizedKey(chordKey))) return false;
	if (!/^[\x21-\x7e]$/.test(chordKey)) return true;
	return SHIFTED_KEY[normalizedKey(candidateKey)] === chordKey;
}

export function matchesShortcutBinding(chord: ShortcutChord, candidate: ShortcutBinding): boolean {
	const keyMatches =
		candidate.key === "1-9"
			? /^[1-9]$/.test(chord.key)
			: normalizedKey(candidate.key) === normalizedKey(chord.key);
	const codeMatches =
		candidate.code !== undefined &&
		chord.code !== undefined &&
		normalizedKey(candidate.code) === normalizedKey(chord.code) &&
		codeFallbackApplies(chord.key, candidate.key);
	return (
		(keyMatches || codeMatches) &&
		chord.ctrl === candidate.ctrl &&
		chord.meta === candidate.meta &&
		chord.shift === candidate.shift &&
		chord.alt === candidate.alt
	);
}

/**
 * Application shortcuts are intercepted before the focused terminal or text
 * field sees them. Reject bindings that would consume ordinary input, terminal
 * control sequences, or common OS editing/window commands.
 */
export function shortcutBindingValidationError(binding: ShortcutBinding, isMac: boolean): string | null {
	if (
		["alt", "altgraph", "capslock", "control", "dead", "meta", "numlock", "process", "scrolllock", "shift", "unidentified"].includes(
			normalizedKey(binding.key),
		)
	) {
		return "Press a non-modifier key with Ctrl, Alt, or Cmd.";
	}
	if (!binding.ctrl && !binding.meta && !binding.alt) {
		return "Use Ctrl, Alt, or Cmd with another key.";
	}

	const key = normalizedKey(binding.key);
	if (binding.ctrl && !binding.meta && !binding.alt) {
		if (key === "c" || key === "v") {
			return "That shortcut is reserved for terminal copy, paste, or interrupt.";
		}
		if (!binding.shift && ["d", "z", "\\", "s", "q"].includes(key)) {
			return "That shortcut is reserved for terminal control.";
		}
	}

	if (isMac && binding.meta && !binding.ctrl && !binding.alt) {
		if (["a", "c", "h", "m", "q", "s", "v", "w", "x", "z"].includes(key)) {
			return "That shortcut is reserved by macOS or standard editing commands.";
		}
	}

	if (!isMac && binding.alt && !binding.ctrl && !binding.meta && key === "f4") {
		return "That shortcut is reserved for closing the window.";
	}

	return null;
}

// Plain Ctrl+letter chords on Windows/Linux are live terminal keystrokes
// (readline: Ctrl+K kill-line, Ctrl+P previous history). While a terminal has
// focus these commands yield to it; Cmd chords on macOS never reach the shell.
// Alt+←/→ (history) is readline/TUI word-jump, so it yields the same way.
// Only the bare Ctrl or bare Alt form yields: Shift variants (Ctrl+Shift+P/W/E,
// Ctrl+Shift+`) and AltGr (reported as Ctrl+Alt) are never readline input, so
// they stay live as the terminal-safe way to run the same command.
const YIELDS_TO_FOCUSED_TERMINAL: ReadonlySet<AppShortcutId> = new Set<AppShortcutId>([
	"command-palette", // Ctrl+K kill-line
	"quick-open-file", // Ctrl+P previous history
	"history-back", // Alt+Left word jump
	"history-forward", // Alt+Right word jump
	"new-shell-terminal", // Ctrl+T transpose-chars / fzf file picker
	"close-shell-terminal", // Ctrl+W unix-word-rubout
	"toggle-sidebar", // Ctrl+B backward-char / tmux prefix
	"keyboard-shortcuts", // Ctrl+/ readline undo
	"find-in-chat", // Ctrl+F opens terminal search
	// Ctrl+L clear-screen. No listener claims this id generically today — the chat
	// and diff selection actions own their chord — but the entry keeps the plain
	// chord terminal-owned for any shared listener that does.
	"add-selection-to-chat",
]);

/**
 * True when `chord` for `id` must reach a focused terminal instead (Windows/Linux only).
 * A Find chord the user bound themselves is never withheld: the renderer claims it
 * before xterm only when a chat can handle it (#8420). Custom chords for other
 * commands keep the bare-chord yield, so adding Ctrl+E to a command does not take
 * end-of-line from the shell.
 */
export function shortcutYieldsToTerminal(id: AppShortcutId, chord: ShortcutChord, userOverrode = false): boolean {
	if (userOverrode && id === "find-in-chat") return false;
	return YIELDS_TO_FOCUSED_TERMINAL.has(id) && !chord.shift && !chord.meta && chord.ctrl !== chord.alt;
}

/** Saved overrides hold the whole list, including defaults retained after editing. */
export function matchedByUserOverride(
	id: AppShortcutId,
	chord: ShortcutChord,
	isMac: boolean,
	overrides: KeybindingOverrides = {},
): boolean {
	return (overrides[id] ?? []).some((candidate) => matchesShortcutBinding(chord, candidate)) &&
		!defaultShortcutBindings(id, isMac).some((candidate) => matchesShortcutBinding(chord, candidate));
}

export function matchesAppShortcut(
	id: AppShortcutId,
	chord: ShortcutChord,
	isMac: boolean,
	overrides: KeybindingOverrides = {},
): boolean {
	return effectiveShortcutBindings(id, isMac, overrides).some((candidate) => matchesShortcutBinding(chord, candidate));
}

export function shortcutBindingKeys(binding: ShortcutBinding, isMac: boolean): readonly string[] {
	const keys: string[] = [];
	// macOS lists modifiers in Apple's order (⌃⌥⇧⌘); other platforms spell them out.
	if (isMac) {
		if (binding.ctrl) keys.push("⌃");
		if (binding.alt) keys.push("⌥");
		if (binding.shift) keys.push("⇧");
		if (binding.meta) keys.push("⌘");
	} else {
		if (binding.ctrl) keys.push("Ctrl");
		if (binding.meta) keys.push("Meta");
		if (binding.alt) keys.push("Alt");
		if (binding.shift) keys.push("Shift");
	}
	const labels: Record<string, string> = {
		ArrowUp: "↑",
		ArrowDown: "↓",
		ArrowLeft: "←",
		ArrowRight: "→",
		PageUp: "PageUp",
		PageDown: "PageDown",
		Tab: "Tab",
		Backquote: "`",
		BracketLeft: "[",
		BracketRight: "]",
	};
	keys.push(labels[binding.code ?? binding.key] ?? binding.key.toUpperCase());
	return keys;
}

export function shortcutBindingLabel(binding: ShortcutBinding, isMac: boolean): string {
	return shortcutBindingKeys(binding, isMac).join(isMac ? "" : "+");
}

const ACCELERATOR_KEYS: Record<string, string> = {
	ArrowUp: "Up",
	ArrowDown: "Down",
	ArrowLeft: "Left",
	ArrowRight: "Right",
	" ": "Space",
	"+": "Plus",
	Enter: "Return",
	Escape: "Escape",
	Tab: "Tab",
	PageUp: "PageUp",
	PageDown: "PageDown",
	Backspace: "Backspace",
	Delete: "Delete",
	Home: "Home",
	End: "End",
};

function acceleratorKey(binding: ShortcutBinding): string | undefined {
	const named = ACCELERATOR_KEYS[binding.key];
	if (named) return named;
	if (/^[\x21-\x7e]$/.test(binding.key)) return binding.key.toUpperCase();
	if (/^F([1-9]|1[0-9]|2[0-4])$/.test(binding.key)) return binding.key;
	// ⌥-letter bindings record the typed character ("∫"); the physical key names it.
	return binding.code?.match(/^(?:Key|Digit)([A-Z0-9])$/)?.[1];
}

/** The Electron accelerator for a binding, or undefined when it has none (the 1-9 family). */
export function shortcutBindingAccelerator(binding: ShortcutBinding): string | undefined {
	const key = acceleratorKey(binding);
	if (!key) return undefined;
	return [binding.ctrl && "Control", binding.alt && "Alt", binding.shift && "Shift", binding.meta && "Command", key]
		.filter(Boolean)
		.join("+");
}

// Top bar commands that have a native menu item (macOS). Most are shortcuts and
// travel on their shortcut channel; the two with no chord use the action channel.
export const APP_MENU_COMMAND_IDS = [
	"new-session",
	"new-shell-terminal",
	"open-in-editor",
	"open-in-file-manager",
	"archive-session",
	"toggle-sidebar",
	"toggle-inspector",
	"history-back",
	"history-forward",
	"open-orchestrator",
	"toggle-notifications",
] as const satisfies readonly (AppShortcutId | "open-in-file-manager" | "toggle-notifications")[];
export type AppMenuCommandId = (typeof APP_MENU_COMMAND_IDS)[number];
export type AppMenuActionId = Exclude<AppMenuCommandId, AppShortcutId>;
export type AppMenuAvailability = Partial<Record<AppMenuCommandId, boolean>>;

export function isAppMenuActionId(id: AppMenuCommandId): id is AppMenuActionId {
	return id === "open-in-file-manager" || id === "toggle-notifications";
}

/** The renderer reports which menu commands apply to what is on screen. */
export const SET_APP_MENU_AVAILABILITY_CHANNEL = "app:set-menu-availability";
/** Main delivers a menu command that has no shortcut. */
export const APP_MENU_ACTION_CHANNEL = "app:menu-action";

// IPC channel the main process uses to tell the renderer shell to open the New
// Task flow. Lives here (not in main/) so the main process, preload, and
// renderer can all reference one constant without crossing bundle boundaries.
export const NEW_SESSION_SHORTCUT_CHANNEL = "app:new-session";
export const KEYBOARD_SHORTCUTS_HELP_CHANNEL = "app:keyboard-shortcuts-help";
// ⌘Q on macOS: main asks the shell to show the quit confirm, and the shell
// answers on the result channel with true (quit) or false (cancelled).
export const QUIT_CONFIRM_REQUEST_CHANNEL = "app:quit-confirm-request";
/** keepsRunning: quitting only closes the window; AO stays in the menu bar. */
export type QuitConfirmRequest = { keepsRunning: boolean };
export const QUIT_CONFIRM_RESULT_CHANNEL = "app:quit-confirm-result";
export const NEW_SHELL_TERMINAL_SHORTCUT_CHANNEL = "app:new-shell-terminal";
export const CLOSE_SHELL_TERMINAL_SHORTCUT_CHANNEL = "app:close-shell-terminal";
export const OPEN_SETTINGS_SHORTCUT_CHANNEL = "app:open-settings";
export const PREVIOUS_SESSION_SHORTCUT_CHANNEL = "app:previous-session";
export const NEXT_SESSION_SHORTCUT_CHANNEL = "app:next-session";
export const PREVIOUS_TAB_SHORTCUT_CHANNEL = "app:previous-tab";
export const NEXT_TAB_SHORTCUT_CHANNEL = "app:next-tab";
// Every other application shortcut travels on one channel as `{ id, index? }`
// so adding a command never needs a new preload method. `index` is the zero-based
// digit for indexed commands (jump-to-session).
export const APP_SHORTCUT_CHANNEL = "app:shortcut";
// Main reports each app shortcut chord it claims, by id, for usage counts only.
// Menu bar items run the same actions without it, so it means a key press.
export const APP_SHORTCUT_PRESSED_CHANNEL = "app:shortcut-pressed";
export type AppShortcutEvent = { id: AppShortcutId; index?: number };

// New session: ⌘N on macOS, Ctrl+Shift+N on Windows/Linux. Plain Ctrl+N is a
// live terminal keystroke (readline/vim "next line"), so the non-mac binding
// adds Shift to stay clear of the shell. Handled at the application level
// (main-process before-input-event) so it fires even when focus is inside
// xterm's helper textarea or a native Browser-preview WebContentsView.
export function matchesNewSessionShortcut(chord: ShortcutChord, isMac: boolean): boolean {
	return matchesAppShortcut("new-session", chord, isMac);
}

// Terminal tabs follow the desktop tab convention: ⌘T on macOS and Ctrl+T on
// Windows/Linux. Handled in the main process so xterm cannot swallow it.
export function matchesNewShellTerminalShortcut(chord: ShortcutChord, isMac: boolean): boolean {
	return matchesAppShortcut("new-shell-terminal", chord, isMac);
}

// Keyboard shortcut help: ⌘/ on macOS, Ctrl+/ on Windows/Linux. This is also
// handled at the application level so the terminal and Browser preview cannot
// swallow the command before the shell sees it.
export function matchesKeyboardShortcutsHelpShortcut(chord: ShortcutChord, isMac: boolean): boolean {
	return matchesAppShortcut("keyboard-shortcuts", chord, isMac);
}

export function matchesOpenSettingsShortcut(chord: ShortcutChord, isMac: boolean): boolean {
	return matchesAppShortcut("open-settings", chord, isMac);
}

export function matchesPreviousSessionShortcut(chord: ShortcutChord, isMac: boolean): boolean {
	return matchesAppShortcut("previous-session", chord, isMac);
}

export function matchesNextSessionShortcut(chord: ShortcutChord, isMac: boolean): boolean {
	return matchesAppShortcut("next-session", chord, isMac);
}

export function matchesPreviousTabShortcut(chord: ShortcutChord, isMac: boolean): boolean {
	return matchesAppShortcut("previous-tab", chord, isMac);
}

export function matchesNextTabShortcut(chord: ShortcutChord, isMac: boolean): boolean {
	return matchesAppShortcut("next-tab", chord, isMac);
}
