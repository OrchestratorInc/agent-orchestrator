import { Pencil } from "@/components/app-icons";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { useArtifactPageEdits, type ArtifactPageEdits } from "../hooks/useArtifactPageEdits";
import { SAME_ESCAPE_MS } from "../lib/artifact-escape";
import { applyArtifactTextChanges, type ArtifactTextChange } from "../lib/artifact-text-edits";
import { fillSourceElement } from "../lib/artifact-source-edits";
import { useArtifactCommentsStore } from "../stores/artifact-comments-store";
import { useFrameIn } from "./artifact-comments/LocalArtifactPageComments";
import { noteBridgeTheme } from "./artifact-comments/useCommentBridge";
import { Button } from "./ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";

const MAX_CHANGES = 2000;
/** Turning editing off finishes the open edit, whose report comes just after. */
const LAST_REPORT_MS = 1000;

/** A change the page reported, or null. The page may forge one, but only its own text can change, and only while the person has editing on. */
function readChanges(params: Record<string, unknown>): ArtifactTextChange[] | null {
	const { changes } = params;
	if (!Array.isArray(changes) || !changes.length || changes.length > MAX_CHANGES) return null;
	const valid = changes.every((change) => change && typeof change === "object"
		&& typeof change.path === "string" && Number.isSafeInteger(change.turn)
		&& typeof change.before === "string" && typeof change.after === "string");
	return valid ? changes as ArtifactTextChange[] : null;
}

/** What the page reports for one edit, by the edit's id. */
type Typed = { changes?: ArtifactTextChange[]; fill?: Fill };

/** A later report of an edit already handed over, as changes from the text that hand-over saved. */
function after(handed: Typed | undefined, changes: ArtifactTextChange[]): ArtifactTextChange[] {
	if (!handed?.changes) return changes;
	return changes.flatMap((change) => {
		const saved = handed.changes!.find((each) => each.path === change.path && each.turn === change.turn);
		if (!saved) return [change];
		return saved.after === change.after ? [] : [{ ...change, before: saved.after }];
	});
}

/** What the page reported itself is no longer for the end of the edit to settle. */
function noteReported(handed: Typed, changes: readonly ArtifactTextChange[]): void {
	for (const { after: text, path, turn } of changes) {
		if (handed.fill?.path === path && turn === 0) handed.fill = { ...handed.fill, text };
		handed.changes = handed.changes?.map((each) => each.path === path && each.turn === turn ? { ...each, after: text } : each);
	}
}

/** What an edit that ended must still change, when the page shows another text than the one handed over and reported nothing for it. */
function leftAfter(handed: Typed, params: Record<string, unknown>): ArtifactTextChange[] {
	const texts = Array.isArray(params.texts) ? params.texts as Partial<Record<"path" | "text" | "turn", unknown>>[] : [];
	const saved = handed.fill ? [{ path: handed.fill.path, turn: 0, before: "", after: handed.fill.text }] : handed.changes ?? [];
	return saved.flatMap(({ path, turn, after: before }) => {
		const text = texts.find((each) => each?.path === path && each.turn === turn)?.text;
		return typeof text === "string" && text !== before ? [{ path, turn, before, after: text }] : [];
	});
}

/** Text typed into an empty box on the page, as a design edit, or null. */
type Fill = { path: string; tag: string; text: string };

function readFill(params: Record<string, unknown>): Fill | null {
	const { path, tag, text } = params;
	if (typeof path !== "string" || path.length > 2048 || !/^body(>[A-Za-z][A-Za-z0-9-]*:[1-9][0-9]*)+$/.test(path)) return null;
	if (typeof tag !== "string" || !/^[a-z][a-z0-9-]{0,39}$/.test(tag) || typeof text !== "string") return null;
	return { path, tag, text };
}

/**
 * Editing a local HTML artifact's text on its page: with the header's Edit text
 * button on, a click on text edits it there (text_edit.js), and each finished
 * edit is written into the page's source and saved. The page is not reloaded
 * for what was typed on it, only for what changed elsewhere.
 */
export function ArtifactPageTextEditor({ children, path, rawUrl, revision, sessionId, ...props }: {
	/** The page, shown at the given revision. */
	children: (revision: string) => ReactNode;
	enabled: boolean;
	path: string;
	rawUrl?: string;
	revision: string;
	sessionId: string;
	toolbarHost: HTMLElement | null;
}) {
	const edits = useArtifactPageEdits({ path, rawUrl, revision, sessionId });
	return <ArtifactPageTextEditing edits={edits} {...props}>{children(edits.shown)}</ArtifactPageTextEditing>;
}

/**
 * The Edit text button and what it turns on, for the first page among its
 * children. Managed, editing is always on and the page decides what to edit
 * (slides, deck_mode.js), so there is no button.
 */
