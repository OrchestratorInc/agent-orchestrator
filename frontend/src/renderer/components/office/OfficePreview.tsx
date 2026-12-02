import { Component, lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { FilesSource } from "../../hooks/useSessionWorkspaceFiles";
import { AoError } from "../../../../../packages/shared/telemetry/ao-error";
import { artifactContentUrl } from "../../lib/artifact-content-url";
import { aoBridge } from "../../lib/bridge";
import { MAX_OFFICE_BYTES, type OfficeKind } from "../../lib/office-files";
import { checkOfficeZip, OfficeTooLargeError } from "../../lib/office-zip";
import { PanelMessage, RetryButton } from "../WorkspaceDiffView";

const DocxView = lazy(() => import("./DocxView").then((module) => ({ default: module.DocxView })));
const PptxView = lazy(() => import("./PptxView").then((module) => ({ default: module.PptxView })));
const XlsxView = lazy(() => import("./XlsxView").then((module) => ({ default: module.XlsxView })));

type State =
	| { status: "loading" }
	| { status: "ready"; bytes: Uint8Array }
	/** The bytes could not be read: worth another try. */
	| { status: "unreachable" }
	| { status: "tooLarge" }
	/** Read, but not a file the viewer can draw. */
	| { status: "unsupported" };

/** A fault while drawing an untrusted file ends in the file card, never in the app's own error page. */
class ViewBoundary extends Component<{ children: ReactNode; onError: (error: unknown) => void }, { failed: boolean }> {
	state = { failed: false };
	static getDerivedStateFromError() {
		return { failed: true };
	}
	componentDidCatch(error: unknown) {
		this.props.onError(error);
	}
	render() {
		return this.state.failed ? null : this.props.children;
	}
}

async function readBytes(src: string, signal: AbortSignal): Promise<Uint8Array> {
	const response = await fetch(src, { signal });
	if (!response.ok) throw new AoError("OFFICE_READ_ERROR", `HTTP ${response.status}`);
	if (Number(response.headers.get("content-length")) > MAX_OFFICE_BYTES) {
		void response.body?.cancel();
		throw new OfficeTooLargeError();
	}
	return new Uint8Array(await response.arrayBuffer());
}

/**
 * A Word, Excel or PowerPoint artifact, read only. Nothing in the file runs or
 * reaches the network, and a file that would unpack to far more than it weighs
 * is refused before it is unpacked. `fallback` shows for a file that cannot be
 * drawn: damaged, password protected, or not what its name says.
 */
export function OfficePreview({ fallback, kind, path, sessionId, size, source, version }: {
	fallback: ReactNode;
	kind: OfficeKind;
	path: string;
	sessionId: string;
	/** The file's size, when its listing said. */
	size: number;
	source: Extract<FilesSource, { kind: "artifact" }>;
	version: number | string;
}) {
	const { t } = useTranslation();
	const scrollRef = useRef<HTMLDivElement>(null);
	const [state, setState] = useState<State>({ status: "loading" });
	const [shown, setShown] = useState(false);
	const [attempt, setAttempt] = useState(0);
	const cloud = source.cloud === true;
	const rawUrl = artifactContentUrl(sessionId, path, source.rawUrl, source.savedVersion);
	// A cloud file's URL already carries its version.
	const src = rawUrl && !cloud ? `${rawUrl}${rawUrl.includes("?") ? "&" : "?"}v=${encodeURIComponent(version)}` : rawUrl;
	// A cloud link may have expired: a fresh one is taken once, which changes src.
	const refreshLink = useRef(source.onAccessRefused);
	refreshLink.current = source.onAccessRefused;
	const refreshedFor = useRef<string | null>(null);

	useEffect(() => {
		const abort = new AbortController();
		setState({ status: "loading" });
		setShown(false);
		void (async () => {
			if (size > MAX_OFFICE_BYTES) throw new OfficeTooLargeError();
			if (!src) throw new AoError("OFFICE_READ_ERROR", "No file URL");
			const bytes = cloud ? await aoBridge.cloudArtifact.fetch(src) : await readBytes(src, abort.signal);
			if (abort.signal.aborted) return;
			if (bytes.byteLength > MAX_OFFICE_BYTES) throw new OfficeTooLargeError();
			try {
				await checkOfficeZip(bytes);
			} catch (error) {
				if (error instanceof OfficeTooLargeError) throw error;
				if (!abort.signal.aborted) setState({ status: "unsupported" });
				return;
			}
			if (!abort.signal.aborted) setState({ status: "ready", bytes });
		})().catch((error: unknown) => {
			if (abort.signal.aborted) return;
			if (error instanceof OfficeTooLargeError) {
				setState({ status: "tooLarge" });
				return;
			}
			setState({ status: "unreachable" });
			if (cloud && refreshLink.current && refreshedFor.current !== path) {
				refreshedFor.current = path;
				refreshLink.current();
			}
		});
		return () => abort.abort();
	}, [attempt, cloud, path, size, src]);

	const onShown = useCallback(() => setShown(true), []);
	const onError = useCallback((error: unknown) => {
		console.warn("Office preview failed", error);
		setState({ status: "unsupported" });
	}, []);

	if (state.status === "unsupported") return fallback;
	if (state.status === "tooLarge") return <PanelMessage>{t("files.office.tooLarge")}</PanelMessage>;
	if (state.status === "unreachable") return <PanelMessage action={<RetryButton onClick={() => setAttempt((value) => value + 1)} />}>{t("files.error.loadFile")}</PanelMessage>;
	const loading = <PanelMessage>{t("files.loading")}</PanelMessage>;
	if (state.status === "loading") return loading;
	const view = { bytes: state.bytes, onError, onShown, path };
	return (
		<div className="relative min-h-0 min-w-0 flex-1 bg-surface">
			{shown ? null : <div className="absolute inset-0 z-20 bg-surface">{loading}</div>}
			<ViewBoundary onError={onError}>
				<Suspense fallback={null}>
					{kind === "xlsx" ? <XlsxView {...view} /> : (
						<div className="board-scrollbar h-full overflow-auto overscroll-contain p-3" data-artifact-scroll="" ref={scrollRef}>
							{kind === "docx" ? <DocxView {...view} /> : <PptxView {...view} scrollRef={scrollRef} />}
						</div>
					)}
				</Suspense>
			</ViewBoundary>
		</div>
	);
}
