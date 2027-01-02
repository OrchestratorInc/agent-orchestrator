import { createHash } from "node:crypto";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { FileAnnotationSendBar } from "./WorkspaceDiffView";
import { useQueuedArtifactAnnotation } from "../hooks/useArtifactCommentQueue";
import { useFileAnnotation } from "../hooks/useFileAnnotation";
import { artifactCommentsKey, useArtifactCommentsStore } from "../stores/artifact-comments-store";
import type { ArtifactCommentPlace } from "../../shared/artifact-comment-batch";
import { imageCommentAnchor } from "../../shared/artifact-comments";
import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_TEXT_PREVIEW_BYTES } from "../../../../packages/shared/files/file-formats";
import { aoBridge } from "../lib/bridge";
import { artifactDraft, artifactDraftKeys, keepArtifactDraft, useArtifactDraftsStore } from "../stores/artifact-drafts-store";
import { ArtifactFileView } from "./ArtifactFileView";
import { TooltipProvider } from "./ui/tooltip";

const { postMock, putMock, remotePostMock } = vi.hoisted(() => ({ postMock: vi.fn(), putMock: vi.fn(), remotePostMock: vi.fn() }));

vi.mock("../lib/artifact-file-events", () => ({ subscribeArtifactFileChanges: () => () => undefined }));
vi.mock("../lib/api-client", () => ({
	apiClient: { GET: async () => ({ data: {} }), POST: postMock },
	apiErrorCode: () => undefined,
	apiErrorMessage: (error: unknown, fallback?: string) => error instanceof Error ? error.message : fallback ?? "error",
	getApiBaseUrl: () => "http://127.0.0.1:3001",
}));
vi.mock("../lib/host-clients", async (importOriginal) => ({
	...(await importOriginal<typeof import("../lib/host-clients")>()),
	clientForSessionHost: (hostId?: string) => ({ POST: hostId ? remotePostMock : postMock, PUT: putMock }),
}));
vi.mock("./MarkdownEditor", () => ({
	MarkdownEditor: ({ onChange, value }: { onChange: (value: string) => void; value: string }) => (
		<textarea aria-label="Markdown source" onChange={(event) => onChange(event.target.value)} value={value} />
	),
}));
const linkComments = vi.hoisted(() => ({
	list: vi.fn(),
	create: vi.fn(),
}));
vi.mock("../hooks/useCloudCp", () => ({
	useCloudCp: () => ({ client: { listArtifactShareComments: linkComments.list, createArtifactShareThread: linkComments.create }, ready: true, baseUrl: "https://cp.test", userId: "u-1" }),
}));
vi.mock("../lib/cloud-cp/renderer-client", async (importOriginal) => ({
	...(await importOriginal<typeof import("../lib/cloud-cp/renderer-client")>()),
	cloudCpFetch: async () => new Response(null),
}));
vi.mock("../hooks/usePierreFileHighlight", () => ({ usePierreFileHighlightReady: () => true }));
vi.mock("./office/OfficePreview", () => ({ OfficePreview: ({ kind, version }: { kind: string; version: string }) => <span data-testid="office-preview">{`${kind} ${version}`}</span> }));
vi.mock("./ReadOnlyFileView", () => ({
	BinaryArtifactPreview: () => null,
	formatBytes: (bytes: number) => `${bytes} B`,
	ReadOnlyFileView: ({ detail }: { detail: { binary: boolean; content: string; contentTruncated: boolean; size: number } }) => (
		<div>
			<code>{detail.content}</code>
			<span data-testid="artifact-binary">{String(detail.binary)}</span>
			<span data-testid="artifact-truncated">{String(detail.contentTruncated)}</span>
			<span data-testid="artifact-size">{detail.size}</span>
		</div>
	),
}));

