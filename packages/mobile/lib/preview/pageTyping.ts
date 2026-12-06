import type { KeyboardTypeOptions, ReturnKeyTypeOptions, TextInputProps } from "react-native";
import type { BrowserCommand, BrowserControl, FocusedEditable } from "../browserTransport";
import { textEdits } from "./textDiff";

type EditableKind = NonNullable<FocusedEditable>["kind"];
type PageKey = "Enter" | "Tab" | "Backspace" | "ArrowLeft" | "ArrowRight" | "End";

/** The desktop refuses text over 16 KiB, so a paste goes in pieces under it. */
export const TEXT_CHUNK = 4000;

/** One line of text in pieces of at most TEXT_CHUNK, never splitting a surrogate pair. */
export function textChunks(line: string): string[] {
	const chunks: string[] = [];
	let start = 0;
	while (start < line.length) {
		let end = Math.min(line.length, start + TEXT_CHUNK);
		if (end < line.length && /[\uD800-\uDBFF]/.test(line[end - 1]!)) end--;
		chunks.push(line.slice(start, end));
		start = end;
	}
	return chunks;
}
/** A field whose value differs this long after the phone's last edit was changed by the page. */
export const RESYNC_IDLE_MS = 1500;

export type KeyboardTraits = Pick<
	TextInputProps,
	"autoCapitalize" | "autoComplete" | "autoCorrect" | "importantForAutofill" | "spellCheck" | "textContentType"
> & { keyboardType: KeyboardTypeOptions; returnKeyType: ReturnKeyTypeOptions; secureTextEntry: boolean; multiline: boolean };

const KEYBOARDS: Partial<Record<EditableKind, KeyboardTypeOptions>> = {
	email: "email-address",
	number: "decimal-pad",
	tel: "phone-pad",
	url: "url",
	search: "web-search",
};

/** The phone's keyboard for the page's field. */
export function keyboardTraits(kind: EditableKind): KeyboardTraits {
	if (kind === "password") {
		// The phone keeps nothing: no suggestions, no learning, no autofill.
		return {
			keyboardType: "default",
			returnKeyType: "go",
			secureTextEntry: true,
			multiline: false,
			autoCapitalize: "none",
			autoComplete: "off",
			autoCorrect: false,
			spellCheck: false,
			// Not "none": iOS treats a secure field of no type as a password and
			// offers to save it to the person's Keychain (found live, #8967). A
			// one-time code is never saved.
			textContentType: "oneTimeCode",
			importantForAutofill: "no",
		};
	}
	const plain = kind === "email" || kind === "url" || kind === "number" || kind === "tel";
	return {
		keyboardType: KEYBOARDS[kind] ?? "default",
		returnKeyType: kind === "search" ? "search" : kind === "url" ? "go" : "default",
		secureTextEntry: false,
		multiline: kind === "textarea" || kind === "contenteditable",
		autoCapitalize: plain ? "none" : "sentences",
		autoComplete: "off",
		autoCorrect: !plain,
		spellCheck: !plain,
		textContentType: "none",
		importantForAutofill: "no",
	};
}

/**
 * Whether the person may type: no one else holds the page. The desktop reports
 * "human" while the phone has it; the Cloud host reports only "agent" or
 * "none", because a person's input takes the page there (ao-control-plane
 * host control.owner), so "none" is the person's too.
 */
export function personHolds(control: BrowserControl): boolean {
	return control === "human" || control === "none";
}

/** The phone types only into a focused field, and only while no one else holds the page. */
export function canType(focused: FocusedEditable, control: BrowserControl): boolean {
	return focused !== null && personHolds(control);
}

/**
 * Turns what the person types into page input. Edits are relative to what the
 * phone already typed, with the page's caret at their end, so an echo of the
 * page's value never duplicates or drops a character. The field starts again
 * from the page's value whenever its field may have changed: a new stream,
 * another field, a tap that moves focus, or control coming back. It also starts
 * again when the page changed the value itself (an input mask), once the
 * phone has been idle long enough that the difference is no echo. After each
 * start, the first edit first moves the page's caret to the end, wherever a
 * tap left it.
 */
export class PageTyping {
	private baseline = "";
	private connection: unknown = undefined;
	private connected = false;
	private control: BrowserControl = "none";
	private focused: FocusedEditable = null;
	private reported = "null";
	private tapPending = false;
	private caretAtEnd = false;
	private lastEdit = Number.NEGATIVE_INFINITY;
	private resyncTimer: ReturnType<typeof setTimeout> | null = null;

