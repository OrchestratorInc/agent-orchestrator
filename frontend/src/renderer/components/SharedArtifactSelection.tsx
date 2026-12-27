import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import type { CloudCpArtifactSelection } from "../lib/cloud-cp";
import type { SharedPerson } from "../lib/person-color";
import { useArtifactOverlay } from "./artifact-comments/artifact-overlay";
import { quoteIndex, type QuoteIndex } from "./artifact-comments/LocalArtifactComments";
import { frameScale, useFrameIn } from "./artifact-comments/LocalArtifactPageComments";
import { resolveColor } from "./artifact-comments/useCommentBridge";

const REPORT_MS = 150;
const MAX_QUOTE_CHARS = 1_200;
const FLAG_HEIGHT = 18;

/** What the people in a shared session have selected in its artifacts. Null in a session nobody else is in. */
export interface SharedSelections {
	people: readonly SharedPerson[];
	/** This person's own colour. */
	own: string;
	publish: (selection: CloudCpArtifactSelection | undefined) => void;
}
export const SharedSelectionsContext = createContext<SharedSelections | null>(null);

type Selected = Pick<CloudCpArtifactSelection, "quote" | "occurrence">;
type FlagPlace = { person: SharedPerson; left: number; top: number };

function matchStarts(index: QuoteIndex, quote: string): { starts: number[]; length: number } {
	const wanted = quote.replace(/\s+/g, "");
	const starts: number[] = [];
	if (wanted) for (let at = index.text.indexOf(wanted); at >= 0; at = index.text.indexOf(wanted, at + 1)) starts.push(at);
	return { starts, length: wanted.length };
}

/** The text selected in `container` and which match of it that is, as others find it again (selectedRange). */
export function selectedIn(container: HTMLElement): Selected | undefined {
	const selection = window.getSelection();
	if (!selection || selection.isCollapsed || selection.rangeCount === 0) return undefined;
	const range = selection.getRangeAt(0);
	if (!container.contains(range.commonAncestorContainer)) return undefined;
	const quote = selection.toString().replace(/\s+/g, " ").trim().slice(0, MAX_QUOTE_CHARS).trim();
	if (!quote) return undefined;
	const index = quoteIndex(container);
	const occurrence = matchStarts(index, quote).starts.findIndex((start) => range.comparePoint(index.at[start]!.node, index.at[start]!.offset) === 0);
	return occurrence < 0 ? undefined : { quote, occurrence };
}

export function selectedRange(container: HTMLElement, { quote, occurrence }: Selected): Range | undefined {
	const index = quoteIndex(container);
	const { starts, length } = matchStarts(index, quote);
	const start = starts[occurrence];
	if (start === undefined) return undefined;
	const last = index.at[start + length - 1]!;
	const range = document.createRange();
	range.setStart(index.at[start]!.node, index.at[start]!.offset);
	range.setEnd(last.node, last.offset + 1);
	return range;
}

function usePublished(shared: SharedSelections | null, path: string) {
	const publish = shared?.publish;
	const last = useRef<string>(undefined);
	useEffect(() => () => {
		if (last.current) publish?.(undefined);
		last.current = undefined;
	}, [path, publish]);
	return (selected: Selected | undefined) => {
		const key = selected && JSON.stringify(selected);
		if (key === last.current) return;
		last.current = key;
		publish?.(selected && { path, ...selected });
	};
}