vi.mock("./chat/MermaidBlock", () => ({ MermaidBlock: ({ code }: { code: string }) => <figure aria-label="Mermaid diagram">{code}</figure> }));
vi.mock("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "pdf.worker.js" }));
vi.mock("pdfjs-dist", () => ({
	GlobalWorkerOptions: {},
	getDocument: () => {
		const page = {
			getViewport: ({ scale }: { scale: number }) => ({ width: 600 * scale, height: 800 * scale }),
			render: () => ({ promise: Promise.resolve(), cancel: () => {} }),
			streamTextContent: () => null,
			cleanup: () => true,
		};
		return { promise: Promise.resolve({ numPages: 2, getPage: async () => page }), destroy: async () => {} };
	},
	TextLayer: class {
		constructor(private readonly options: { container: HTMLElement }) {}
		async render() {
			const span = document.createElement("span");
			span.textContent = "Revenue grew 12% quarter over quarter.";
			this.options.container.append(span);
		}
		cancel() {}
	},
}));

const fetchMock = vi.fn();

function renderWithQuery(ui: ReactNode, queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
	return render(
		<QueryClientProvider client={queryClient}>
			<TooltipProvider>{ui}</TooltipProvider>
		</QueryClientProvider>,
	);
}

function scrollContainer(): HTMLElement {
	const element = document.querySelector(".board-scrollbar");
	if (!(element instanceof HTMLElement)) throw new Error("expected artifact scroll container");
	return element;
}

/** Turns on comment mode for a file, as the viewer header's Comments button does: only then does clicking a block open a note. */
function commentMode(sessionId: string, path: string, hostId?: string) {
	act(() => useArtifactCommentsStore.getState().setPicking(artifactCommentsKey(sessionId, path, hostId)));
}

describe("ArtifactFileView", () => {
	beforeEach(() => {
		vi.stubGlobal("fetch", fetchMock);
	});

	afterEach(() => {
		fetchMock.mockReset();
		postMock.mockReset();
		putMock.mockReset();
		remotePostMock.mockReset();
		vi.unstubAllGlobals();
		useArtifactCommentsStore.setState({ pending: {}, sending: [], pickingFor: null, shown: null });
	});

	/** The notes left on one file, each a thread: its place and its comments' text. */
	const notesOn = (sessionId: string, path: string, hostId?: string) =>
		useArtifactCommentsStore.getState().pending[artifactCommentsKey(sessionId, path, hostId)]?.threads?.map(({ place, comments }) => ({ place, feedback: comments.map((comment) => comment.body).join("\n\n") }));
	/** The notes waiting in the chat box for one file, as the agent will get them. */
	const chatNotesOn = (sessionId: string, path: string, hostId?: string) =>
		useArtifactCommentsStore.getState().pending[artifactCommentsKey(sessionId, path, hostId)]?.comments.map(({ place, feedback }) => ({ place, feedback }));
	/** Adds a note to a file as Add note does, returning its thread's id. */
	const addNote = (key: string, owner: { sessionId: string; path: string; name: string }, place: ArtifactCommentPlace, body: string) =>
		useArtifactCommentsStore.getState().addThread(key, owner, { place, body });

	const RAW_URL = "http://ao-preview-artifact.abc123.localhost:3001/notes.txt?raw=true";

	it.each([
		["demo.png", false],
		["demo.mp4", false],
		["demo.mp4", true],
	])("offers %s in the file manager by session and path, unless it is a Cloud file (%s)", async (path, cloud) => {
		const reveal = vi.spyOn(aoBridge.editorHandoff, "openArtifacts").mockResolvedValue({ id: "file-manager", name: "Finder", kind: "file_manager" });
		fetchMock.mockImplementation(() => Promise.resolve(new Response("x")));
		const { container } = renderWithQuery(<ArtifactFileView artifactName={path} cloud={cloud} path={path} rawUrl={cloud ? `https://cp.test/api/cloud/v1/artifact-files/a/${path}` : `http://ao-preview-artifact.abc123.localhost:3001/${path}?raw=true`} sessionId="sess-1" />);
		await waitFor(() => expect(container.querySelector("img, video")).toBeInTheDocument());
		fireEvent.contextMenu(container.querySelector("img, video")!);
		expect(await screen.findByRole("menuitem", { name: /^Save/ })).toBeInTheDocument();
		const item = screen.queryByRole("menuitem", { name: /^Show in/ });
		if (cloud) expect(item).not.toBeInTheDocument();
		else {
			await userEvent.click(item!);
			expect(reveal).toHaveBeenCalledExactlyOnceWith({ sessionId: "sess-1", path, targetId: "file-manager" });
		}
		reveal.mockRestore();
	});

	it.each([
		["screenshot.png", "img"],
		["animation.GIF", "img"],
		["recording.mp4", "video"],
		["recording.webm", "video"],
		["voice.mp3", "audio"],
		["voice.wav", "audio"],
	])("previews %s as media without reading it as text", async (path, tag) => {
		const rawUrl = `http://ao-preview-artifact.abc123.localhost:3001/${path}?raw=true`;
		const cancel = vi.fn();
		const response = new Response(new ReadableStream({ cancel }), { headers: { "Content-Length": "104857600" } });
		// An older daemon's preview/files route only registers GET, including for media.
		fetchMock.mockImplementation((_url, init?: RequestInit) => Promise.resolve(
			init?.method && init.method !== "GET" ? new Response(null, { status: 405 }) : response,
		));

		renderWithQuery(<ArtifactFileView artifactName={path} path={path} rawUrl={rawUrl} sessionId="sess-1" />);

		// An image takes comments, so it is drawn by the comment view, named by its alt text.
		const media = tag === "img" ? await screen.findByAltText(path) : await screen.findByLabelText(path);
		expect(media.tagName.toLowerCase()).toBe(tag);
		const contentUrl = `http://127.0.0.1:3001/api/v1/sessions/sess-1/preview/files/${path}?source=artifact&raw=true`;
		expect(media).toHaveAttribute("src", expect.stringContaining(`${contentUrl}&v=`));
		expect(fetchMock.mock.calls).toEqual([[contentUrl, { method: "HEAD" }], [contentUrl]]);
		expect(cancel).toHaveBeenCalledOnce();
		expect(screen.queryByRole("button", { name: "Edit file" })).not.toBeInTheDocument();
		if (tag === "video") {
			// The comment workspace's player, so opening comments keeps it: its own controls, not the native ones.
			expect(media).not.toHaveAttribute("controls");
			expect(screen.getByRole("button", { name: "Play" })).toBeInTheDocument();
			expect(screen.getByRole("button", { name: "Full screen" })).toBeInTheDocument();
		} else if (tag === "audio") expect(media).toHaveAttribute("controls");
		if (tag !== "img") {
			// A shown video loads ahead so it plays and seeks without stalling; audio only reads its length.
			expect(media).toHaveAttribute("preload", tag === "video" ? "auto" : "metadata");
			// Videos start on their own in the app's player; audio waits for a press.
			if (tag === "video") expect(media).toHaveAttribute("autoplay");
			else expect(media).not.toHaveAttribute("autoplay");
		}
	});

	it.each(["recording.mp4", "voice.wav"])("preserves %s playback until its ETag changes within the same Last-Modified second", async (path) => {
		let etag = '"1000-1791979200123456789"';
		fetchMock.mockImplementation(() => Promise.resolve(new Response(null, {
			headers: { "Content-Length": "1000", "Last-Modified": "Wed, 14 Oct 2026 12:00:00 GMT", ETag: etag },
		})));
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		renderWithQuery(<ArtifactFileView artifactName={path} path={path} rawUrl={RAW_URL} sessionId="sess-1" />, client);
		const player = await screen.findByLabelText<HTMLMediaElement>(path);
		const src = player.src;
		expect(new URL(src).searchParams.get("v")).toBe(etag);
		player.currentTime = 12;

		await act(() => client.invalidateQueries({ queryKey: ["session-artifact-file"] }));
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(screen.getByLabelText(path)).toBe(player);
		expect(player.src).toBe(src);
		expect(player.currentTime).toBe(12);

		etag = '"1000-1791979200123456790"';
		await act(() => client.invalidateQueries({ queryKey: ["session-artifact-file"] }));
		await waitFor(() => expect(screen.getByLabelText(path)).not.toBe(player));
		const replacement = screen.getByLabelText<HTMLMediaElement>(path);
		expect(fetchMock).toHaveBeenCalledTimes(3);
		expect(replacement.src).not.toBe(src);
		expect(new URL(replacement.src).searchParams.get("v")).toBe(etag);
		expect(replacement.currentTime).toBe(0);
	});

	it("previews SVGs as images while keeping their text source editable", async () => {
		const content = '<svg xmlns="http://www.w3.org/2000/svg"></svg>';
		fetchMock.mockResolvedValue(new Response(content));
		renderWithQuery(<ArtifactFileView artifactName="diagram.svg" path="diagram.svg" rawUrl={RAW_URL} sessionId="sess-1" />);
		expect(await screen.findByRole("img", { name: "diagram.svg" })).toHaveAttribute("src", expect.stringContaining("data:image/svg+xml"));
		await userEvent.click(screen.getByRole("button", { name: "Edit file" }));
		expect(screen.queryByRole("img", { name: "diagram.svg" })).not.toBeInTheDocument();
		expect(document.querySelector("code")).toHaveTextContent(content);
		expect(fetchMock).toHaveBeenCalledWith("http://127.0.0.1:3001/api/v1/sessions/sess-1/preview/files/diagram.svg?source=artifact&raw=true");
	});

	it("shows a retry action when media fails to load or decode", async () => {
		fetchMock.mockResolvedValue(new Response(null));
		renderWithQuery(<ArtifactFileView artifactName="clip.mp4" path="clip.mp4" rawUrl={RAW_URL} sessionId="sess-1" />);
		fireEvent.error(await screen.findByLabelText("clip.mp4"));
		expect(screen.getByText("Unable to load this file.")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		expect(screen.getByLabelText("clip.mp4")).toBeInTheDocument();
	});

	it("pauses a playing video when the view is hidden, as when the inspector closes", async () => {
		const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
		try {
			fetchMock.mockResolvedValue(new Response(null));
			const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const view = renderWithQuery(<ArtifactFileView active artifactName="clip.mp4" path="clip.mp4" rawUrl={RAW_URL} sessionId="sess-1" />, client);
			const player = await screen.findByLabelText<HTMLVideoElement>("clip.mp4");
			expect(player).toHaveAttribute("autoplay");
			Object.defineProperty(player, "paused", { configurable: true, value: false });

			view.rerender(
				<QueryClientProvider client={client}>
					<TooltipProvider><ArtifactFileView active={false} artifactName="clip.mp4" path="clip.mp4" rawUrl={RAW_URL} sessionId="sess-1" /></TooltipProvider>
				</QueryClientProvider>,
			);

			expect(screen.getByLabelText("clip.mp4")).toBe(player);
			expect(pause).toHaveBeenCalledTimes(1);
		} finally {
			pause.mockRestore();
		}
	});

	it("fetches a local artifact through the explicit loopback artifact API and renders its content", async () => {
		fetchMock.mockResolvedValue(new Response("hello world", { status: 200 }));

		renderWithQuery(<ArtifactFileView artifactName="notes.txt" path="notes.txt" rawUrl={RAW_URL} sessionId="sess-1" />);

		await waitFor(() => expect(screen.getByText("hello world")).toBeInTheDocument());
		expect(scrollContainer()).toHaveClass("overflow-y-auto", "min-h-0", "select-text");

		expect(fetchMock).toHaveBeenCalledWith("http://127.0.0.1:3001/api/v1/sessions/sess-1/preview/files/notes.txt?source=artifact&raw=true");
	});

	it("opens a .md artifact already rendered, not as raw markdown source", async () => {
		fetchMock.mockResolvedValue(new Response("# Notes\n\nhello", { status: 200 }));
		const rawUrl = "http://ao-preview-artifact.abc123.localhost:3001/notes.md?raw=true";

		renderWithQuery(<ArtifactFileView artifactName="notes.md" path="notes.md" rawUrl={rawUrl} sessionId="sess-1" />);

		await waitFor(() => expect(screen.getByRole("heading", { name: "Notes" })).toBeInTheDocument());
		expect(fetchMock).toHaveBeenCalledWith("http://127.0.0.1:3001/api/v1/sessions/sess-1/preview/files/notes.md?source=artifact&raw=true");
		expect(screen.getByText("hello")).toBeInTheDocument();
		expect(screen.queryByText(/^# Notes/)).not.toBeInTheDocument();
	});

	it("encodes nested artifact paths without treating their characters as URL delimiters", async () => {
		fetchMock.mockResolvedValue(new Response("content", { status: 200 }));
		const rawUrl = "http://ao-preview-artifact.abc123.localhost:3001/sub%20dir/report.txt?raw=true";

		renderWithQuery(<ArtifactFileView artifactName="report #1?.txt" path="sub dir/report #1?.txt" rawUrl={rawUrl} sessionId="sess-1" />);

		await waitFor(() => expect(fetchMock).toHaveBeenCalled());
		expect(fetchMock).toHaveBeenCalledWith("http://127.0.0.1:3001/api/v1/sessions/sess-1/preview/files/sub%20dir/report%20%231%3F.txt?source=artifact&raw=true");
	});

	it.each([
		"http://127.0.0.1:4200/remote/capability/notes.txt?raw=true",
		"https://artifacts.example.test/signed/notes.txt?signature=example",
	])("preserves a remote or cloud content URL: %s", async (rawUrl) => {
		fetchMock.mockResolvedValue(new Response("remote content", { status: 200 }));
		renderWithQuery(<ArtifactFileView artifactName="notes.txt" path="notes.txt" rawUrl={rawUrl} sessionId="sess-1" />);
		await screen.findByText("remote content");
		expect(fetchMock).toHaveBeenCalledWith(rawUrl);
	});

	it.each(["../secret.txt", "sub/../../secret.txt", "/secret.txt", "sub\\secret.txt"])("rejects an invalid local artifact path before making a request: %s", async (path) => {
		renderWithQuery(<ArtifactFileView artifactName="secret.txt" path={path} rawUrl={RAW_URL} sessionId="sess-1" />);
		await screen.findByRole("button", { name: "Retry" });
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("marks binary artifacts as binary instead of decoding them as text", async () => {
		fetchMock.mockResolvedValue(new Response("prefix\0suffix", { status: 200 }));

		renderWithQuery(<ArtifactFileView artifactName="data.bin" path="data.bin" rawUrl={RAW_URL} sessionId="sess-1" />);

		await waitFor(() => expect(screen.getByTestId("artifact-binary")).toHaveTextContent("true"));
		expect(screen.getByTestId("artifact-truncated")).toHaveTextContent("false");
		expect(document.querySelector("code")).toHaveTextContent("");
	});

	it.each(["docx", "xlsx", "pptx"])("draws a .%s artifact, by its current version", async (extension) => {
		fetchMock.mockResolvedValue(new Response("PK  ", { status: 200, headers: { etag: "v7" } }));
		const name = `report.${extension}`;
		renderWithQuery(<ArtifactFileView artifactName={name} path={name} rawUrl={RAW_URL} sessionId="sess-1" />);
		expect(await screen.findByTestId("office-preview")).toHaveTextContent(`${extension} v7`);
		// The view scrolls itself: its place is the one remembered.
		expect(document.querySelector("[data-artifact-selection-scope]")).not.toHaveAttribute("data-artifact-scroll");
	});

	it("bounds oversized artifact reads and marks the content truncated", async () => {
		fetchMock.mockResolvedValue(new Response("a".repeat(MAX_TEXT_PREVIEW_BYTES + 1), { status: 200 }));

		renderWithQuery(<ArtifactFileView artifactName="large.txt" path="large.txt" rawUrl={RAW_URL} sessionId="sess-1" />);

		await waitFor(() => expect(screen.getByTestId("artifact-truncated")).toHaveTextContent("true"));
		expect(screen.getByTestId("artifact-binary")).toHaveTextContent("false");
		expect(screen.getByText(`Showing only the first ${MAX_TEXT_PREVIEW_BYTES} B.`)).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Edit file" })).not.toBeInTheDocument();
	});

	it("shows one view of a markdown artifact, with no file/rendered switch", async () => {
		fetchMock.mockResolvedValue(new Response("# Notes\n\nhello", { status: 200 }));

		renderWithQuery(<ArtifactFileView artifactName="notes.md" path="notes.md" rawUrl={RAW_URL} sessionId="sess-1" />);

		await screen.findByRole("heading", { name: "Notes" });
		expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
		expect(screen.queryByRole("tab", { name: "Rendered" })).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Edit file" })).toBeInTheDocument();
	});

	it("edits a markdown artifact in place and saves it against the loaded content's fingerprint", async () => {
		const original = "# Notes\n\nhello";
		fetchMock.mockResolvedValue(new Response(original, { status: 200 }));
		putMock.mockResolvedValue({ data: { fileFingerprint: "next", path: "notes.md", size: 17 } });

		renderWithQuery(<ArtifactFileView artifactName="notes.md" path="notes.md" rawUrl={RAW_URL} sessionId="sess-1" />);

		await userEvent.click(await screen.findByRole("button", { name: "Edit file" }));
		const source = screen.getByRole("textbox", { name: "Markdown source" });
		fireEvent.change(source, { target: { value: "# Notes\n\nhello there" } });
		await userEvent.click(screen.getByRole("button", { name: "Save" }));

		await waitFor(() =>
			expect(putMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/artifact-files", {
				params: { path: { sessionId: "sess-1" } },
				body: {
					content: "# Notes\n\nhello there",
					// SHA-256 of the loaded content.
					expectedFileFingerprint: "8308cc372b77cd665969724964a425bea33928d861f3b23eb66b76b834442eac",
					path: "notes.md",
				},
			}),
		);
		// Back to the rendered preview, showing the saved text.
		expect(await screen.findByText("hello there")).toBeInTheDocument();
		expect(screen.queryByRole("textbox", { name: "Markdown source" })).not.toBeInTheDocument();
	});

	it("does not offer editing for a read-only artifact", async () => {
		fetchMock.mockResolvedValue(new Response("content", { status: 200 }));

		renderWithQuery(<ArtifactFileView artifactName="notes.txt" path="notes.txt" rawUrl={RAW_URL} readOnly sessionId="sess-1" />);

		await waitFor(() => expect(screen.getByText("content")).toBeInTheDocument());
		expect(screen.queryByRole("button", { name: "Edit file" })).not.toBeInTheDocument();
	});

	it("takes no new comments on an artifact its session did not register, by button or by selection", async () => {
		fetchMock.mockImplementation(async () => new Response("# Plan\n\nCache the session list.", { status: 200 }));
		vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 200, 120, 16));

		const live = renderWithQuery(<ArtifactFileView artifactName="plan.md" path="plan.md" rawUrl={RAW_URL} sessionId="sess-1" />);
		await screen.findByText("Cache the session list.");
		expect(screen.getByRole("button", { name: "Add feedback" })).toBeInTheDocument();
		live.unmount();

		renderWithQuery(<ArtifactFileView artifactName="plan.md" noFeedback path="plan.md" rawUrl={RAW_URL} readOnly sessionId="sess-1" />);
		const paragraph = await screen.findByText("Cache the session list.");
		expect(screen.queryByRole("button", { name: "Add feedback" })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Edit file" })).not.toBeInTheDocument();
		const range = document.createRange();
		range.selectNodeContents(paragraph);
		window.getSelection()?.removeAllRanges();
		window.getSelection()?.addRange(range);
		fireEvent.pointerUp(paragraph);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(screen.queryByRole("textbox", { name: /Feedback for plan\.md/ })).not.toBeInTheDocument();
	});

	it("closes a comment already open when the artifact stops taking new ones, and sends nothing", async () => {
		fetchMock.mockImplementation(async () => new Response("content", { status: 200 }));
		postMock.mockResolvedValue({ data: { status: "ok" } });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const view = (noFeedback: boolean) => (
			<QueryClientProvider client={queryClient}>
				<TooltipProvider>
					<ArtifactFileView artifactName="notes.txt" feedbackRequestKey={1} noFeedback={noFeedback} path="notes.txt" rawUrl={RAW_URL} sessionId="sess-closing" />
				</TooltipProvider>
			</QueryClientProvider>
		);

		const { rerender } = render(view(false));
		await userEvent.type(await screen.findByRole("textbox", { name: /Feedback for notes\.txt/ }), "Please tighten this.");
		rerender(view(true));

		await waitFor(() => expect(screen.queryByRole("textbox", { name: /Feedback for notes\.txt/ })).not.toBeInTheDocument());
		expect(screen.queryByRole("button", { name: "Send feedback" })).not.toBeInTheDocument();
		rerender(view(false));
		await screen.findByText("content");
		expect(screen.queryByRole("textbox", { name: /Feedback for notes\.txt/ })).not.toBeInTheDocument();
		expect(postMock).not.toHaveBeenCalled();
	});

	it("shows an artifact too large to save in full, without offering editing", async () => {
		fetchMock.mockResolvedValue(new Response("a".repeat(256 * 1024 + 1), { status: 200 }));

		renderWithQuery(<ArtifactFileView artifactName="large.txt" path="large.txt" rawUrl={RAW_URL} sessionId="sess-1" />);

		await waitFor(() => expect(screen.getByTestId("artifact-truncated")).toHaveTextContent("false"));
		expect(screen.queryByRole("button", { name: "Edit file" })).not.toBeInTheDocument();
	});

	it("sends a comment on text selected in the rendered artifact in chat at once, with its quote, and keeps it on the file", async () => {
		fetchMock.mockResolvedValue(new Response("# Plan\n\nCache the session list.", { status: 200 }));
		vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 200, 120, 16));

		renderWithQuery(<ArtifactFileView artifactName="plan.md" path="plan.md" rawUrl={RAW_URL} sessionId="sess-1" />);
		commentMode("sess-1", "plan.md");

		const paragraph = await screen.findByText("Cache the session list.");
		const range = document.createRange();
		range.selectNodeContents(paragraph);
		window.getSelection()?.removeAllRanges();
		window.getSelection()?.addRange(range);
		fireEvent.pointerUp(paragraph);

		const textbox = await screen.findByRole("textbox", { name: "Feedback for plan.md · selected text" });
		expect(textbox).toHaveAttribute("placeholder", "Add a comment");
		expect(screen.queryByRole("button", { name: "Send to agent" })).not.toBeInTheDocument();
		await userEvent.type(textbox, "Use a TTL");
		postMock.mockResolvedValue({ data: { status: "ok" } });
		await userEvent.click(screen.getByRole("button", { name: "Send to the agent" }));

		await waitFor(() => expect(screen.queryByTestId("artifact-note-box")).not.toBeInTheDocument());
		await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
		const message = postMock.mock.calls[0][1].body.message as string;
		expect(message).toContain("Cache the session list.");
		expect(message).toContain("Use a TTL");
		expect(notesOn("sess-1", "plan.md")).toEqual([{ place: { kind: "selection", quote: "Cache the session list." }, feedback: "Use a TTL" }]);
		await waitFor(() => expect(chatNotesOn("sess-1", "plan.md")).toEqual([]));
	});

	it("opens a shown whole-file note at the bottom of the view, as it has no place on the page, to change it", async () => {
		fetchMock.mockResolvedValue(new Response("content", { status: 200 }));
		renderWithQuery(<ArtifactFileView artifactName="notes.txt" feedbackRequestKey={1} path="notes.txt" rawUrl={RAW_URL} sessionId="sess-whole" />);
		await userEvent.type(await screen.findByRole("textbox", { name: /Feedback for notes\.txt/ }), "Tighten it");
		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(notesOn("sess-whole", "notes.txt")).toEqual([{ place: { kind: "file" }, feedback: "Tighten it" }]));
		await waitFor(() => expect(screen.queryByTestId("artifact-note-box")).not.toBeInTheDocument());

		expect(chatNotesOn("sess-whole", "notes.txt")).toEqual([]);

		// Opened from the threads strip under the file.
		const key = artifactCommentsKey("sess-whole", "notes.txt");
		const id = useArtifactCommentsStore.getState().pending[key]!.threads![0]!.id;
		act(() => useArtifactCommentsStore.getState().setShown({ key, id }));
		const card = await screen.findByTestId("local-thread-card");
		await userEvent.click(within(card).getByRole("button", { name: "Comment actions" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Edit" }));
		const textbox = within(card).getByRole("textbox", { name: "Edit" });
		await userEvent.clear(textbox);
		await userEvent.type(textbox, "Tighten the intro");
		await userEvent.click(within(card).getByRole("button", { name: "Save" }));
		expect(notesOn("sess-whole", "notes.txt")).toEqual([{ place: { kind: "file" }, feedback: "Tighten the intro" }]);
		expect(postMock).not.toHaveBeenCalled();
	});

	it("opens no note box while another view of the file takes its notes", async () => {
		fetchMock.mockResolvedValue(new Response("<p>Revenue</p>", { status: 200 }));
		const key = artifactCommentsKey("sess-1", "report.html");
		const id = useArtifactCommentsStore.getState().add(key, { sessionId: "sess-1", path: "report.html", name: "report.html" }, { place: { kind: "file" }, feedback: "Round these" });
		useArtifactCommentsStore.getState().setShown({ key, id });
		renderWithQuery(<ArtifactFileView artifactName="report.html" commentsElsewhere path="report.html" rawUrl={RAW_URL} sessionId="sess-1" />);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(screen.queryByTestId("artifact-note-box")).not.toBeInTheDocument();
	});

	it("opens a note on selected text of an unpublished file with no mode to turn on", async () => {
		fetchMock.mockResolvedValue(new Response("# Plan\n\nCache the session list.", { status: 200 }));
		vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 200, 120, 16));

		renderWithQuery(<ArtifactFileView artifactName="plan.md" path="plan.md" rawUrl={RAW_URL} sessionId="sess-1" />);

		const paragraph = await screen.findByText("Cache the session list.");
		const range = document.createRange();
		range.selectNodeContents(paragraph);
		window.getSelection()?.removeAllRanges();
		window.getSelection()?.addRange(range);
		fireEvent.pointerUp(paragraph);
		expect(await screen.findByRole("textbox", { name: "Feedback for plan.md · selected text" })).toBeInTheDocument();
		expect(useArtifactCommentsStore.getState().pickingFor).toBeNull();
	});

	it("opens feedback on selected text at once where no Comments button is offered, as on an earlier version or a page's source", async () => {
		fetchMock.mockResolvedValue(new Response("# Plan\n\nCache the session list.", { status: 200 }));
		vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 200, 120, 16));

		renderWithQuery(<ArtifactFileView artifactName="plan.md" path="plan.md" rawUrl={RAW_URL} sessionId="sess-1" />);

		const paragraph = await screen.findByText("Cache the session list.");
		const range = document.createRange();
		range.selectNodeContents(paragraph);
		window.getSelection()?.removeAllRanges();
		window.getSelection()?.addRange(range);
		fireEvent.pointerUp(paragraph);
		expect(await screen.findByRole("textbox", { name: "Feedback for plan.md · selected text" })).toBeInTheDocument();
	});

	it("adds a comment with Enter from a box with Add comment and a Send in chat icon and no Cancel", async () => {
		fetchMock.mockResolvedValue(new Response("# Plan\n\nCache the session list.", { status: 200 }));
		vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 200, 120, 16));

		renderWithQuery(<ArtifactFileView artifactName="plan.md" path="plan.md" rawUrl={RAW_URL} sessionId="sess-1" />);
		commentMode("sess-1", "plan.md");

		const paragraph = await screen.findByText("Cache the session list.");
		const range = document.createRange();
		range.selectNodeContents(paragraph);
		window.getSelection()?.removeAllRanges();
		window.getSelection()?.addRange(range);
		fireEvent.pointerUp(paragraph);

		const textbox = await screen.findByRole("textbox", { name: "Feedback for plan.md · selected text" });
		const box = screen.getByTestId("artifact-note-box");
		expect(within(box).getAllByRole("button").map((button) => button.getAttribute("aria-label"))).toEqual(["Send to the agent", "Add comment to the file"]);
		expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
		await userEvent.type(textbox, "Use a TTL");
		fireEvent.keyDown(textbox, { key: "Enter" });

		await waitFor(() => expect(notesOn("sess-1", "plan.md")).toEqual([{ place: { kind: "selection", quote: "Cache the session list." }, feedback: "Use a TTL" }]));
		expect(chatNotesOn("sess-1", "plan.md")).toEqual([]);
		expect(postMock).not.toHaveBeenCalled();
	});

	it("adds a published file's comment to its link, with the selected text in its anchor and body, and keeps nothing on this computer", async () => {
		fetchMock.mockResolvedValue(new Response("# Plan\n\nCache the session list.", { status: 200 }));
		const snapshot = { version: 3, currentVersion: 3, revision: 0, you: { userId: "u-1", isOwner: true }, threads: [] };
		linkComments.list.mockResolvedValue({ notModified: false, etag: "\"r0-v3-all\"", snapshot });
		linkComments.create.mockImplementation(async (_link: string, body: { anchor: unknown; body: string; clientId: string; version: number }) => ({
			id: "t1", version: body.version, status: "open", anchor: body.anchor, createdAt: "2026-12-21T00:00:00Z", updatedAt: "2026-12-21T00:00:00Z", resolvedBy: null, resolvedAt: null, sentToAgentAt: null, sentToAgentCount: 0,
			comments: [{ id: "c1", threadId: "t1", clientId: body.clientId, author: { id: "u-1", name: "Me" }, body: body.body, createdAt: "2026-12-21T00:00:00Z", editedAt: null, deleted: false }],
		}));
		vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 200, 120, 16));

		vi.spyOn(aoBridge.cloudShare, "inspect").mockResolvedValue({ name: "plan.md", unsupported: false, fingerprint: `9:${Date.parse("2026-12-21T00:00:00Z")}`, contentMatches: true });
		vi.spyOn(aoBridge.cloudShare, "list").mockResolvedValue({ shares: [{ id: "share-1", slug: "plan-link", name: "plan.md", contentUrl: "https://plan-link.share.test/", contentType: "text/markdown", size: 9, sha256: "a1", createdAt: "", updatedAt: "" }], limit: 3, used: 1, unlimited: false, privateLinks: true });

		renderWithQuery(<ArtifactFileView artifact={{ version: "2026-12-21T00:00:00Z", publishedFile: { sessionId: "sess-1", path: "plan.md", projectId: "p-1" } }} artifactName="plan.md" path="plan.md" publishedSlug="plan-link" rawUrl={RAW_URL} sessionId="sess-1" />);
		await waitFor(() => expect(linkComments.list).toHaveBeenCalledWith("plan-link", expect.objectContaining({ allVersions: true })));

		const paragraph = await screen.findByText("Cache the session list.");
		const range = document.createRange();
		range.selectNodeContents(paragraph);
		window.getSelection()?.removeAllRanges();
		window.getSelection()?.addRange(range);
		fireEvent.pointerUp(paragraph);

		const textbox = await screen.findByRole("textbox", { name: "Feedback for plan.md · selected text" });
		await userEvent.type(textbox, "Use a TTL");
		fireEvent.keyDown(textbox, { key: "Enter" });

		await waitFor(() => expect(linkComments.create).toHaveBeenCalledTimes(1));
		expect(linkComments.create).toHaveBeenCalledWith("plan-link", expect.objectContaining({
			version: 3, body: "> Cache the session list.\n\nUse a TTL", anchor: expect.objectContaining({ path: "body", quote: "Cache the session list.", excerpt: "Cache the session list." }),
		}));
		expect(postMock).not.toHaveBeenCalled();
		expect(notesOn("sess-1", "plan.md")).toBeUndefined();
	});

	it("shows an unregistered published file's threads from its link, to send, and opens no new comment", async () => {
		fetchMock.mockResolvedValue(new Response("# Plan\n\nCache the session list.", { status: 200 }));
		const thread = {
			id: "t1", version: 1, status: "open", anchor: { path: "body", tag: "body", textHash: "e3b0c44298fc1c14", excerpt: "" }, createdAt: "2026-12-21T00:00:00Z", updatedAt: "2026-12-21T00:00:00Z", resolvedBy: null, resolvedAt: null, sentToAgentAt: null, sentToAgentCount: 0,
			comments: [{ id: "c1", threadId: "t1", clientId: "k1", author: { id: "u-2", name: "Sam" }, body: "Add a summary", createdAt: "2026-12-21T00:00:00Z", editedAt: null, deleted: false }],
		};
		linkComments.list.mockResolvedValue({ notModified: false, etag: "\"r0-v1-all\"", snapshot: { version: 1, currentVersion: 1, revision: 0, you: { userId: "u-1", isOwner: true }, threads: [thread] } });
		vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 200, 120, 16));

		renderWithQuery(<ArtifactFileView artifactName="plan.md" noFeedback path="plan.md" publishedSlug="plan-link" rawUrl={RAW_URL} readOnly sessionId="sess-1" />);
		expect(await screen.findByTestId("local-threads-footer")).toBeInTheDocument();
		const paragraph = await screen.findByText("Cache the session list.");
		const range = document.createRange();
		range.selectNodeContents(paragraph);
		window.getSelection()?.removeAllRanges();
		window.getSelection()?.addRange(range);
		fireEvent.pointerUp(paragraph);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(screen.queryByRole("textbox", { name: /Feedback for plan\.md/ })).not.toBeInTheDocument();
		// Its session is live: the threads it has still go to the agent.
		expect(screen.getByRole("button", { name: "Send 1 in chat" })).toBeEnabled();
	});

	it("takes new comments on an archived session's artifact, and sends none", async () => {
		fetchMock.mockResolvedValue(new Response("# Plan\n\nCache the session list.", { status: 200 }));
		vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 200, 120, 16));
		renderWithQuery(<ArtifactFileView artifactName="old.md" canSend={false} path="old.md" rawUrl={RAW_URL} readOnly sessionId="sess-old" />);
		const paragraph = await screen.findByText("Cache the session list.");
		const range = document.createRange();
		range.selectNodeContents(paragraph);
		window.getSelection()?.removeAllRanges();
		window.getSelection()?.addRange(range);
		fireEvent.pointerUp(paragraph);
		await userEvent.type(await screen.findByRole("textbox", { name: "Feedback for old.md · selected text" }), "Use a TTL");
		await userEvent.click(screen.getByRole("button", { name: "Add comment to the file" }));
		expect(await screen.findByRole("button", { name: "Send 1 in chat" })).toBeDisabled();
		expect(notesOn("sess-old", "old.md")).toEqual([{ place: { kind: "selection", quote: "Cache the session list." }, feedback: "Use a TTL" }]);
		expect(postMock).not.toHaveBeenCalled();
	});

	it("keeps an unregistered artifact's own comments, to read, resolve and send", async () => {
		fetchMock.mockResolvedValue(new Response("# Plan\n\nCache the session list.", { status: 200 }));
		useArtifactCommentsStore.getState().addThread(artifactCommentsKey("sess-kept", "scratch.md"), { sessionId: "sess-kept", path: "scratch.md", name: "scratch.md" }, { place: { kind: "file" }, body: "Old note" });
		renderWithQuery(<ArtifactFileView artifactName="scratch.md" noFeedback path="scratch.md" rawUrl={RAW_URL} readOnly sessionId="sess-kept" />);
		expect(await screen.findByRole("button", { name: "Send 1 in chat" })).toBeEnabled();
		await userEvent.click(screen.getByRole("button", { name: "Review" }));
		expect(await screen.findByText("Old note")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Add feedback" })).not.toBeInTheDocument();
	});

	it("keeps added comments on the file, oldest first, with no bar on the file and nothing sent", async () => {
		fetchMock.mockResolvedValue(new Response("# Plan\n\nCache the session list.\n\nShip on Friday.", { status: 200 }));
		vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 200, 120, 16));

		renderWithQuery(<ArtifactFileView artifactName="queued.md" path="queued.md" rawUrl={RAW_URL} sessionId="sess-queue" />);
		commentMode("sess-queue", "queued.md");

		for (const [text, comment] of [["Cache the session list.", "Use a TTL"], ["Ship on Friday.", "Say which Friday"]] as const) {
			const paragraph = await screen.findByText(text);
			const range = document.createRange();
			range.selectNodeContents(paragraph);
			window.getSelection()?.removeAllRanges();
			window.getSelection()?.addRange(range);
			fireEvent.pointerUp(paragraph);
			const textbox = await screen.findByRole("textbox", { name: "Feedback for queued.md · selected text" });
			await userEvent.type(textbox, comment);
			await userEvent.click(screen.getByRole("button", { name: "Add comment to the file" }));
			await waitFor(() => expect(screen.queryByRole("textbox", { name: "Feedback for queued.md · selected text" })).not.toBeInTheDocument());
		}

		expect(notesOn("sess-queue", "queued.md")).toEqual([
			{ place: { kind: "selection", quote: "Cache the session list." }, feedback: "Use a TTL" },
			{ place: { kind: "selection", quote: "Ship on Friday." }, feedback: "Say which Friday" },
		]);
		expect(useArtifactCommentsStore.getState().pending[artifactCommentsKey("sess-queue", "queued.md")]).toMatchObject({ sessionId: "sess-queue", path: "queued.md", name: "queued.md" });
		expect(screen.queryByTestId("artifact-comments-bar")).not.toBeInTheDocument();
		expect(postMock).not.toHaveBeenCalled();
	});

	it("in comment mode, comments on a phrase selected inside a paragraph, not the whole paragraph", async () => {
		fetchMock.mockResolvedValue(new Response("# Plan\n\nCache the session list for an hour.", { status: 200 }));
		vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 200, 120, 16));
		renderWithQuery(<ArtifactFileView artifactName="phrase.md" path="phrase.md" rawUrl={RAW_URL} sessionId="sess-phrase" />);
		commentMode("sess-phrase", "phrase.md");

		const paragraph = await screen.findByText("Cache the session list for an hour.");
		const text = paragraph.firstChild!;
		const range = document.createRange();
		range.setStart(text, 6);
		range.setEnd(text, 22);
		window.getSelection()?.removeAllRanges();
		window.getSelection()?.addRange(range);
		// A drag ends with a pointer up and then a click on the paragraph it was in.
		fireEvent.pointerUp(paragraph);
		fireEvent.click(paragraph);

		const textbox = await screen.findByRole("textbox", { name: "Feedback for phrase.md · selected text" });
		await userEvent.type(textbox, "Only the list");
		await userEvent.click(screen.getByRole("button", { name: "Add comment to the file" }));
		expect(notesOn("sess-phrase", "phrase.md")).toEqual([{ place: { kind: "selection", quote: "the session list" }, feedback: "Only the list" }]);
	});

	it("in comment mode, comments on a markdown image by its name", async () => {
		fetchMock.mockResolvedValue(new Response("# Plan\n\n![Revenue chart](chart.png)", { status: 200 }));
		vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 200, 120, 16));
		renderWithQuery(<ArtifactFileView artifactName="image.md" path="image.md" rawUrl={RAW_URL} sessionId="sess-image" />);
		commentMode("sess-image", "image.md");

		await userEvent.click(await screen.findByRole("img", { name: "Revenue chart" }));
		const textbox = await screen.findByRole("textbox", { name: /^Feedback for image\.md/ });
		await userEvent.type(textbox, "Label the axes");
		await userEvent.click(screen.getByRole("button", { name: "Add comment to the file" }));
		expect(notesOn("sess-image", "image.md")).toEqual([{ place: { kind: "described", where: 'the picked image "Revenue chart"' }, feedback: "Label the axes" }]);
	});

	it("picks a block of a markdown artifact in comment mode and opens the added comment from its pin", async () => {
		fetchMock.mockResolvedValue(new Response("# Plan\n\nCache the session list.\n\nShip on Friday.", { status: 200 }));
		vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 200, 120, 16));
		const queueKey = artifactCommentsKey("sess-pick", "pick.md");
		useArtifactCommentsStore.getState().setPicking(queueKey);
		renderWithQuery(<ArtifactFileView artifactName="pick.md" path="pick.md" rawUrl={RAW_URL} sessionId="sess-pick" />);

		await userEvent.click(await screen.findByText("Ship on Friday."));
		const textbox = await screen.findByRole("textbox", { name: "Feedback for pick.md · selected text" });
		// Esc cancels; there is no Cancel button.
		expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
		await userEvent.type(textbox, "Say which Friday");
		await userEvent.click(screen.getByRole("button", { name: "Add comment to the file" }));

		await waitFor(() => expect(notesOn("sess-pick", "pick.md")).toEqual([{ place: { kind: "selection", quote: "Ship on Friday." }, feedback: "Say which Friday" }]));

		// Its pin opens its thread: resolving it takes the pin off the file.
		const pin = await within(scrollContainer()).findByText("1");
		await userEvent.click(pin);
		const card = await screen.findByTestId("local-thread-card");
		expect(within(card).getByText("Say which Friday")).toBeInTheDocument();
		// Your comment, signed out: a person, not letters taken from "You".
		expect(within(card).getByTestId("artifact-comment-avatar")).toHaveTextContent(/^$/);
		// Its ⋯ menu puts the comment in the chat box, and keeps the thread open.
		await userEvent.click(within(card).getByRole("button", { name: "Comment actions" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Add to chat" }));
		expect(chatNotesOn("sess-pick", "pick.md")).toEqual([{ place: { kind: "selection", quote: "Ship on Friday." }, feedback: "Say which Friday" }]);
		expect(within(card).queryByText("In chat")).not.toBeInTheDocument();
		await userEvent.click(within(card).getByRole("button", { name: "Resolve" }));
		await waitFor(() => expect(within(scrollContainer()).queryByText("1")).not.toBeInTheDocument());
		expect(useArtifactCommentsStore.getState().pending[queueKey]?.threads?.[0]?.resolvedAt).toBeTruthy();
		expect(postMock).not.toHaveBeenCalled();
	});

	it("pins a code line's note beside its line, and opens it from the pin", async () => {
		fetchMock.mockResolvedValue(new Response('{\n  "batchBy": "folder",\n  "maxBatchSize": 500\n}', { status: 200 }));
		const key = artifactCommentsKey("sess-line", "config.json");
		renderWithQuery(<ArtifactFileView artifactName="config.json" path="config.json" rawUrl={RAW_URL} sessionId="sess-line" />);
		await screen.findByText(/maxBatchSize/);
		// The code view draws its rows in a shadow tree, as Pierre does.
		const host = document.createElement("diffs-container");
		const rows = host.shadowRoot ?? host.attachShadow({ mode: "open" });
		for (const line of [1, 2, 3]) {
			const row = document.createElement("div");
			row.setAttribute("data-line", String(line));
			row.setAttribute("data-line-type", "context");
			row.getBoundingClientRect = () => new DOMRect(0, line * 20, 300, 20);
			rows.append(row);
		}
		scrollContainer().firstElementChild!.append(host);
		let id = "";
		act(() => { id = addNote(key, { sessionId: "sess-line", path: "config.json", name: "config.json" }, { kind: "line", line: 2, endLine: 3, code: '"batchBy": "folder",' }, "Is 500 too big?"); });

		const pin = await within(scrollContainer()).findByRole("button", { name: /1/ });
		expect(pin.parentElement).toHaveStyle({ top: "40px" });
		await userEvent.click(pin);
		expect(useArtifactCommentsStore.getState().shown).toEqual({ key, id });
		expect(within(await screen.findByTestId("local-thread-card")).getByText("Is 500 too big?")).toBeInTheDocument();
		// The open pin, clicked again, closes its thread.
		await userEvent.click(pin);
		expect(useArtifactCommentsStore.getState().shown).toBeNull();
		await waitFor(() => expect(screen.queryByTestId("local-thread-card")).not.toBeInTheDocument());
	});

	it("opens a note whose text the file no longer has at the bottom of the view", async () => {
		fetchMock.mockResolvedValue(new Response("# Plan\n\nShip on Monday.", { status: 200 }));
		const key = artifactCommentsKey("sess-lost", "lost.md");
		const id = addNote(key, { sessionId: "sess-lost", path: "lost.md", name: "lost.md" }, { kind: "selection", quote: "Ship on Friday." }, "Say which Friday");
		renderWithQuery(<ArtifactFileView artifactName="lost.md" path="lost.md" rawUrl={RAW_URL} sessionId="sess-lost" />);
		await screen.findByText("Ship on Monday.");
		act(() => useArtifactCommentsStore.getState().setShown({ key, id }));
		expect(within(await screen.findByTestId("local-thread-card")).getByText("Say which Friday")).toBeInTheDocument();
	});

	it("keeps an unsent reply and edit while the thread is closed, and drops them once sent or canceled", async () => {
		fetchMock.mockResolvedValue(new Response("# Plan\n\nShip on Monday.", { status: 200 }));
		const key = artifactCommentsKey("sess-draft", "draft.md");
		const id = addNote(key, { sessionId: "sess-draft", path: "draft.md", name: "draft.md" }, { kind: "file" }, "Say which day");
		renderWithQuery(<ArtifactFileView artifactName="draft.md" path="draft.md" rawUrl={RAW_URL} sessionId="sess-draft" />);
		const open = async () => {
			act(() => useArtifactCommentsStore.getState().setShown({ key, id }));
			return within(await screen.findByTestId("local-thread-card"));
		};
		const pressOutside = async () => {
			fireEvent.pointerDown(await screen.findByText("Ship on Monday."));
			await waitFor(() => expect(screen.queryByTestId("local-thread-card")).not.toBeInTheDocument());
		};
		const reply = (card: Awaited<ReturnType<typeof open>>) => card.getByRole("textbox", { name: "Reply…" });
		const edit = (card: Awaited<ReturnType<typeof open>>) => card.queryByRole("textbox", { name: "Edit" });

		let card = await open();
		await userEvent.type(reply(card), "Half a reply");
		await userEvent.click(card.getByRole("button", { name: "Comment actions" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Edit" }));
		await userEvent.type(edit(card)!, " exactly");
		await pressOutside();

		card = await open();
		expect(reply(card)).toHaveValue("Half a reply");
		expect(edit(card)).toHaveValue("Say which day exactly");
		await userEvent.click(card.getByRole("button", { name: "Cancel" }));
		await userEvent.type(reply(card), "{Enter}");
		await pressOutside();

		card = await open();
		expect(reply(card)).toHaveValue("");
		expect(edit(card)).toBeNull();
		expect(card.getByText("Say which day")).toBeInTheDocument();
		expect(card.getByText("Half a reply")).toBeInTheDocument();
	});

	it("opens an image's thread at the bottom of the view while its picture is not drawn, as in an SVG's source or after a failed load", async () => {
		fetchMock.mockImplementation(async () => new Response('<svg xmlns="http://www.w3.org/2000/svg"></svg>'));
		const key = artifactCommentsKey("sess-media", "logo.svg");
		const id = addNote(key, { sessionId: "sess-media", path: "logo.svg", name: "logo.svg" }, { kind: "media", anchor: imageCommentAnchor({ x: 0.5, y: 0.5, w: 0, h: 0 }) }, "Move it left");
		renderWithQuery(<ArtifactFileView artifactName="logo.svg" path="logo.svg" rawUrl={RAW_URL} sessionId="sess-media" />);
		const picture = (await screen.findByTestId("svg-note-view")).querySelector("img")!;
		act(() => useArtifactCommentsStore.getState().setShown({ key, id }));
		// Beside the drawing's scroller, which zooms and clips what is in it.
		expect(screen.getByTestId("local-thread-card").parentElement?.parentElement).toBe(scrollContainer().parentElement);
		expect(screen.getAllByTestId("local-thread-card")).toHaveLength(1);

		fireEvent.error(picture);
		expect(screen.queryByTestId("svg-note-view")).not.toBeInTheDocument();
		expect(within(screen.getByTestId("local-thread-card")).getByText("Move it left")).toBeInTheDocument();
	});

	it("leaves room under the file's last lines for the threads bar once a file has threads", async () => {
		fetchMock.mockResolvedValue(new Response("# Plan\n\nShip on Monday.", { status: 200 }));
		const key = artifactCommentsKey("sess-room", "room.md");
		renderWithQuery(<ArtifactFileView artifactName="room.md" path="room.md" rawUrl={RAW_URL} sessionId="sess-room" />);
		await screen.findByText("Ship on Monday.");
		const content = scrollContainer().firstElementChild!;
		expect(content).not.toHaveClass("pb-16");
		act(() => void addNote(key, { sessionId: "sess-room", path: "room.md", name: "room.md" }, { kind: "file" }, "Tighten it"));
		await waitFor(() => expect(content).toHaveClass("pb-16"));
		// A box held to the view's height would keep the padding under its first screen, not under the last line.
		expect(content).toHaveClass("min-h-full");
		expect(content).not.toHaveClass("h-full");
	});

	it("offers no send bar for an artifact's notes, and adds only written boxes when asked to send them all", async () => {
		const targets = [1, 2, 3].map((line) => ({ path: "notes.txt", side: "new" as const, line, surface: "focused" as const }));
		const drafts = new Map<unknown, string>([[targets[0], "One"], [targets[1], "Two"], [targets[2], " "]]);
		const add = vi.fn();
		const base = { targets, status: "idle" as const, statusFor: () => "idle" as const, error: "", begin: vi.fn(), draftFor: (target: unknown) => drafts.get(target) ?? "", setDraft: vi.fn(), cancel: vi.fn(), submit: vi.fn(async () => {}) };
		render(<FileAnnotationSendBar annotation={{ ...base, add }} surface="focused" />);
		expect(screen.queryByTestId("file-feedback-bar")).not.toBeInTheDocument();
		const queue = { key: "k", owner: { sessionId: "s", hostId: undefined, artifactId: undefined, path: "p", name: "p" }, comments: [], threads: [], add, addAt: vi.fn(), canSend: true, checkedLines: new Set<string>(), noFeedback: false, published: null, publishedWithoutComments: false, send: vi.fn(), setResolved: vi.fn(), version: "v1" };
		const { result } = renderHook(() => useQueuedArtifactAnnotation(base, queue));
		await act(() => result.current.submit());
		expect(add.mock.calls.map(([, text]) => text)).toEqual(["One", "Two"]);
	});

	it("says which version of the file a comment box was opened on, though the file changed since", () => {
		const target = { path: "notes.txt", side: "file" as const, quote: "Old line", surface: "focused" as const };
		const add = vi.fn();
		const queue = { key: "k", owner: { sessionId: "s", hostId: undefined, artifactId: undefined, path: "p", name: "p" }, comments: [], threads: [], add, addAt: vi.fn(), canSend: true, checkedLines: new Set<string>(), noFeedback: false, published: null, publishedWithoutComments: false, send: vi.fn(), setResolved: vi.fn() };
		const { result, rerender } = renderHook(({ version }) => useQueuedArtifactAnnotation(useFileAnnotation("s"), { ...queue, version }), { initialProps: { version: "v1" } });
		act(() => result.current.begin(target));
		rerender({ version: "v2" });
		act(() => result.current.add!(target, "Why?"));
		expect(add).toHaveBeenCalledExactlyOnceWith(target, "Why?", "note", "v1");
	});

	it("copies text selected in the rendered artifact with the copy shortcut while the composer has focus", async () => {
		fetchMock.mockResolvedValue(new Response("# Plan\n\nCache the session list.", { status: 200 }));
		vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 200, 120, 16));
		const writeText = vi.spyOn(aoBridge.clipboard, "writeText").mockResolvedValue(undefined);

		renderWithQuery(<ArtifactFileView artifactName="plan.md" path="plan.md" rawUrl={RAW_URL} sessionId="sess-1" />);
		commentMode("sess-1", "plan.md");

		const paragraph = await screen.findByText("Cache the session list.");
		const range = document.createRange();
		range.selectNodeContents(paragraph);
		window.getSelection()?.removeAllRanges();
		window.getSelection()?.addRange(range);
		fireEvent.pointerUp(paragraph);
		const textbox = await screen.findByRole("textbox", { name: "Feedback for plan.md · selected text" });

		const setData = vi.fn();
		fireEvent.copy(textbox, { clipboardData: { setData } });
		expect(setData).toHaveBeenCalledWith("text/plain", "Cache the session list.");

		expect(screen.queryByRole("button", { name: /copy/i })).not.toBeInTheDocument();
		fireEvent.keyDown(textbox, { key: "c", metaKey: true });
		expect(writeText).toHaveBeenCalledWith("Cache the session list.");
		writeText.mockClear();
		fireEvent.keyDown(textbox, { key: "c", ctrlKey: true });
		expect(writeText).toHaveBeenCalledWith("Cache the session list.");
	});

	it("copies a fenced code block in a rendered markdown artifact", async () => {
		fetchMock.mockResolvedValue(new Response("# Setup\n\n```sh\nnpm install\n```", { status: 200 }));
		const writeText = vi.spyOn(aoBridge.clipboard, "writeText").mockResolvedValue(undefined);

		renderWithQuery(<ArtifactFileView artifactName="setup.md" path="setup.md" rawUrl={RAW_URL} sessionId="sess-1" />);

		fireEvent.click(await screen.findByRole("button", { name: "Copy code" }));
		expect(writeText).toHaveBeenCalledWith("npm install");
	});

	it("closes an empty selection composer on a click elsewhere", async () => {
		fetchMock.mockResolvedValue(new Response("# Plan\n\nCache the session list.", { status: 200 }));
		vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 200, 120, 16));

		renderWithQuery(<ArtifactFileView artifactName="plan.md" path="plan.md" rawUrl={RAW_URL} sessionId="sess-1" />);
		commentMode("sess-1", "plan.md");

		const paragraph = await screen.findByText("Cache the session list.");
		const range = document.createRange();
		range.selectNodeContents(paragraph);
		window.getSelection()?.removeAllRanges();
		window.getSelection()?.addRange(range);
		fireEvent.pointerUp(paragraph);
		await screen.findByRole("textbox", { name: "Feedback for plan.md · selected text" });

		window.getSelection()?.removeAllRanges();
		fireEvent.pointerDown(document.body);

		await waitFor(() => expect(screen.queryByRole("textbox", { name: /selected text/ })).not.toBeInTheDocument());
	});

	it("shows a retry option when the fetch fails", async () => {
		fetchMock.mockResolvedValue(new Response("nope", { status: 404 }));

		renderWithQuery(<ArtifactFileView artifactName="notes.txt" path="notes.txt" rawUrl={RAW_URL} sessionId="sess-1" />);

		await waitFor(() => expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument());
		expect(screen.getByText("Unable to load artifact file")).toBeInTheDocument();
	});

	it("shows a retry option when no rawUrl is available", async () => {
		renderWithQuery(<ArtifactFileView artifactName="notes.txt" path="notes.txt" sessionId="sess-1" />);

		await waitFor(() => expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument());
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("opens a whole-file note from a reveal request, which needs a comment, and adds it to the file", async () => {
		fetchMock.mockResolvedValue(new Response("content", { status: 200 }));

		renderWithQuery(<ArtifactFileView artifactName="notes.txt" feedbackRequestKey={1} path="notes.txt" rawUrl={RAW_URL} sessionId="sess-1" />);

		const textbox = await screen.findByRole("textbox", { name: "Feedback for notes.txt · whole file" });
		// A note on the whole file is its comment alone: it cannot be empty.
		expect(screen.getByRole("button", { name: "Add comment to the file" })).toBeDisabled();
		fireEvent.keyDown(textbox, { key: "Enter" });
		expect(notesOn("sess-1", "notes.txt")).toBeUndefined();
		await userEvent.type(textbox, "Please tighten this artifact.");
		await userEvent.click(screen.getByRole("button", { name: "Add comment to the file" }));

		await waitFor(() => expect(notesOn("sess-1", "notes.txt")).toEqual([{ place: { kind: "file" }, feedback: "Please tighten this artifact." }]));
		expect(postMock).not.toHaveBeenCalled();
	});

	it("keeps a remote session's note under that host, sending nothing to either daemon", async () => {
		fetchMock.mockResolvedValue(new Response("content", { status: 200 }));

		renderWithQuery(<ArtifactFileView artifactName="notes.txt" feedbackRequestKey={1} hostId="host-2" path="notes.txt" rawUrl={RAW_URL} sessionId="sess-1" />);

		const textbox = await screen.findByRole("textbox", { name: /Feedback for notes\.txt/ });
		await userEvent.type(textbox, "Remote feedback.{Enter}");

		await waitFor(() => expect(notesOn("sess-1", "notes.txt", "host-2")).toEqual([{ place: { kind: "file" }, feedback: "Remote feedback." }]));
		expect(useArtifactCommentsStore.getState().pending[artifactCommentsKey("sess-1", "notes.txt", "host-2")]).toMatchObject({ hostId: "host-2" });
		expect(notesOn("sess-1", "notes.txt")).toBeUndefined();
		expect(remotePostMock).not.toHaveBeenCalled();
		expect(postMock).not.toHaveBeenCalled();
	});

	it("resolves a markdown artifact's sibling image against the artifact origin, not the workspace", async () => {
		fetchMock.mockResolvedValue(new Response("# Report\n\n![chart](chart.png)", { status: 200 }));
		const rawUrl = "http://ao-preview-artifact.abc123.localhost:3001/sub/report.md?raw=true";

		renderWithQuery(<ArtifactFileView artifactName="report.md" path="sub/report.md" rawUrl={rawUrl} sessionId="sess-1" />);

		const image = await screen.findByRole("img", { name: "chart" });
		expect(image).toHaveAttribute("src", "http://ao-preview-artifact.abc123.localhost:3001/sub/chart.png");
	});

	it("previews a PDF's pages and adds a note on text selected in a page", async () => {
		const rawUrl = "http://ao-preview-artifact.abc123.localhost:3001/report.pdf?raw=true";
		fetchMock.mockImplementation(async () => new Response(new Uint8Array([37, 80, 68, 70]), { headers: { ETag: "\"r1\"" }, status: 200 }));
		vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 200, 120, 16));
		vi.stubGlobal("ResizeObserver", class {
			constructor(private readonly callback: ResizeObserverCallback) {}
			observe() {
				this.callback([{ contentRect: { width: 600 } } as ResizeObserverEntry], this as unknown as ResizeObserver);
			}
			disconnect() {}
		});

		renderWithQuery(<ArtifactFileView artifactName="report.pdf" path="report.pdf" rawUrl={rawUrl} sessionId="sess-1" />);
		commentMode("sess-1", "report.pdf");

		await waitFor(() => expect(document.querySelectorAll("[data-page-number]")).toHaveLength(2));
		expect(fetchMock).toHaveBeenCalledWith("http://127.0.0.1:3001/api/v1/sessions/sess-1/preview/files/report.pdf?source=artifact&raw=true&v=%22r1%22");
		expect(screen.queryByTestId("artifact-binary")).not.toBeInTheDocument();

		const [text] = await screen.findAllByText("Revenue grew 12% quarter over quarter.");
		const range = document.createRange();
		range.selectNodeContents(text);
		window.getSelection()?.removeAllRanges();
		window.getSelection()?.addRange(range);
		fireEvent.pointerUp(text);

		const textbox = await screen.findByRole("textbox", { name: "Feedback for report.pdf · selected text" });
		await userEvent.type(textbox, "Cite the source");
		await userEvent.click(screen.getByRole("button", { name: "Add comment to the file" }));

		await waitFor(() => expect(notesOn("sess-1", "report.pdf")).toEqual([{ place: { kind: "selection", quote: "Revenue grew 12% quarter over quarter." }, feedback: "Cite the source" }]));
		expect(postMock).not.toHaveBeenCalled();
	});

	it("opens a CSV artifact as a table that sorts by a clicked column", async () => {
		fetchMock.mockResolvedValue(new Response("name,count\nbeta,10\nalpha,9\n", { status: 200 }));

		renderWithQuery(<ArtifactFileView artifactName="usage.csv" path="usage.csv" rawUrl={RAW_URL} sessionId="sess-1" />);

		const table = await screen.findByRole("table");
		const firstColumn = () => Array.from(table.querySelectorAll("tbody tr")).map((row) => row.firstElementChild?.textContent);
		expect(firstColumn()).toEqual(["beta", "alpha"]);
		const count = screen.getByRole("columnheader", { name: "count" });
		expect(count).toHaveClass("text-right");

		await userEvent.click(screen.getByRole("button", { name: "count" }));
		expect(count).toHaveAttribute("aria-sort", "ascending");
		expect(firstColumn()).toEqual(["alpha", "beta"]);
		await userEvent.click(screen.getByRole("button", { name: "count" }));
		expect(firstColumn()).toEqual(["beta", "alpha"]);
		await userEvent.click(screen.getByRole("button", { name: "count" }));
		expect(count).toHaveAttribute("aria-sort", "none");
	});

	it("keeps the cells of a row picked in a CSV artifact apart", async () => {
		fetchMock.mockResolvedValue(new Response("place,name,count\n3,pretend  plum,9\n", { status: 200 }));
		vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 200, 120, 16));

		renderWithQuery(<ArtifactFileView artifactName="usage.csv" path="usage.csv" rawUrl={RAW_URL} sessionId="sess-1" />);
		const cell = await screen.findByRole("cell", { name: "9" });
		commentMode("sess-1", "usage.csv");
		await userEvent.click(cell);

		await userEvent.type(await screen.findByRole("textbox", { name: "Feedback for usage.csv · selected text" }), "Recount");
		await userEvent.click(screen.getByRole("button", { name: "Add comment to the file" }));
		await waitFor(() => expect(notesOn("sess-1", "usage.csv")).toEqual([{ place: { kind: "selection", quote: "3\tpretend plum\t9" }, feedback: "Recount" }]));
	});

	it("adds a note on a table cell selected in a CSV artifact", async () => {
		fetchMock.mockResolvedValue(new Response("name,count\nalpha,9\n", { status: 200 }));
		vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 200, 120, 16));

		renderWithQuery(<ArtifactFileView artifactName="usage.csv" path="usage.csv" rawUrl={RAW_URL} sessionId="sess-1" />);
		commentMode("sess-1", "usage.csv");

		const cell = await screen.findByRole("cell", { name: "alpha" });
		const range = document.createRange();
		range.selectNodeContents(cell);
		window.getSelection()?.removeAllRanges();
		window.getSelection()?.addRange(range);
		fireEvent.pointerUp(cell);

		const textbox = await screen.findByRole("textbox", { name: "Feedback for usage.csv · selected text" });
		await userEvent.type(textbox, "Rename this");
		await userEvent.click(screen.getByRole("button", { name: "Add comment to the file" }));

		await waitFor(() => expect(notesOn("sess-1", "usage.csv")).toEqual([{ place: { kind: "selection", quote: "alpha" }, feedback: "Rename this" }]));
		expect(postMock).not.toHaveBeenCalled();
	});

	it("opens a Mermaid artifact as its diagram", async () => {
		fetchMock.mockResolvedValue(new Response("graph TD\n  A-->B\n", { status: 200 }));

		renderWithQuery(<ArtifactFileView artifactName="flow.mmd" path="flow.mmd" rawUrl={RAW_URL} sessionId="sess-1" />);

		expect(await screen.findByRole("figure", { name: "Mermaid diagram" })).toHaveTextContent("graph TD A-->B");
	});
});

