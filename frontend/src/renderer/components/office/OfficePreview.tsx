import { Component, lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { readBoundedResponseBytes, type FilesSource } from "../../hooks/useSessionWorkspaceFiles";
import { AoError } from "../../../../../packages/shared/telemetry/ao-error";
import { artifactContentUrl } from "../../lib/artifact-content-url";
import { aoBridge } from "../../lib/bridge";
import { OfficeChunkError, loadChunk } from "../../lib/office-chunk";
import { MAX_OFFICE_BYTES, type OfficeKind } from "../../lib/office-files";
import { checkOfficeZip, OFFICE_ZIP_LIMITS, OfficeTooLargeError, withoutPictures } from "../../lib/office-zip";
import { captureRendererException } from "../../lib/telemetry";
import { LazyChunkErrorPanel } from "../LazyChunkBoundary";
import { PanelMessage, RetryButton } from "../WorkspaceDiffView";

const DocxView = lazy(() => loadChunk(() => import("./DocxView")).then((module) => ({ default: module.DocxView })));
const PptxView = lazy(() => loadChunk(() => import("./PptxView")).then((module) => ({ default: module.PptxView })));
const XlsxView = lazy(() => loadChunk(() => import("./XlsxView")).then((module) => ({ default: module.XlsxView })));

type State =
	| { status: "loading" }
	| { status: "ready"; bytes: Uint8Array }
	/** The bytes could not be read: worth another try. */
	| { status: "unreachable" }
	| { status: "tooLarge" }
	/** Read, but not a file the viewer can draw. */
	| { status: "unsupported" }
	/** The viewer itself did not load. */
	| { status: "chunkFailed" };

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
	const { bytes, truncated } = await readBoundedResponseBytes(response, MAX_OFFICE_BYTES);
	if (truncated) throw new OfficeTooLargeError();
	return bytes;
}

async function fetchCloudBytes(src: string): Promise<Uint8Array> {
	try {
		return await aoBridge.cloudArtifact.fetch(src, MAX_OFFICE_BYTES);
	} catch (error) {
		// The message crosses from the main process inside Electron's own words.
		if (error instanceof Error && error.message.includes("Artifact is too large")) throw new OfficeTooLargeError();
		throw error;
	}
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
			let bytes = cloud ? await fetchCloudBytes(src) : await readBytes(src, abort.signal);
			if (abort.signal.aborted) return;
			if (bytes.byteLength > MAX_OFFICE_BYTES) throw new OfficeTooLargeError();
			let oversized: string[];
			try {
				oversized = await checkOfficeZip(bytes, OFFICE_ZIP_LIMITS[kind]);
			} catch (error) {
				if (error instanceof OfficeTooLargeError) throw error;
				if (!abort.signal.aborted) setState({ status: "unsupported" });
				return;
			}
			// Excel's pictures are not drawn.
			if (oversized.length > 0 && kind !== "xlsx") bytes = await withoutPictures(bytes, oversized);
			if (abort.signal.aborted) return;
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
	}, [attempt, cloud, kind, path, size, src]);

	const retry = () => {
		refreshedFor.current = null;
		setAttempt((value) => value + 1);
	};
	const onShown = useCallback(() => setShown(true), []);
	const onError = useCallback((error: unknown) => {
		if (error instanceof OfficeTooLargeError) {
			setState({ status: "tooLarge" });
		} else if (error instanceof OfficeChunkError) {
			void captureRendererException(error, { source: "react-error-boundary", operation: "lazy_chunk" });
			setState({ status: "chunkFailed" });
		} else {
			console.warn("Office preview failed", error);
			setState({ status: "unsupported" });
		}
	}, []);

	if (state.status === "unsupported") return fallback;
	if (state.status === "chunkFailed") return <LazyChunkErrorPanel />;
	if (state.status === "tooLarge") return <PanelMessage>{t("files.office.tooLarge")}</PanelMessage>;
	if (state.status === "unreachable") return <PanelMessage action={<RetryButton onClick={retry} />}>{t("files.error.loadFile")}</PanelMessage>;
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
