import { appI18n } from "../i18n";
import { aoBridge } from "./bridge";
import { isMacPlatform, isWindowsPlatform } from "./platform";

export type TypeAheadSource = "keyboard" | "paste" | "composition";
type TypeAheadSink = (data: string, source: TypeAheadSource) => void;

type Capture = {
	tabId: string | null;
	queued: Array<{ data: string; source: TypeAheadSource }>;
	bytes: number;
	sink: TypeAheadSink | null;
	timer: ReturnType<typeof setTimeout>;
};

export const TYPE_AHEAD_MAX_BYTES = 16 * 1024;
export const TYPE_AHEAD_CLAIM_MS = 3000;
const FIELD_ATTRIBUTE = "data-terminal-type-ahead";

const NAMED_KEYS: Record<string, string> = {
	Enter: "\r",
	Tab: "\t",
	Escape: "\x1b",
	Backspace: "\x7f",
	ArrowUp: "\x1b[A",
	ArrowDown: "\x1b[B",
	ArrowRight: "\x1b[C",
	ArrowLeft: "\x1b[D",
	Home: "\x1b[H",
	End: "\x1b[F",
	Delete: "\x1b[3~",
	PageUp: "\x1b[5~",
	PageDown: "\x1b[6~",
};
const CONTROL_SYMBOLS: Record<string, string> = { "[": "\x1b", "\\": "\x1c", "]": "\x1d", " ": "\x00", "@": "\x00", _: "\x1f" };

const encoder = new TextEncoder();
const waiting = new Map<string, Capture>();
let collecting: Capture | null = null;
let field: HTMLTextAreaElement | null = null;

// Focus a terminal may take over; every other focused control stays authoritative.
export function isTerminalFocusHandoff(element: Element | null): boolean {
	if (!(element instanceof HTMLElement) || element === document.body || !element.isConnected) return true;
	return (
		element.matches(`[${FIELD_ATTRIBUTE}]`) ||
		element.matches("button[aria-current='page']") ||
		element.matches("button[data-terminal-focus-handoff='true']") ||
		(element.matches("button[role='tab']") && element.closest('[data-testid="session-workspace-topbar"]') !== null) ||
		// The button itself: the session tab's menu trigger sits in a wrapper with this marker.
		element.matches("button[data-terminal-tab-action='true']")
	);
}

export function normalizedTerminalShortcut(event: KeyboardEvent): string | null {
	if (event.shiftKey) return null;

	// macOS Command chords → readline (iTerm2 Natural Text Editing). Do not
	// treat the Windows key (metaKey on Win/Linux) as Command, and do not
	// rewrite Windows Home/End: those must fall through to xterm's native
	// sequences because Ctrl+A is SelectAll in default PSReadLine (#3093).
	if (event.metaKey && !event.ctrlKey && !event.altKey && isMacPlatform()) {
		switch (event.key) {
			case "ArrowLeft":
				return "\x01";
			case "ArrowRight":
				return "\x05";
			case "Backspace":
				return "\x15";
			default:
				return null;
		}
	}

	if (event.metaKey) return null;

	if (event.altKey && !event.ctrlKey) {
		switch (event.key) {
			case "ArrowLeft":
				return "\x1bb";
			case "ArrowRight":
				return "\x1bf";
			case "Backspace":
				return "\x1b\x7f";
			case "Delete":
				return "\x1bd";
			default:
				return null;
		}
	}

	if (event.ctrlKey && !event.altKey) {
		switch (event.key) {
			case "ArrowLeft":
				return "\x1b[1;5D";
			case "ArrowRight":
				return "\x1b[1;5C";
			case "Backspace":
				return "\x1b\x7f";
			case "Delete":
				return "\x1bd";
			default:
				return null;
		}
	}

	return null;
}

export function terminalKeySequence(event: KeyboardEvent): string | null {
	if (event.key === "Enter" && (event.shiftKey || event.altKey) && !event.ctrlKey && !event.metaKey) return "\x1b\r";
	const shortcut = normalizedTerminalShortcut(event);
	if (shortcut !== null) return shortcut;
	if (event.metaKey) return null;
	if (event.ctrlKey) {
		if (event.altKey || event.shiftKey) return null;
		const letter = /^Key([A-Z])$/.exec(event.code)?.[1] ?? (/^[a-z]$/i.test(event.key) ? event.key.toUpperCase() : undefined);
		if (letter) {
			if (letter === "V" && isWindowsPlatform()) return null;
			return String.fromCharCode(letter.charCodeAt(0) - 64);
		}
		return CONTROL_SYMBOLS[event.key] ?? null;
	}
	if (event.key === "Tab" && event.shiftKey) return "\x1b[Z";
	if (event.key === " " && !event.altKey) return " ";
	return NAMED_KEYS[event.key] ?? null;
}