describe("an unsaved edit", () => {
	const disk = new Map<string, string>();
	const rawUrl = (sessionId: string, path: string) => `http://127.0.0.1:3001/api/v1/sessions/${sessionId}/artifact-files/${path}`;
	const fingerprint = (text: string) => createHash("sha256").update(text).digest("hex");
	const view = (sessionId: string, path = "notes.md", props: Partial<Parameters<typeof ArtifactFileView>[0]> = {}) => (
		<ArtifactFileView artifactName={path} path={path} rawUrl={rawUrl(sessionId, path)} sessionId={sessionId} {...props} />
	);
	const editor = () => screen.findByRole("textbox", { name: "Markdown source" });
	const type = async (text: string) => {
		await userEvent.click(await screen.findByRole("button", { name: "Edit file" }));
		fireEvent.change(await editor(), { target: { value: text } });
	};

	beforeEach(() => {
		disk.clear();
		vi.stubGlobal("fetch", vi.fn(async (input: string) => {
			const text = disk.get(String(input)) ?? "original";
			return new Response(text, { headers: { "content-type": "text/markdown" } });
		}));
		putMock.mockImplementation(async (_route: string, { body, params }: { body: { content: string; expectedFileFingerprint: string; path: string }; params: { path: { sessionId: string } } }) => {
			const url = rawUrl(params.path.sessionId, body.path);
			if (body.expectedFileFingerprint !== fingerprint(disk.get(url) ?? "original")) return { error: Object.assign(new Error("File changed while it was being edited"), { code: "ARTIFACT_FILE_STALE" }) };
			disk.set(url, body.content);
			return { data: { fileFingerprint: fingerprint(body.content), path: body.path, size: body.content.length } };
		});
	});

	afterEach(() => {
		putMock.mockReset();
		vi.unstubAllGlobals();
		useArtifactDraftsStore.setState({ drafts: {} });
	});

	it("comes back after a session switch, for that session, host and artifact only", async () => {
		const first = renderWithQuery(view("sess-1"));
		await type("my draft");
		first.unmount();

		for (const other of [view("sess-2"), view("sess-1", "plan.md"), view("sess-1", "notes.md", { hostId: "host-a" })]) {
			const shown = renderWithQuery(other);
			expect(await screen.findByRole("button", { name: "Edit file" })).toBeInTheDocument();
			expect(screen.queryByRole("textbox", { name: "Markdown source" })).not.toBeInTheDocument();
			shown.unmount();
		}

		renderWithQuery(view("sess-1"));
		expect(await editor()).toHaveValue("my draft");
		expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
	});

	it("is gone after Save and after Cancel", async () => {
		const saved = renderWithQuery(view("sess-1"));
		await type("saved text");
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		expect(await screen.findByRole("button", { name: "Edit file" })).toBeInTheDocument();
		expect(disk.get(rawUrl("sess-1", "notes.md"))).toBe("saved text");
		saved.unmount();

		const cancelled = renderWithQuery(view("sess-1"));
		await type("cancelled text");
		await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
		cancelled.unmount();

		renderWithQuery(view("sess-1"));
		expect(await screen.findByText("saved text")).toBeInTheDocument();
		expect(screen.queryByRole("textbox", { name: "Markdown source" })).not.toBeInTheDocument();
	});

	it("does not overwrite a version written while it was away, even after another switch", async () => {
		const url = rawUrl("sess-1", "notes.md");
		const first = renderWithQuery(view("sess-1"));
		await type("my draft");
		first.unmount();
		disk.set(url, "agent version");

		for (const initialEditing of [false, true]) {
			const back = renderWithQuery(view("sess-1", "notes.md", { initialEditing }));
			expect(await editor()).toHaveValue("my draft");
			await userEvent.click(screen.getByRole("button", { name: "Save" }));
			expect(await screen.findByRole("alert")).toHaveTextContent("File changed while it was being edited");
			expect(await editor()).toHaveValue("my draft");
			expect(disk.get(url)).toBe("agent version");
			back.unmount();
		}
	});

	it("saves over the newer version only on a second Save, once the conflict was shown", async () => {
		const url = rawUrl("sess-1", "notes.md");
		const first = renderWithQuery(view("sess-1"));
		await type("my draft");
		first.unmount();
		disk.set(url, "agent version");

		renderWithQuery(view("sess-1"));
		await editor();
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("File changed while it was being edited");
		expect(disk.get(url)).toBe("agent version");
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		expect(await screen.findByRole("button", { name: "Edit file" })).toBeInTheDocument();
		expect(disk.get(url)).toBe("my draft");
	});

	it("keeps the open editor's text when the file is rewritten behind it", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		renderWithQuery(view("sess-1"), client);
		await userEvent.click(await screen.findByRole("button", { name: "Edit file" }));
		disk.set(rawUrl("sess-1", "notes.md"), "agent version");
		await act(() => client.refetchQueries());
		expect(await editor()).toHaveValue("original");
	});

	it("comes back to a kept draft when the file grew past the read cap while it was away", async () => {
		const first = renderWithQuery(view("sess-1"));
		await type("my draft");
		first.unmount();
		disk.set(rawUrl("sess-1", "notes.md"), "a".repeat(256 * 1024 + 1));
		renderWithQuery(view("sess-1"));
		expect(await editor()).toHaveValue("my draft");
		expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
	});

	it("keeps the open editor when the file grows past the read cap behind it", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		renderWithQuery(view("sess-1"), client);
		await type("my draft");
		const url = rawUrl("sess-1", "notes.md");
		disk.set(url, "a".repeat(256 * 1024 + 1));
		await act(() => client.refetchQueries());
		await waitFor(() => expect(client.getQueryCache().getAll().some((query) => (query.state.data as { contentTruncated?: boolean } | undefined)?.contentTruncated)).toBe(true));
		expect(await editor()).toBeInTheDocument();
		expect(screen.queryByText(/too large to preview/)).not.toBeInTheDocument();
		// A file read cut short has no fingerprint to save over, so Save says it changed and the edit stays.
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("File changed while it was being edited");
		expect(await editor()).toBeInTheDocument();
		expect(disk.get(url)).toHaveLength(256 * 1024 + 1);
		await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
		expect(screen.queryByRole("textbox", { name: "Markdown source" })).not.toBeInTheDocument();
		expect(screen.getByTestId("artifact-truncated")).toHaveTextContent("true");
	});

	it("follows the file when it is renamed", async () => {
		const first = renderWithQuery(view("sess-1"));
		await type("my draft");
		first.unmount();

		// Its new path was another file's before, which rules out that path but not the ones it had itself.
		const renamed = renderWithQuery(view("sess-1", "renamed.md", { artifact: { id: "artifact-1", previousPaths: ["notes.md"], pathShared: true } }));
		expect(await editor()).toHaveValue("my draft");
		renamed.unmount();

		// Known by its identity now, it is no longer found by a path another file may take.
		const other = renderWithQuery(view("sess-1", "notes.md", { artifact: { id: "artifact-2" } }));
		expect(await screen.findByRole("button", { name: "Edit file" })).toBeInTheDocument();
		other.unmount();
		renderWithQuery(view("sess-1", "again.md", { artifact: { id: "artifact-1", previousPaths: [] } }));
		expect(await editor()).toHaveValue("my draft");
	});

	it("ends in the panel once saved from a second view of the artifact", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		renderWithQuery(view("sess-1"), client);
		await type("my draft");
		renderWithQuery(<section aria-label="full screen">{view("sess-1")}</section>, client);
		const fullscreen = within(screen.getByRole("region", { name: "full screen" }));
		expect(await fullscreen.findByRole("textbox", { name: "Markdown source" })).toHaveValue("my draft");
		await userEvent.click(fullscreen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(screen.queryByRole("textbox", { name: "Markdown source" })).not.toBeInTheDocument());
	});

	it("keeps what was typed while a save was on its way", async () => {
		const save = Promise.withResolvers<{ fileFingerprint: string; size: number }>();
		renderWithQuery(view("sess-1", "notes.md", { save: () => save.promise }));
		await type("first");
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		fireEvent.change(await editor(), { target: { value: "first and more" } });
		await act(async () => save.resolve({ fileFingerprint: "fp:first", size: 5 }));
		await waitFor(() => expect(screen.getByRole("button", { name: "Save" })).toBeEnabled());
		expect(Object.values(useArtifactDraftsStore.getState().drafts)).toEqual([{ content: "first and more", edit: expect.any(String), fingerprint: "fp:first" }]);
	});

	it("goes on from its own save in a view reopened before the save finished", async () => {
		const pending = Promise.withResolvers<{ fileFingerprint: string; size: number }>();
		const save = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue({ fileFingerprint: "fp:second", size: 5 });
		const first = renderWithQuery(view("sess-1", "notes.md", { save }));
		await type("first");
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		fireEvent.change(await editor(), { target: { value: "first and more" } });
		first.unmount();

		renderWithQuery(view("sess-1", "notes.md", { save }));
		expect(await editor()).toHaveValue("first and more");
		await act(async () => pending.resolve({ fileFingerprint: "fp:first", size: 5 }));
		await waitFor(() => expect(Object.values(useArtifactDraftsStore.getState().drafts)[0]?.fingerprint).toBe("fp:first"));
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		expect(save).toHaveBeenLastCalledWith({ content: "first and more", expectedFileFingerprint: "fp:first", path: "notes.md" });
	});

	it.each([["first", undefined], ["first and more", "fp:first"]])("settles a save begun before the file's identity was known, with %s typed", async (typed, left) => {
		const pending = Promise.withResolvers<{ fileFingerprint: string; size: number }>();
		const save = () => pending.promise;
		const first = renderWithQuery(view("sess-1", "notes.md", { save }));
		await type("first");
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		fireEvent.change(await editor(), { target: { value: typed } });
		first.unmount();

		renderWithQuery(view("sess-1", "notes.md", { artifact: { id: "artifact-1" }, save }));
		expect(await editor()).toHaveValue(typed);
		await act(async () => pending.resolve({ fileFingerprint: "fp:first", size: 5 }));
		await waitFor(() => expect(Object.values(useArtifactDraftsStore.getState().drafts)[0]?.fingerprint).toBe(left));
		expect(screen.queryAllByRole("textbox", { name: "Markdown source" })).toHaveLength(left ? 1 : 0);
	});

	it("ignores an older save's reply that comes after a newer save's", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const older = Promise.withResolvers<{ fileFingerprint: string; size: number }>();
		const newer = Promise.withResolvers<{ fileFingerprint: string; size: number }>();
		const save = vi.fn().mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
		const first = renderWithQuery(view("sess-1", "notes.md", { save }), client);
		await type("first");
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		first.unmount();

		const second = renderWithQuery(view("sess-1", "notes.md", { save }), client);
		fireEvent.change(await editor(), { target: { value: "second" } });
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		expect(save).toHaveBeenCalledTimes(2);
		// Typed back to "first": the mocked editor shows that already, so its change event would not fire.
		const drafts = artifactDraftKeys("sess-1", "notes.md");
		act(() => keepArtifactDraft(drafts, { ...artifactDraft(drafts)!, content: "first" }));
		disk.set(rawUrl("sess-1", "notes.md"), "second");
		await act(async () => newer.resolve({ fileFingerprint: "fp:second", size: 6 }));
		await act(async () => older.resolve({ fileFingerprint: "fp:first", size: 5 }));
		await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
		expect(Object.values(useArtifactDraftsStore.getState().drafts)).toEqual([{ content: "first", edit: expect.any(String), fingerprint: "fp:second" }]);
		second.unmount();

		renderWithQuery(view("sess-1", "notes.md", { save }), client);
		expect(await editor()).toHaveValue("first");
		await waitFor(() => expect(screen.getByRole("button", { name: "Save" })).toBeEnabled());
	});

	it.each(["an abandoned edit", "an edit nothing was typed in"])("shows the newer save after a late reply to %s", async (edit) => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const older = Promise.withResolvers<{ fileFingerprint: string; size: number }>();
		const save = vi.fn().mockReturnValueOnce(older.promise).mockImplementationOnce(async ({ content }: { content: string }) => {
			disk.set(rawUrl("sess-1", "notes.md"), content);
			return { fileFingerprint: fingerprint(content), size: content.length };
		});
		const first = renderWithQuery(view("sess-1", "notes.md", { save }), client);
		const typed = edit === "an abandoned edit";
		if (typed) await type("first");
		else {
			await userEvent.click(await screen.findByRole("button", { name: "Edit file" }));
			disk.set(rawUrl("sess-1", "notes.md"), "agent version");
			await act(() => client.refetchQueries());
		}
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		first.unmount();

		renderWithQuery(view("sess-1", "notes.md", { save }), client);
		if (typed) {
			await editor();
			await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
		}
		await type("second");
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		expect(await screen.findByText("second")).toBeInTheDocument();
		await act(async () => older.resolve({ fileFingerprint: fingerprint("first"), size: 5 }));
		await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
		expect(screen.getByText("second")).toBeInTheDocument();
	});

	it("keeps an edit with its file when another file takes the path, but not when the file only gets its identity", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const at = (id?: string) => <QueryClientProvider client={client}><TooltipProvider>{view("sess-1", "notes.md", { artifact: { id } })}</TooltipProvider></QueryClientProvider>;
		const shown = render(at());
		await type("mine");
		shown.rerender(at("artifact-1"));
		expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();

		shown.rerender(at("artifact-2"));
		expect(await screen.findByRole("button", { name: "Edit file" })).toBeInTheDocument();
		shown.rerender(at("artifact-1"));
		expect(await editor()).toHaveValue("mine");
	});

	it("does not move a new edit onto the version an earlier edit's save wrote", async () => {
		const pending = Promise.withResolvers<{ fileFingerprint: string; size: number }>();
		const save = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue({ fileFingerprint: "fp:second", size: 5 });
		const first = renderWithQuery(view("sess-1", "notes.md", { save }));
		await type("first");
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		first.unmount();

		const second = renderWithQuery(view("sess-1", "notes.md", { save }));
		await editor();
		await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
		await type("started over");
		await act(async () => pending.resolve({ fileFingerprint: "fp:first", size: 5 }));
		await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
		second.unmount();

		renderWithQuery(view("sess-1", "notes.md", { save }));
		expect(await editor()).toHaveValue("started over");
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		expect(save).toHaveBeenLastCalledWith({ content: "started over", expectedFileFingerprint: fingerprint("original"), path: "notes.md" });
	});
});
