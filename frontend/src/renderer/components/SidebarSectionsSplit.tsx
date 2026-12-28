/**
 * The sidebar's Orchestrators and Sessions sections, with the divider between
 * them.
 *
 * Until the divider is dragged, both wrappers are `display: contents`, so the
 * sections stay rows of the sidebar's grid and share its height exactly as
 * they always have. Once dragged, the Orchestrators section takes the
 * chosen height, up to all but Sessions' minimum. Sessions takes the rest. Each
 * scrolls inside its own scroller. The CSS clamp in
 * `styles.css` (`.sidebar-sections-split`) keeps both at least a header and
 * about one row tall when the window shrinks.
 *
 * A drag writes the height straight onto the wrapper once per frame, like the
 * pane split divider, so no row re-renders until it ends and the height is saved.
 */
import {
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
	type KeyboardEvent as ReactKeyboardEvent,
	type PointerEvent as ReactPointerEvent,
	type ReactNode,
	type RefObject,
} from "react";
import { useTranslation } from "react-i18next";
import { useSidebarViewStore } from "../stores/sidebar-view-store";

/**
 * The least either section keeps: its 36px header and about one row. Matches
 * `--sidebar-section-min` in `styles.css`.
 */
export const SIDEBAR_SECTION_MIN_PX = 72;
/** One more section's 36px header below Sessions. Matches `--sidebar-section-extra` in `styles.css`. */
const EXTRA_SECTION_PX = 36;
/** The Orchestrators section's bottom margin (`mb-2`), the gap the divider sits in. */
const SECTION_GAP_PX = 8;
/** One arrow key press: about one row. */
const KEYBOARD_STEP_PX = 24;
const HEIGHT_VAR = "--sidebar-orchestrators-height";

function orchestratorsSection(split: HTMLElement | null) {
	return split?.querySelector<HTMLElement>(":scope > [data-orchestrators-section]") ?? null;
}

/** Shows the saved height, or hands the sections back to the grid when there is none. */
function applySplit(split: HTMLElement, height: number | null) {
	if (height === null) {
		split.removeAttribute("data-split");
		split.style.removeProperty(HEIGHT_VAR);
		return;
	}
	split.setAttribute("data-split", "custom");
	split.style.setProperty(HEIGHT_VAR, `${height}px`);
}

function measureOrchestrators(split: HTMLElement | null) {
	const section = orchestratorsSection(split);
	const container = split?.closest<HTMLElement>(".sidebar-sections-container");
	if (!section || !container) return null;
	const rect = section.getBoundingClientRect();
	const extra = split?.hasAttribute("data-extra-section") ? EXTRA_SECTION_PX : 0;
	const room = container.getBoundingClientRect().height - SECTION_GAP_PX - SIDEBAR_SECTION_MIN_PX - extra;
	return { height: rect.height, max: Math.max(SIDEBAR_SECTION_MIN_PX, room) };
}

function clampHeight(height: number, max: number) {
	return Math.round(Math.min(Math.max(height, SIDEBAR_SECTION_MIN_PX), max));
}

export function SidebarSectionsSplit({ orchestrators, extraSection = false, children }: { orchestrators: ReactNode; extraSection?: boolean; children: ReactNode }) {
	const splitRef = useRef<HTMLDivElement>(null);
	const sessionsOpen = useSidebarViewStore((state) => state.sessionsOpen);
	const enabled = orchestrators != null && sessionsOpen;
	const height = useSidebarViewStore((state) => state.orchestratorsHeight);
	useLayoutEffect(() => {
		const split = splitRef.current;
		if (split) applySplit(split, enabled ? height : null);
	}, [enabled, height]);
	return (
		<div ref={splitRef} className="sidebar-sections-split" data-extra-section={extraSection ? "" : undefined} data-sidebar-sections-split="">
			{orchestrators}
			{enabled ? <SidebarSectionDivider splitRef={splitRef} /> : null}
			<div className="sidebar-sections-split__rest">{children}</div>
		</div>
	);
}

