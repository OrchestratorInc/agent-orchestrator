import { Pencil } from "@/components/app-icons";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { fetchArtifactSource, updateSessionArtifactFile, type ArtifactSource } from "../hooks/useSessionWorkspaceFiles";
import { workspaceQueryKeyForHost } from "../hooks/useWorkspaceQuery";
import { SAME_ESCAPE_MS } from "../lib/artifact-escape";
import { applyArtifactTextChanges, type ArtifactTextChange } from "../lib/artifact-text-edits";
import { useArtifactCommentsStore } from "../stores/artifact-comments-store";
import { useUiStore } from "../stores/ui-store";
import { useFrameIn } from "./artifact-comments/LocalArtifactPageComments";
import { noteBridgeTheme } from "./artifact-comments/useCommentBridge";
import { Button } from "./ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";

const MAX_CHANGES = 2000;
const MAX_UNDO = 20;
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

function isStale(error: unknown): boolean {
	const failure = error as { cause?: { code?: string }; code?: string } | null;
	return (failure?.code ?? failure?.cause?.code) === "ARTIFACT_FILE_STALE";
}

/**
 * Editing a local HTML artifact's text on its page: with the header's Edit text
 * button on, a click on text edits it there (text_edit.js), and each finished
 * edit is written into the page's source and saved. The page is not reloaded
 * for what was typed on it, only for what changed elsewhere.
 */
