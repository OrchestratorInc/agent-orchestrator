import { Component, lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { readBoundedResponseBytes, type FilesSource } from "../../hooks/useSessionWorkspaceFiles";
import { AoError } from "../../../../../packages/shared/telemetry/ao-error";
import { artifactContentUrl } from "../../lib/artifact-content-url";
import { aoBridge } from "../../lib/bridge";
import { OfficeChunkError, loadChunk } from "../../lib/office-chunk";
import { MAX_OFFICE_BYTES, type OfficeKind } from "../../lib/office-files";
import { checkOfficeZip, OFFICE_ZIP_LIMITS, OfficeTooLargeError, prepareOffice } from "../../lib/office-zip";
import { captureRendererException } from "../../lib/telemetry";
import { LazyChunkErrorPanel } from "../LazyChunkBoundary";
import { OpenInDefaultAppButton } from "../ReadOnlyFileView";
import { PanelMessage, RetryButton } from "../WorkspaceDiffView";

const DocxView = lazy(() => loadChunk(() => import("./DocxView")).then((module) => ({ default: module.DocxView })));
const PptxView = lazy(() => loadChunk(() => import("./PptxView")).then((module) => ({ default: module.PptxView })));
const XlsxView = lazy(() => loadChunk(() => import("./XlsxView")).then((module) => ({ default: module.XlsxView })));

type State =
	| { status: "loading" }
	/** `cut`: a long Word document shows its start. */
	| { status: "ready"; bytes: Uint8Array; cut: boolean }
	/** The bytes could not be read: worth another try. */
	| { status: "unreachable" }
	| { status: "tooLarge" }
	/** Read, but not a file the viewer can draw. */
	| { status: "unsupported" }
	/** The viewer itself did not load. */
	| { status: "chunkFailed" };

/** A fault while drawing an untrusted file ends in the file card, never in the app's own error page. */
class ViewBoundary extends Component<{ children: ReactNode; onError: (error: unknown) => void }, { failed: boolean }> {
	override state = { failed: false };
	static getDerivedStateFromError() {
		return { failed: true };
	}
	override componentDidCatch(error: unknown) {
		this.props.onError(error);
	}
	override render() {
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
export function OfficePreview({ fallback, kind, local, path, sessionId, size, source, version }: {
	fallback: ReactNode;
	kind: OfficeKind;
	/** The file is on this computer, so it can open in the system's own app. */
	local: boolean;
	path: string;
	sessionId: string;
	/** The file's size, when its listing said. */
	size: number;
	/** An artifact, or any file at a URL read as it is, such as a chat attachment. */
	source: Extract<FilesSource, { kind: "artifact" }> | { kind: "url"; url: string };
	version: number | string;
}) {
	const { t } = useTranslation();
	const scrollRef = useRef<HTMLDivElement>(null);
	const [state, setState] = useState<State>({ status: "loading" });
	const [shown, setShown] = useState(false);
	const [attempt, setAttempt] = useState(0);
	const artifact = source.kind === "artifact" ? source : undefined;
	const cloud = artifact?.cloud === true;
	const rawUrl = artifact && artifactContentUrl(sessionId, path, artifact.rawUrl, artifact.savedVersion);
	// A cloud file's URL already carries its version.
	const src = source.kind === "url" ? source.url : rawUrl && !cloud ? `${rawUrl}${rawUrl.includes("?") ? "&" : "?"}v=${encodeURIComponent(version)}` : rawUrl;
	// A cloud link may have expired: a fresh one is taken once, which changes src.
	const refreshLink = useRef(artifact?.onAccessRefused);
	refreshLink.current = artifact?.onAccessRefused;
	const refreshedFor = useRef<string | null>(null);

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

	useEffect(() => {
		const abort = new AbortController();
		setState({ status: "loading" });
		setShown(false);
		void (async () => {
			if (size > MAX_OFFICE_BYTES) throw new OfficeTooLargeError();
			if (!src) throw new AoError("OFFICE_READ_ERROR", "No file URL");
			const bytes = cloud ? await fetchCloudBytes(src) : await readBytes(src, abort.signal);
			if (abort.signal.aborted) return;
			if (bytes.byteLength > MAX_OFFICE_BYTES) throw new OfficeTooLargeError();
			// The bytes are read: a fault from here on is the file's, not the connection's.
			let prepared;
			try {
				prepared = await prepareOffice(bytes, kind, await checkOfficeZip(bytes, OFFICE_ZIP_LIMITS[kind], abort.signal));
			} catch (error) {
				if (error instanceof OfficeTooLargeError) throw error;
				if (!abort.signal.aborted) onError(error);
				return;
			}
			if (abort.signal.aborted) return;
			setState({ status: "ready", ...prepared });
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
	}, [attempt, cloud, kind, onError, path, size, src]);

	const retry = () => {
		refreshedFor.current = null;
		setAttempt((value) => value + 1);
	};

	if (state.status === "unsupported") return fallback;
	if (state.status === "chunkFailed") return <LazyChunkErrorPanel />;
	const openInApp = local ? <OpenInDefaultAppButton path={path} sessionId={sessionId} /> : undefined;
	if (state.status === "tooLarge") return <PanelMessage action={openInApp}>{t("files.office.tooLarge")}</PanelMessage>;
	if (state.status === "unreachable") return <PanelMessage action={<RetryButton onClick={retry} />}>{t("files.error.loadFile")}</PanelMessage>;
	const loading = <PanelMessage>{t("files.loading")}</PanelMessage>;
	if (state.status === "loading") return loading;
	const view = { bytes: state.bytes, onError, onShown, path };
	return (
		<div className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-surface">
			{shown ? null : <div className="absolute inset-0 z-20 bg-surface">{loading}</div>}
			{state.cut ? (
				<div className="flex shrink-0 items-center justify-between gap-3 border-b border-border px-3 py-1.5">
					<p className="text-caption text-muted-foreground" role="status">{t("files.office.cutDocument")}</p>
					{openInApp}
				</div>
			) : null}
			<div className="relative min-h-0 min-w-0 flex-1">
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
		</div>
	);
}