const highlights = () => (globalThis as unknown as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights;

/** In a rendered document of a shared session: shares what this person selects, and shows what the others do in their colours. */
export function SharedDocumentSelections({ containerRef, path }: { containerRef: RefObject<HTMLElement | null>; path: string }) {
	const shared = useContext(SharedSelectionsContext);
	const on = Boolean(shared);
	const report = useRef<(selected: Selected | undefined) => void>(undefined);
	report.current = usePublished(shared, path);
	useEffect(() => {
		if (!on) return;
		let timer: number | undefined;
		const onChange = () => {
			timer ??= window.setTimeout(() => {
				timer = undefined;
				if (containerRef.current) report.current?.(selectedIn(containerRef.current));
			}, REPORT_MS);
		};
		onChange();
		document.addEventListener("selectionchange", onChange);
		return () => {
			document.removeEventListener("selectionchange", onChange);
			window.clearTimeout(timer);
		};
	}, [containerRef, on, path]);

	const people = useSelecting(shared, path);
	const [flags, setFlags] = useState<FlagPlace[]>([]);
	useLayoutEffect(() => {
		const container = containerRef.current;
		if (!container || people.length === 0) {
			setFlags([]);
			return;
		}
		const names = people.map((_, index) => `ao-person-${index}`);
		let found: { person: SharedPerson; range: Range }[] = [];
		const place = () => {
			const view = container.getBoundingClientRect();
			setFlags(found.flatMap(({ person, range }) => {
				const line = range.getClientRects()[0];
				return line && line.top >= view.top && line.top <= view.bottom ? [{ person, left: line.left, top: line.top }] : [];
			}));
		};
		const draw = () => {
			found = people.flatMap((person) => {
				const range = selectedRange(container, person.selection!);
				return range ? [{ person, range }] : [];
			});
			const Highlight = (globalThis as unknown as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
			for (const name of names) highlights()?.delete(name);
			if (Highlight) for (const { person, range } of found) highlights()?.set(names[people.indexOf(person)]!, new Highlight(range));
			place();
		};
		draw();
		const observer = new MutationObserver(draw);
		observer.observe(container, { childList: true, subtree: true, characterData: true });
		document.addEventListener("scroll", place, true);
		window.addEventListener("resize", place);
		return () => {
			observer.disconnect();
			document.removeEventListener("scroll", place, true);
			window.removeEventListener("resize", place);
			for (const name of names) highlights()?.delete(name);
		};
	}, [containerRef, people]);

	if (!shared) return null;
	return (
		<>
			{/* oxlint-disable-next-line shadcn/no-inline-styles -- one ::highlight rule per person, in their colour */}
			<style>{`[data-artifact-selection-scope] ::selection{background-color:${tint(shared.own)}}${people.map((person, index) => `[data-artifact-selection-scope] ::highlight(ao-person-${index}){background-color:${tint(person.color)}}`).join("")}`}</style>
			<SelectionFlags flags={flags} />
		</>
	);
}

/** The same in a framed Cloud page, through the script the control plane serves in it. The page is told colours and quotes, never names. */
export function SharedPageSelections({ path, wrapperRef }: { path: string; wrapperRef: RefObject<HTMLElement | null> }) {
	const shared = useContext(SharedSelectionsContext);
	const frame = useFrameIn(wrapperRef);
	const report = useRef<(selected: Selected | undefined) => void>(undefined);
	report.current = usePublished(shared, path);
	const people = useSelecting(shared, path);
	const own = shared?.own;
	const [rects, setRects] = useState<ReadonlyMap<string, { x: number; y: number }>>(new Map());
	const state = useMemo(() => own === undefined ? { on: false } : {
		on: true, own: resolveColor(own),
		others: people.map((person, index) => ({ id: String(index), color: resolveColor(person.color), quote: person.selection!.quote, occurrence: person.selection!.occurrence })),
	}, [own, people]);
	const on = state.on;
	useEffect(() => {
		if (!frame || !on) return;
		const post = () => frame.contentWindow?.postMessage({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { selections: state } }, "*");
		post();
		frame.addEventListener("load", post);
		return () => frame.removeEventListener("load", post);
	}, [frame, on, state]);
	useEffect(() => {
		if (!frame || !on) return;
		const onMessage = (event: MessageEvent) => {
			if (event.source !== frame.contentWindow) return;
			const message = event.data as { jsonrpc?: unknown; method?: unknown; params?: Record<string, unknown> } | null;
			if (!message || typeof message !== "object" || message.jsonrpc !== "2.0") return;
			const params = message.params ?? {};
			if (message.method === "ao/selection") {
				const { quote, occurrence } = params;
				report.current?.(typeof quote === "string" && quote !== "" && quote.length <= MAX_QUOTE_CHARS && Number.isInteger(occurrence) && Number(occurrence) >= 0 ? { quote, occurrence: Number(occurrence) } : undefined);
			} else if (message.method === "ao/selectionRects" && Array.isArray(params.rects)) {
				setRects(new Map(params.rects.flatMap((entry: unknown) => {
					const { id, rect } = (entry ?? {}) as { id?: unknown; rect?: { x?: unknown; y?: unknown } };
					return typeof id === "string" && Number.isFinite(rect?.x) && Number.isFinite(rect?.y) ? [[id, { x: Number(rect!.x), y: Number(rect!.y) }] as const] : [];
				})));
			}
		};
		window.addEventListener("message", onMessage);
		return () => {
			window.removeEventListener("message", onMessage);
			setRects(new Map());
			frame.contentWindow?.postMessage({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { selections: { on: false } } }, "*");
		};
	}, [frame, on]);
	const [flags, setFlags] = useState<FlagPlace[]>([]);
	useLayoutEffect(() => {
		if (!frame) return;
		const place = () => {
			const at = frame.getBoundingClientRect();
			const scale = frameScale(frame, at);
			setFlags(people.flatMap((person, index) => {
				const rect = rects.get(String(index));
				if (!rect) return [];
				const left = at.left + rect.x * scale;
				const top = at.top + rect.y * scale;
				return left >= at.left && left <= at.right && top >= at.top && top <= at.bottom ? [{ person, left, top }] : [];
			}));
		};
		place();
		window.addEventListener("resize", place);
		return () => window.removeEventListener("resize", place);
	}, [frame, people, rects]);
	return <SelectionFlags flags={flags} />;
}

const NOBODY: readonly SharedPerson[] = [];

/** Whoever has text selected in this file, kept the same until that changes. */
function useSelecting(shared: SharedSelections | null, path: string): readonly SharedPerson[] {
	const selecting = shared?.people.filter((person) => person.selection?.path === path) ?? NOBODY;
	const key = JSON.stringify(selecting.map(({ userId, name, color, selection }) => [userId, name, color, selection]));
	// eslint-disable-next-line react-hooks/exhaustive-deps
	return useMemo(() => selecting, [key]);
}

function tint(color: string): string {
	return `color-mix(in srgb, ${color} 38%, transparent)`;
}

function SelectionFlags({ flags }: { flags: readonly FlagPlace[] }) {
	const overlay = useArtifactOverlay();
	if (flags.length === 0) return null;
	const origin = overlay.origin();
	return createPortal(
		flags.map(({ person, left, top }) => (
			<span
				aria-hidden="true"
				className="pointer-events-none fixed top-(--flag-top) left-(--flag-left) z-overlay inline-flex h-(--flag-height) max-w-40 items-center truncate rounded-sm rounded-bl-none bg-(--person-color) px-1.5 text-caption font-medium text-(color:--account-badge-foreground)"
				data-artifact-comment-ui=""
				data-selection-flag={person.userId}
				key={person.userId}
				style={{ "--person-color": person.color, "--flag-height": `${FLAG_HEIGHT}px`, "--flag-left": `${left - origin.x}px`, "--flag-top": `${Math.max(0, top - origin.y - FLAG_HEIGHT)}px` } as CSSProperties}
			>
				{person.name}
			</span>
		)),
		overlay.container,
	);
}