export function ArtifactPageTextEditor({ children, enabled, path, rawUrl, revision, sessionId, toolbarHost }: {
	/** The page, shown at the given revision. */
	children: (revision: string) => ReactNode;
	enabled: boolean;
	path: string;
	rawUrl?: string;
	revision: string;
	sessionId: string;
	toolbarHost: HTMLElement | null;
}) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const wrapperRef = useRef<HTMLDivElement>(null);
	const frame = useFrameIn(wrapperRef);
	const frameRef = useRef(frame);
	frameRef.current = frame;
	const [wanted, setWanted] = useState(false);
	const on = wanted && enabled;
	const [typing, setTyping] = useState(false);
	// Once editing was on, the file's revision the page shows: one it made itself is not a new one.
	const [held, setHeld] = useState<string | null>(null);
	const [reloads, setReloads] = useState(0);
	const target = `${held ?? revision}${reloads ? `#${reloads}` : ""}`;
	const [shown, setShown] = useState(target);
	// A reload would drop what is being typed: it waits for that edit to finish.
	if (!typing && shown !== target) setShown(target);

	// The fingerprint of the content the page shows.
	const seen = useRef<string | null>(null);
	// The fingerprint the next shown page will have, while the page shown is out of date.
	const nextSeen = useRef<string | null>(null);
	const generation = useRef(0);
	useLayoutEffect(() => {
		generation.current += 1;
		if (nextSeen.current === null) return;
		seen.current = nextSeen.current;
		nextSeen.current = null;
	}, [shown]);
	const past = useRef<string[]>([]);
	const future = useRef<string[]>([]);
	const work = useRef<Promise<void>>(Promise.resolve());
	const enqueue = useCallback((step: () => Promise<void>) => {
		work.current = work.current.then(step).catch((error: unknown) => {
			useUiStore.getState().showGlobalToast(t("artifacts.editText.failed"), error instanceof Error ? error.message : undefined, "error");
		});
	}, [t]);
	const read = useCallback(() => fetchArtifactSource(sessionId, path, rawUrl, t("files.error.loadArtifact")), [path, rawUrl, sessionId, t]);
	const write = useCallback(async (source: ArtifactSource, content: string) => {
		const saved = await updateSessionArtifactFile({ content, expectedFileFingerprint: source.fingerprint, path, sessionId });
		seen.current = saved.fileFingerprint;
		void queryClient.invalidateQueries({ queryKey: ["session-artifact-file", rawUrl ?? "", sessionId, path] });
		void queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost() });
	}, [path, queryClient, rawUrl, sessionId]);

	const setEditing = useCallback((next: boolean) => {
		setWanted(next);
		if (!next) return;
		useArtifactCommentsStore.getState().setPicking(null);
		setHeld((current) => current ?? revision);
		enqueue(async () => {
			seen.current ??= (await read()).fingerprint;
		});
	}, [enqueue, read, revision]);
	const commenting = useArtifactCommentsStore((state) => state.pickingFor !== null);
	useEffect(() => {
		if (commenting) setWanted(false);
	}, [commenting]);

	useEffect(() => {
		if (held === null || held === revision) return;
		let current = true;
		enqueue(async () => {
			const { fingerprint } = await read();
			if (!current || fingerprint === (nextSeen.current ?? seen.current)) return;
			nextSeen.current = fingerprint;
			past.current = [];
			future.current = [];
			setHeld(revision);
		});
		return () => { current = false; };
	}, [enqueue, held, read, revision]);

	const applyChanges = useCallback((page: HTMLIFrameElement, id: unknown, changes: ArtifactTextChange[], from: number) => {
		const revert = () => page.contentWindow?.postMessage({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { textEdit: { revert: id } } }, "*");
		const refuse = () => {
			revert();
			useUiStore.getState().showGlobalToast(t("artifacts.editText.failed"), t("artifacts.editText.changedDetail"), "error");
		};
		const attempt = async (retry: boolean): Promise<void> => {
			if (from !== generation.current || nextSeen.current !== null) return refuse();
			const source = await read();
			if (from !== generation.current || nextSeen.current !== null) return refuse();
			if (source.fingerprint !== seen.current) {
				nextSeen.current = source.fingerprint;
				past.current = [];
				future.current = [];
				setReloads((count) => count + 1);
				return refuse();
			}
			const content = applyArtifactTextChanges(source.content, changes);
			if (content === null) {
				revert();
				useUiStore.getState().showGlobalToast(t("artifacts.editText.unavailable"), t("artifacts.editText.unavailableDetail"), "error");
				return;
			}
			try {
				await write(source, content);
			} catch (error) {
				if (retry && isStale(error)) return attempt(false);
				throw error;
			}
			past.current = [...past.current, source.content].slice(-MAX_UNDO);
			future.current = [];
			if (frameRef.current !== page) setReloads((count) => count + 1);
		};
		enqueue(() => attempt(true).catch((error: unknown) => {
			revert();
			throw error;
		}));
	}, [enqueue, read, t, write]);

	const stepHistory = useCallback((redo: boolean) => enqueue(async () => {
		const [from, to] = redo ? [future, past] as const : [past, future] as const;
		const content = from.current.at(-1);
		if (content === undefined) return;
		const source = await read();
		if (source.fingerprint !== seen.current) {
			useUiStore.getState().showGlobalToast(t("artifacts.editText.undoUnavailable"), undefined, "error");
			return;
		}
		await write(source, content);
		from.current = from.current.slice(0, -1);
		to.current = [...to.current, source.content];
		setReloads((count) => count + 1);
	}), [enqueue, read, t, write]);

	const onRef = useRef(on);
	const offAt = useRef(Number.NEGATIVE_INFINITY);
	useEffect(() => {
		if (onRef.current && !on) offAt.current = performance.now();
		onRef.current = on;
		if (!on) setTyping(false);
	}, [on]);
	useEffect(() => setTyping(false), [frame]);

	useEffect(() => {
		if (!frame || !on) return;
		const post = (textEdit: object) => frame.contentWindow?.postMessage({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { textEdit } }, "*");
		const start = () => post({ on: true, accent: noteBridgeTheme().accent });
		start();
		frame.addEventListener("load", start);
		return () => {
			frame.removeEventListener("load", start);
			post({ on: false });
		};
	}, [frame, on]);

	const leftByEscapeAt = useRef(Number.NEGATIVE_INFINITY);
	useEffect(() => {
		if (!frame) return;
		const onMessage = (event: MessageEvent) => {
			if (event.source !== frame.contentWindow || !event.data || typeof event.data !== "object") return;
			const { jsonrpc, method, params } = event.data as Record<string, unknown>;
			if (jsonrpc !== "2.0" || typeof method !== "string" || !params || typeof params !== "object") return;
			const values = params as Record<string, unknown>;
			if (method === "ao/textEdit") {
				const changes = readChanges(values);
				if (changes && (onRef.current || performance.now() - offAt.current < LAST_REPORT_MS)) applyChanges(frame, values.id, changes, generation.current);
			} else if (!onRef.current) return;
			else if (method === "ao/textEditTyping") setTyping(values.active === true);
			else if (method === "ao/textEditHistory") stepHistory(values.redo === true);
			else if (method === "ao/textEditEscape") {
				leftByEscapeAt.current = performance.now();
				setWanted(false);
			}
		};
		// The page itself handles Escape while editing; main's report of the same press must not close the viewer.
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.target !== frame || event.defaultPrevented) return;
			if (!onRef.current && performance.now() - leftByEscapeAt.current > SAME_ESCAPE_MS) return;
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
	}, [applyChanges, frame, stepHistory]);

	// The same keys with focus outside the page: on the button that turned editing on, or nowhere after a reload.
	useEffect(() => {
		if (!on) return;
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
	}, [on, stepHistory]);

	const label = t(on ? "artifacts.editText.off" : "artifacts.editText.on");
	return (
		<div className="contents" ref={wrapperRef}>
			{children(shown)}
			{enabled && toolbarHost ? createPortal(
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