function push(capture: Capture, data: string, source: TypeAheadSource): void {
	if (!data) return;
	if (capture.sink) {
		capture.sink(data, source);
		return;
	}
	const bytes = encoder.encode(data).length;
	if (capture.bytes + bytes > TYPE_AHEAD_MAX_BYTES) return;
	capture.bytes += bytes;
	capture.queued.push({ data, source });
}

function takeFieldText(source: TypeAheadSource): void {
	if (!field || !collecting) return;
	const text = field.value;
	field.value = "";
	push(collecting, text, source);
}

function onFieldInput(event: Event): void {
	if ((event as InputEvent).isComposing) return;
	takeFieldText("keyboard");
}

function onFieldCompositionEnd(): void {
	takeFieldText("composition");
}

function onFieldPaste(event: ClipboardEvent): void {
	event.preventDefault();
	if (collecting) push(collecting, (event.clipboardData?.getData("text/plain") ?? "").replace(/\r?\n/g, "\r"), "paste");
}

function onFieldFocus(): void {
	aoBridge.terminal.setFocused(true);
}

function onFieldBlur(): void {
	aoBridge.terminal.setFocused(false);
	if (collecting?.sink) stopCollecting();
}

function captureField(): HTMLTextAreaElement {
	if (field?.isConnected) return field;
	const next = document.createElement("textarea");
	next.setAttribute(FIELD_ATTRIBUTE, "true");
	next.setAttribute("aria-label", appI18n.t("terminal.shellAria"));
	next.setAttribute("autocapitalize", "off");
	next.setAttribute("autocomplete", "off");
	next.setAttribute("autocorrect", "off");
	next.spellcheck = false;
	next.tabIndex = -1;
	next.style.cssText = "position:fixed;left:0;top:0;width:1px;height:1px;padding:0;border:0;opacity:0;resize:none;pointer-events:none;";
	next.addEventListener("input", onFieldInput);
	next.addEventListener("compositionend", onFieldCompositionEnd);
	next.addEventListener("paste", onFieldPaste);
	next.addEventListener("focus", onFieldFocus);
	next.addEventListener("blur", onFieldBlur);
	document.body.append(next);
	field = next;
	return next;
}

function onKeyDown(event: KeyboardEvent): void {
	const capture = collecting;
	if (!capture) return;
	const target = captureField();
	if (event.target !== target) {
		if (event.target instanceof HTMLElement && event.target !== document.body && !event.target.matches("button[data-terminal-focus-handoff='true']")) {
			if (document.activeElement !== target) stopCollecting();
			return;
		}
		target.focus({ preventScroll: true });
	}
	if (event.isComposing || event.keyCode === 229) return;
	const sequence = terminalKeySequence(event);
	if (sequence === null) return;
	event.preventDefault();
	event.stopImmediatePropagation();
	push(capture, sequence, "keyboard");
}

function stopCollecting(): void {
	if (!collecting) return;
	collecting = null;
	window.removeEventListener("keydown", onKeyDown, true);
	const current = field;
	field = null;
	if (current && document.activeElement === current) current.blur();
	current?.remove();
}

function discard(capture: Capture): void {
	clearTimeout(capture.timer);
	if (capture.tabId !== null && waiting.get(capture.tabId) === capture) waiting.delete(capture.tabId);
	if (collecting === capture) stopCollecting();
}

export function beginTerminalTypeAhead(): void {
	if (typeof document === "undefined" || !window.ao) return;
	if (collecting && collecting.tabId === null) return;
	if (document.activeElement?.closest("[role='dialog'], [role='alertdialog']")) return;
	stopCollecting();
	const capture: Capture = { tabId: null, queued: [], bytes: 0, sink: null, timer: setTimeout(() => discard(capture), TYPE_AHEAD_CLAIM_MS) };
	collecting = capture;
	window.addEventListener("keydown", onKeyDown, true);
	captureField().focus({ preventScroll: true });
}

export function bindTerminalTypeAhead(tabId: string): void {
	const capture = collecting;
	if (!capture || capture.tabId !== null) return;
	capture.tabId = tabId;
	waiting.set(tabId, capture);
}

export function cancelUnboundTerminalTypeAhead(): void {
	if (collecting?.tabId === null) discard(collecting);
}

export function releaseTerminalTypeAhead(tabId: string): void {
	const capture = waiting.get(tabId);
	if (capture) discard(capture);
}

export function claimTerminalTypeAhead(tabId: string, sink: TypeAheadSink): () => void {
	const capture = waiting.get(tabId);
	if (!capture) return () => undefined;
	waiting.delete(tabId);
	clearTimeout(capture.timer);
	for (const { data, source } of capture.queued) sink(data, source);
	capture.queued = [];
	capture.bytes = 0;
	if (collecting !== capture || !field || document.activeElement !== field) {
		if (collecting === capture) stopCollecting();
		return () => undefined;
	}
	capture.sink = sink;
	capture.timer = setTimeout(() => discard(capture), TYPE_AHEAD_CLAIM_MS);
	return () => discard(capture);
}