function SidebarSectionDivider({ splitRef }: { splitRef: RefObject<HTMLDivElement | null> }) {
	const { t } = useTranslation();
	const saved = useSidebarViewStore((state) => state.orchestratorsHeight);
	const setHeight = useSidebarViewStore((state) => state.setOrchestratorsHeight);
	const [value, setValue] = useState({ now: saved ?? SIDEBAR_SECTION_MIN_PX, max: saved ?? SIDEBAR_SECTION_MIN_PX });
	const dragRef = useRef<{ startY: number; startHeight: number; max: number; height: number | null; frame: number | null } | null>(null);
	const syncValue = () => {
		const measured = measureOrchestrators(splitRef.current);
		if (measured) setValue({ now: Math.round(measured.height), max: Math.round(measured.max) });
	};
	useEffect(() => () => {
		const drag = dragRef.current;
		if (!drag) return;
		dragRef.current = null;
		if (drag.frame !== null) cancelAnimationFrame(drag.frame);
		document.body.classList.remove("is-resizing-x");
		document.body.style.cursor = "";
	}, []);
	const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
		if (event.button !== 0) return;
		const measured = measureOrchestrators(splitRef.current);
		if (!measured) return;
		event.preventDefault();
		event.currentTarget.setPointerCapture(event.pointerId);
		dragRef.current = { startY: event.clientY, startHeight: measured.height, max: measured.max, height: null, frame: null };
		// Shared with the shell and pane grips: no text selection while dragging,
		// and terminals do their final fit when the class goes away.
		document.body.classList.add("is-resizing-x");
		document.body.style.cursor = "row-resize";
		event.currentTarget.setAttribute("data-dragging", "");
	};
	const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
		const drag = dragRef.current;
		if (!drag) return;
		drag.height = clampHeight(drag.startHeight + event.clientY - drag.startY, drag.max);
		if (drag.frame !== null) return;
		drag.frame = requestAnimationFrame(() => {
			drag.frame = null;
			const split = splitRef.current;
			if (split && drag.height !== null) applySplit(split, drag.height);
		});
	};
	const endDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
		const drag = dragRef.current;
		if (!drag) return;
		dragRef.current = null;
		if (drag.frame !== null) cancelAnimationFrame(drag.frame);
		document.body.classList.remove("is-resizing-x");
		document.body.style.cursor = "";
		event.currentTarget.removeAttribute("data-dragging");
		// A click without a move (or the two halves of a double-click) changes nothing.
		if (drag.height === null) return;
		const split = splitRef.current;
		if (split) applySplit(split, drag.height);
		setHeight(drag.height);
		syncValue();
	};
	const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
		const measured = measureOrchestrators(splitRef.current);
		if (!measured) return;
		const targets: Record<string, number> = {
			ArrowUp: measured.height - KEYBOARD_STEP_PX,
			ArrowDown: measured.height + KEYBOARD_STEP_PX,
			Home: SIDEBAR_SECTION_MIN_PX,
			End: measured.max,
		};
		const next = targets[event.key];
		if (next === undefined) return;
		event.preventDefault();
		const height = clampHeight(next, measured.max);
		setHeight(height);
		setValue({ now: height, max: Math.round(measured.max) });
	};
	return (
		<div
			aria-label={t("shell.resizeSections")}
			aria-orientation="horizontal"
			aria-valuemax={value.max}
			aria-valuemin={SIDEBAR_SECTION_MIN_PX}
			aria-valuenow={value.now}
			className="sidebar-section-divider"
			data-testid="sidebar-section-divider"
			onDoubleClick={() => {
				if (splitRef.current) applySplit(splitRef.current, null);
				setHeight(null);
				syncValue();
			}}
			onFocus={syncValue}
			onKeyDown={onKeyDown}
			onLostPointerCapture={endDrag}
			onPointerCancel={endDrag}
			onPointerDown={onPointerDown}
			onPointerMove={onPointerMove}
			onPointerUp={endDrag}
			role="separator"
			tabIndex={0}
		/>
	);
}