	/**
	 * @param onResync Told the field's new text when the page changed it and
	 *   the phone has been idle since, with no new report to carry it.
	 */
	constructor(
		private readonly send: (command: BrowserCommand) => void,
		private readonly now: () => number = Date.now,
		public onResync?: (text: string) => void,
	) {}

	/** Takes the latest page state. Returns the field's new text when it starts again, else null. */
	observe(focused: FocusedEditable, connection: unknown, control: BrowserControl): string | null {
		const reported = JSON.stringify(focused);
		const reset = !this.connected ||
			connection !== this.connection ||
			(focused?.kind ?? null) !== (this.focused?.kind ?? null) ||
			// Another field of the same kind: a confirm-password field, another tab's.
			(focused?.field ?? null) !== (this.focused?.field ?? null) ||
			// Only an older desktop, which names no field, needs a tap to tell
			// that focus moved; with a field, a same-field echo is never a reset.
			(this.tapPending && focused?.field === undefined && reported !== this.reported) ||
			(personHolds(control) && !personHolds(this.control));
		if ((reset && reported !== this.reported) || focused?.field !== undefined) this.tapPending = false;
		this.connection = connection;
		this.connected = true;
		this.control = control;
		this.focused = focused;
		this.reported = reported;
		this.cancelResync();
		const differs = focused?.value !== undefined && focused.value !== this.baseline;
		const idle = this.now() - this.lastEdit >= RESYNC_IDLE_MS;
		if (!reset && !(differs && idle)) {
			// Maybe an echo catching up, maybe the page's own change (a mask):
			// looked at again once the phone has been idle.
			if (differs) this.resyncTimer = setTimeout(() => this.resyncIfIdle(), this.lastEdit + RESYNC_IDLE_MS - this.now());
			return null;
		}
		this.baseline = focused?.value ?? "";
		this.caretAtEnd = false;
		return this.baseline;
	}

	/** The stream dropped: nothing typed now can reach the page. */
	disconnect(): void {
		this.connected = false;
		this.cancelResync();
	}

	/** The person tapped the page, which may move its focus or the caret. */
	tapped(): void {
		this.tapPending = true;
		this.caretAtEnd = false;
	}

	private cancelResync(): void {
		if (this.resyncTimer) clearTimeout(this.resyncTimer);
		this.resyncTimer = null;
	}

	private resyncIfIdle(): void {
		this.resyncTimer = null;
		const value = this.focused?.value;
		if (value === undefined || value === this.baseline || this.now() - this.lastEdit < RESYNC_IDLE_MS) return;
		this.baseline = value;
		this.caretAtEnd = false;
		this.onResync?.(value);
	}

	/**
	 * Takes the field's new text. Returns the text it should show. Control is
	 * the latest the page reported, never a keystroke handler's older copy.
	 */
	change(next: string): string {
		if (!this.writable()) return this.baseline;
		this.cancelResync();
		if (next !== this.baseline) this.moveCaretToEnd();
		for (const edit of textEdits(this.baseline, next)) {
			if (edit.kind === "key") this.press(edit.key);
			else this.type(edit.value);
		}
		this.baseline = next;
		this.lastEdit = this.now();
		return next;
	}

	key(key: PageKey): void {
		if (!this.writable()) return;
		this.moveCaretToEnd();
		this.press(key);
		this.lastEdit = this.now();
	}

	/**
	 * End reaches the end of a single line; Ctrl+End, the end of a multi-line
	 * field (a Mac desktop sends it as its own editing command).
	 */
	private moveCaretToEnd(): void {
		if (this.caretAtEnd) return;
		this.caretAtEnd = true;
		this.press("End");
		if (this.focused?.kind === "textarea" || this.focused?.kind === "contenteditable") {
			this.press("End", ["control"]);
		}
	}

	private writable(): boolean {
		return this.connected && canType(this.focused, this.control);
	}

	private type(value: string): void {
		value.split("\n").forEach((line, index) => {
			if (index > 0) this.press("Enter");
			for (const chunk of textChunks(line)) this.send({ type: "input", payload: { kind: "text", value: chunk } });
		});
	}

	private press(key: PageKey, modifiers?: Array<"control">): void {
		const extra = modifiers ? { modifiers } : {};
		this.send({ type: "input", payload: { kind: "key", phase: "down", key, code: key, ...extra } });
		this.send({ type: "input", payload: { kind: "key", phase: "up", key, code: key, ...extra } });
	}
}