export function ArtifactPageTextEditing({ children, edits, enabled, managed = false, toolbarHost }: {
	children: ReactNode;
	edits: ArtifactPageEdits;
	enabled: boolean;
	managed?: boolean;
	toolbarHost?: HTMLElement | null;
}) {
	const { t } = useTranslation();
	const { change, discardUnsaved, hold, registerHandover, setTyping, stepHistory, tellLost } = edits;
	const wrapperRef = useRef<HTMLDivElement>(null);
	const frame = useFrameIn(wrapperRef);
	const frameRef = useRef(frame);
	frameRef.current = frame;
	const [wanted, setWanted] = useState(false);
	const commenting = useArtifactCommentsStore((state) => state.pickingFor !== null);
	const on = enabled && (managed ? !commenting : wanted);

	const setEditing = useCallback((next: boolean) => {
		setWanted(next);
		if (!next) return;
		useArtifactCommentsStore.getState().setPicking(null);
		hold();
	}, [hold]);
	useEffect(() => {
		if (commenting) setWanted(false);
	}, [commenting]);

	// settled: a hand-over of the open edit, told whether it was saved.
	const applyChanges = useCallback((page: HTMLIFrameElement, id: unknown, changes: ArtifactTextChange[], settled?: (saved: boolean) => void) => {
		const typed = managed ? changes.map((each) => each.after).join("\n") : undefined;
		const revert = () => page.contentWindow?.postMessage({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { textEdit: { revert: id } } }, "*");
		change({
			apply: (source, older) => applyArtifactTextChanges(source, changes, older !== undefined),
			shown: () => frameRef.current === page,
			onPage: true,
			// A deck is typed in while its agent works on it: text goes into a newer file where it can only land on its own element.
			rebase: managed ? "reload" : undefined,
			onSaved: () => settled?.(true),
			onRefused: () => {
				settled?.(false);
				revert();
				tellLost(t("artifacts.editText.unavailable"), t("artifacts.editText.unavailableDetail"), typed);
			},
			onFailed: () => {
				settled?.(false);
				revert();
			},
			typed,
		});
	}, [change, managed, t, tellLost]);
	// earlier: text of the same box handed over before, which the source may have by now.
	const applyFill = useCallback((page: HTMLIFrameElement, fill: Fill, earlier?: string, settled?: (saved: boolean) => void) => {
		change({
			apply: (source, older) => fillSourceElement(source, fill, fill.text, older)
				?? (earlier ? applyArtifactTextChanges(source, [{ path: fill.path, turn: 0, before: earlier, after: fill.text }], older !== undefined) : null),
			shown: () => frameRef.current === page,
			onPage: true,
			rebase: managed ? "reload" : undefined,
			onSaved: () => settled?.(true),
			onRefused: () => {
				settled?.(false);
				tellLost(t("artifacts.editText.unavailable"), t("artifacts.editText.unavailableDetail"), fill.text);
			},
			onFailed: () => settled?.(false),
			typed: fill.text,
		});
	}, [change, managed, t, tellLost]);

	// Managed, what is typed in the open box and not reported yet (ao/textEditDraft), and edits handed over while open.
	const draft = useRef<Typed & { id: number; page: HTMLIFrameElement } | null>(null);
	const handed = useRef(new Map<number, Typed>());
	const handOver = useCallback(() => {
		const open = draft.current;
		if (!open) return;
		draft.current = null;
		// What this edit's report is measured against: every text run as it was last handed over.
		const last = handed.current.get(open.id);
		const earlier = last?.changes ?? [];
		const changes = open.changes ?? [];
		const kept = earlier.filter((each) => !changes.some((change) => change.path === each.path && change.turn === each.turn));
		handed.current.set(open.id, open.fill ? { fill: open.fill } : { changes: [...kept, ...changes] });
		// Saved, the page starts the open edit from it; not saved, later reports are measured from the page again.
		const settled = (saved: boolean) => {
			if (!saved) return void handed.current.delete(open.id);
			const textEdit = { saved: { id: open.id, ...(open.fill ? { fill: open.fill } : { changes: open.changes }) } };
			open.page.contentWindow?.postMessage({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { textEdit } }, "*");
		};
		if (open.changes) applyChanges(open.page, open.id, open.changes, settled);
		else if (open.fill) applyFill(open.page, open.fill, last?.fill?.text, settled);
	}, [applyChanges, applyFill]);
	useEffect(() => (managed ? registerHandover(handOver) : undefined), [handOver, managed, registerHandover]);

	const onRef = useRef(on);
	const offAt = useRef(Number.NEGATIVE_INFINITY);
	useEffect(() => {
		if (onRef.current && !on) offAt.current = performance.now();
		onRef.current = on;
		if (!on) {
			setTyping(false);
			draft.current = null;
		}
	}, [on, setTyping]);
	useEffect(() => setTyping(false), [frame, setTyping]);

	useEffect(() => {
		if (!frame || !on) return;
		const post = (textEdit: object) => frame.contentWindow?.postMessage({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { textEdit } }, "*");
		const start = () => post({ on: true, managed, accent: noteBridgeTheme().accent });
		start();
		frame.addEventListener("load", start);
		return () => {
			frame.removeEventListener("load", start);
			post({ on: false });
		};
	}, [frame, managed, on]);

	const leftByEscapeAt = useRef(Number.NEGATIVE_INFINITY);
	useEffect(() => {
		if (!frame) return;
		const onMessage = (event: MessageEvent) => {
			if (event.source !== frame.contentWindow || !event.data || typeof event.data !== "object") return;
			const { jsonrpc, method, params } = event.data as Record<string, unknown>;
			if (jsonrpc !== "2.0" || typeof method !== "string" || !params || typeof params !== "object") return;
			const values = params as Record<string, unknown>;
			const reported = onRef.current || performance.now() - offAt.current < LAST_REPORT_MS;
			const id = typeof values.id === "number" ? values.id : undefined;
			const earlier = id === undefined ? undefined : handed.current.get(id);
			if (id !== undefined && draft.current?.id === id && (method === "ao/textEdit" || method === "ao/textEditFill")) draft.current = null;
			if (method === "ao/textEditTyping" && values.active !== true && earlier && reported) {
				const left = leftAfter(earlier, values);
				if (left.length) applyChanges(frame, id, left);
			}
			if (method === "ao/textEdit") {
				const changes = readChanges(values);
				const left = changes && after(earlier, changes);
				if (left?.length && reported) applyChanges(frame, values.id, left);
				if (earlier && changes) noteReported(earlier, changes);
			} else if (method === "ao/textEditFill") {
				const fill = managed ? readFill(values) : null;
				if (fill && reported && fill.text !== earlier?.fill?.text) applyFill(frame, fill, earlier?.fill?.text);
				if (fill && earlier?.fill) earlier.fill = fill;
			} else if (!onRef.current) return;
			else if (method === "ao/textEditDraft") {
				if (!managed || id === undefined) return;
				const changes = Array.isArray(values.changes) && values.changes.length === 0 ? [] : readChanges(values);
				const fill = values.fill && typeof values.fill === "object" ? readFill(values.fill as Record<string, unknown>) : null;
				const typed = fill ? { fill } : changes?.length ? { changes: after(handed.current.get(id), changes) } : null;
				draft.current = typed && (typed.fill || typed.changes?.length) ? { ...typed, id, page: frame } : null;
			} else if (method === "ao/textEditTyping") {
				setTyping(values.active === true);
				if (values.active !== true) {
					draft.current = null;
					handed.current.clear();
				}
			}
			else if (method === "ao/textEditHistory") stepHistory(values.redo === true);
			else if (method === "ao/textEditEscape") {
				leftByEscapeAt.current = performance.now();
				if (managed) discardUnsaved();
				else setWanted(false);
			}
		};
		// The page itself handles Escape while editing; main's report of the same press must not close the viewer.
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.target !== frame || event.defaultPrevented) return;
			const usedByPage = performance.now() - leftByEscapeAt.current <= SAME_ESCAPE_MS;
			if (!usedByPage && (managed || !onRef.current)) return;
			if (Array.from(document.querySelectorAll("[role='menu'][data-state='open']")).some((menu) => menu.getClientRects().length > 0)) return;
			event.preventDefault();
			event.stopImmediatePropagation();
		};
		window.addEventListener("message", onMessage);
		window.addEventListener("keydown", onKeyDown, true);
		return () => {
			window.removeEventListener("message", onMessage);
			window.removeEventListener("keydown", onKeyDown, true);
		};
	}, [applyChanges, applyFill, discardUnsaved, frame, managed, setTyping, stepHistory]);

	// The same keys with focus outside the page: on the button that turned editing on, or nowhere after a reload.
	useEffect(() => {
		if (!on || managed) return;
		const onKeyDown = (event: KeyboardEvent) => {
			const from = event.target;
			if (event.defaultPrevented || from === frameRef.current) return;
			if (from instanceof Element && from.closest("input,textarea,[contenteditable],[role='menu'],[role='dialog']")?.contains(wrapperRef.current) === false) return;
			const history = (event.metaKey || event.ctrlKey) && !event.altKey && /^[zy]$/i.test(event.key);
			if (!history && event.key !== "Escape") return;
			event.preventDefault();
			event.stopImmediatePropagation();
			if (history) stepHistory(event.shiftKey || /y/i.test(event.key));
			else setWanted(false);
		};
		window.addEventListener("keydown", onKeyDown, true);
		return () => window.removeEventListener("keydown", onKeyDown, true);
	}, [managed, on, stepHistory]);

	const label = t(on ? "artifacts.editText.off" : "artifacts.editText.on");
	return (
		<div className="contents" ref={wrapperRef}>
			{children}
			{enabled && !managed && toolbarHost ? createPortal(
				<Tooltip>
					<TooltipTrigger asChild>
						<Button aria-label={label} aria-pressed={on} onClick={() => setEditing(!on)} size="icon-sm" type="button" variant="quiet">
							<Pencil aria-hidden="true" className="size-icon-sm" />
						</Button>
					</TooltipTrigger>
					<TooltipContent side="bottom">{label}</TooltipContent>
				</Tooltip>,
				toolbarHost,
			) : null}
		</div>
	);
}
