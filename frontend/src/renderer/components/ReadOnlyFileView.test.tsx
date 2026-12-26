import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { aoBridge } from "../lib/bridge";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import * as codeSelection from "./diffs/useCodeSelection";
import { subscribeChatComposerReferences } from "../lib/chat-context-bus";
import { createElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { REVEALED_LINE_HIGHLIGHT_MS, ReadOnlyFileView } from "./ReadOnlyFileView";
import type { WorkspaceFileDetail } from "../hooks/useSessionWorkspaceFiles";
import type { FileAnnotationModel } from "./WorkspaceDiffView";

const { baseUrlForHostMock, lineScrollIntoView } = vi.hoisted(() => ({
	baseUrlForHostMock: vi.fn((_hostId: string): string | undefined => undefined),
	lineScrollIntoView: vi.fn(),
}));
vi.mock("../lib/api-client", () => ({ getApiBaseUrl: () => "" }));
vi.mock("../lib/host-clients", () => {
	const snapshots = new Map<string, { base: string }>();
	return {
		connectedHost: (hostId: string) => {
			const base = baseUrlForHostMock(hostId);
			if (base === undefined) return undefined;
			const cached = snapshots.get(hostId);
			if (cached?.base === base) return cached;
			const next = { base };
			snapshots.set(hostId, next);
			return next;
		},
		subscribeConnectedHosts: () => () => undefined,
	};
});
const annotationLists: unknown[] = [];
const drawnContents: string[] = [];
const drawnKeys: Array<string | undefined> = [];
vi.mock("@pierre/diffs/react", () => ({
	File: ({ edit, editStateKey, file, lineAnnotations, onEditChange, options, renderAnnotation, renderGutterUtility, selectedLines }: {
		edit?: boolean;
		editStateKey?: string;
		file: { name: string; contents: string; cacheKey?: string };
		lineAnnotations?: Array<{ lineNumber: number; metadata?: unknown }>;
		onEditChange?: (event: { file: { contents: string } }) => void;
		options: { enableGutterUtility?: boolean; onPostRender?: (node: HTMLElement) => void; overflow: string; unsafeCSS?: string };
		renderAnnotation?: (line: { lineNumber: number; metadata?: unknown }) => ReactNode;
		renderGutterUtility?: (getHoveredLine: () => { lineNumber: number }) => ReactNode;
		selectedLines?: { start: number; end: number } | null;
	}) => (annotationLists.push(lineAnnotations), drawnContents.push(file.contents), drawnKeys.push(file.cacheKey),
		<div data-testid="pierre-file" data-selected-lines={selectedLines ? `${selectedLines.start}-${selectedLines.end}` : undefined} data-edit={String(Boolean(edit))} data-edit-state-key={editStateKey} data-file-name={file.name} data-gutter-enabled={String(Boolean(options.enableGutterUtility))} data-overflow={options.overflow} data-surface-css={options.unsafeCSS}>
			{createElement("diffs-container", { ref: (element: HTMLElement | null) => {
				if (!element || element.shadowRoot) return;
				const root = element.attachShadow({ mode: "open" });
				const line = document.createElement("div");
				line.dataset.line = "120";
				line.scrollIntoView = lineScrollIntoView;
				root.append(line);
				options.onPostRender?.(element);
			} })}
			<code>{file.contents}</code>
			{edit ? <button onClick={() => onEditChange?.({ file: { contents: "edited\n" } })} type="button">type edit</button> : null}
			{renderGutterUtility?.(() => ({ lineNumber: 1 }))}
			{/* Keyed by place, as Pierre keys its annotation slots. */}
			{lineAnnotations?.map((line, index) => <div key={index}>{renderAnnotation?.(line)}</div>)}
		</div>
	),
}));

function annotation(overrides: Partial<FileAnnotationModel> = {}): FileAnnotationModel {
	return { targets: [], status: "idle", error: "", begin: vi.fn(), draftFor: () => "", statusFor: () => "idle", setDraft: vi.fn(), cancel: vi.fn(), submit: vi.fn(), ...overrides };
}

function baseDetail(overrides: Partial<WorkspaceFileDetail> = {}): WorkspaceFileDetail {
	return {
		sessionId: "sess-1",
		path: "README.md",
		status: "unmodified",
		additions: 0,
		deletions: 0,
		size: 20,
		binary: false,
		deleted: false,
		content: "hello world\n",
		contentTruncated: false,
		diff: "",
		diffTruncated: false,
		...overrides,
	};
}

describe("ReadOnlyFileView", () => {
	it("captures a supported immutable commit from the center file view", () => {
		const accept=vi.fn(()=>true), remove=subscribeChatComposerReferences("sess-1",accept);
		const hook=vi.spyOn(codeSelection,"useCodeSelection");
		const sha="a".repeat(40);
		const view=render(<ReadOnlyFileView annotation={annotation()} detail={baseDetail()} sessionId="sess-1" source={{kind:"snapshot",label:"Commit",commitShas:[sha]}}/>);
		const args=hook.mock.lastCall!;
		expect(args[2]).toBe(true);
		const host=document.createElement("div");
		act(()=>{args[1]({host,point:{x:0,y:0},dragging:false,range:{start:1,end:1},rows:[{kind:"context",oldNo:1,newNo:1,text:"captured();"}],snapshot:{anchor:{column:host,row:host,rowIndex:0,offset:0,text:"captured();",rowCount:1},focus:{column:host,row:host,rowIndex:0,offset:0,text:"captured();",rowCount:1},rows:[]}})});
		expect(accept).toHaveBeenCalledWith(expect.objectContaining({commitSha:sha,source:{kind:"workspace"},scope:"committed"}));
		view.unmount();hook.mockRestore();remove();
	});
	it("opens a note on an unpublished artifact's selected lines, instead of a chat reference", () => {
		const hook=vi.spyOn(codeSelection,"useCodeSelection");
		const begin=vi.fn();
		const view=render(<ReadOnlyFileView annotation={annotation({begin,add:vi.fn()})} detail={baseDetail({path:"app.ts",content:"one();\ntwo();\nthree();\n"})} sessionId="sess-1" source={{kind:"artifact",rawUrl:"http://x/app.ts"}}/>);
		const args=hook.mock.lastCall!;
		expect(args[2]).toBe(true);
		const host=document.createElement("div");
		let asked: boolean|void=false;
		act(()=>{asked=args[1]({host,point:{x:0,y:0},dragging:false,range:{start:3,end:2},rows:[],snapshot:{anchor:{column:host,row:host,rowIndex:1,offset:4,text:"three();",rowCount:3},focus:{column:host,row:host,rowIndex:0,offset:3,text:"two();",rowCount:3},rows:[{text:"two();"},{text:"three();"}]}} as never)});
		expect(asked).toBe(true);
		expect(begin).toHaveBeenCalledWith(expect.objectContaining({path:"app.ts",side:"file",line:2,endLine:3,lineText:"two();\nthree();",copyText:"();\nthre",surface:"focused"}));
		view.unmount();hook.mockRestore();
	});
	it("opens the note box once lines are selected in an unpublished artifact, with no Ask in chat step", () => {
		let current: codeSelection.CodeSelection | null = null;
		const listeners = new Set<() => void>();
		const source = { get: () => current, set: vi.fn(), subscribe: (listener: () => void) => { listeners.add(listener); return () => void listeners.delete(listener); } };
		const ask = vi.fn(() => true);
		const hook = vi.spyOn(codeSelection, "useCodeSelection").mockReturnValue({ source, ask, dismiss: vi.fn() });
		const select = (dragging: boolean) => act(() => {
			current = { dragging, range: { start: 1, end: 2 } } as codeSelection.CodeSelection;
			for (const listener of listeners) listener();
		});
		const view = render(<ReadOnlyFileView annotation={annotation({ add: vi.fn() })} detail={baseDetail({ path: "app.ts", content: "one();\ntwo();\n" })} sessionId="sess-1" source={{ kind: "artifact", rawUrl: "http://x/app.ts" }} />);
		select(true);
		expect(ask).not.toHaveBeenCalled();
		select(false);
		expect(ask).toHaveBeenCalledOnce();
		expect(screen.queryByRole("button", { name: /Ask in chat/ })).not.toBeInTheDocument();
		view.unmount(); hook.mockRestore();
	});
	it("keeps the open note box, and what is written in it, when the same lines are selected again", () => {
		const hook=vi.spyOn(codeSelection,"useCodeSelection");
		const begin=vi.fn();
		const open={path:"app.ts",side:"file" as const,line:2,endLine:3,lineKind:"context" as const,lineText:"two();\nthree();",scope:"uncommitted" as const,surface:"focused" as const};
		const view=render(<ReadOnlyFileView annotation={annotation({begin,add:vi.fn(),targets:[open],draftFor:()=>"Rename these"})} detail={baseDetail({path:"app.ts",content:"one();\ntwo();\nthree();\n"})} scope="uncommitted" sessionId="sess-1" source={{kind:"artifact",rawUrl:"http://x/app.ts"}}/>);
		const args=hook.mock.lastCall!;
		const host=document.createElement("div");
		act(()=>{args[1]({host,point:{x:0,y:0},dragging:false,range:{start:2,end:3},rows:[],snapshot:{anchor:{column:host,row:host,rowIndex:0,offset:0,text:"",rowCount:1},focus:{column:host,row:host,rowIndex:0,offset:0,text:"",rowCount:1},rows:[]}} as never)});
		expect(begin).not.toHaveBeenCalled();
		act(()=>{args[1]({host,point:{x:0,y:0},dragging:false,range:{start:1,end:3},rows:[],snapshot:{anchor:{column:host,row:host,rowIndex:0,offset:0,text:"",rowCount:1},focus:{column:host,row:host,rowIndex:0,offset:0,text:"",rowCount:1},rows:[]}} as never)});
		expect(begin).toHaveBeenCalledWith(expect.objectContaining({line:1,endLine:3}));
		view.unmount();hook.mockRestore();
	});
	it("copies the selected lines from an open line note box, as the selection is gone", () => {
		const open={path:"app.ts",side:"file" as const,line:2,endLine:3,lineKind:"context" as const,lineText:"two();\nthree();",scope:"uncommitted" as const,surface:"focused" as const};
		const view=render(<ReadOnlyFileView annotation={annotation({add:vi.fn(),targets:[open]})} detail={baseDetail({path:"app.ts",content:"one();\ntwo();\nthree();\n"})} scope="uncommitted" sessionId="sess-1" source={{kind:"artifact",rawUrl:"http://x/app.ts"}}/>);
		const setData=vi.fn();
		fireEvent.copy(screen.getByRole("textbox"),{clipboardData:{setData}});
		expect(setData).toHaveBeenCalledWith("text/plain","two();\nthree();");
		view.unmount();
	});
	it("copies only the selected part of the lines from an open line note box", () => {
		const open={path:"app.ts",side:"file" as const,line:2,lineKind:"context" as const,lineText:"two(\"value\");",copyText:"\"value\"",scope:"uncommitted" as const,surface:"focused" as const};
		const view=render(<ReadOnlyFileView annotation={annotation({add:vi.fn(),targets:[open]})} detail={baseDetail({path:"app.ts",content:"one();\ntwo(\"value\");\n"})} scope="uncommitted" sessionId="sess-1" source={{kind:"artifact",rawUrl:"http://x/app.ts"}}/>);
		const setData=vi.fn();
		fireEvent.copy(screen.getByRole("textbox"),{clipboardData:{setData}});
		expect(setData).toHaveBeenCalledWith("text/plain","\"value\"");
		view.unmount();
	});
	it("keeps each open note box's own text when an earlier box closes", () => {
		const first={path:"app.ts",side:"file" as const,line:1,lineKind:"context" as const,lineText:"one();",scope:"uncommitted" as const,surface:"focused" as const};
		const second={...first,line:3,endLine:4,lineText:"three();\nfour();"};
		const drafts:Record<number,string>={1:"fix A",3:"fix B"};
		const model=(targets:typeof first[])=>annotation({targets,add:vi.fn(),draftFor:(target)=>drafts[target.line ?? 0] ?? ""});
		const detail=baseDetail({path:"app.ts",content:"one();\ntwo();\nthree();\nfour();\n"});
		const view=render(<ReadOnlyFileView annotation={model([first,second])} detail={detail} scope="uncommitted" sessionId="sess-1" source={{kind:"artifact",rawUrl:"http://x/app.ts"}}/>);
		expect(screen.getAllByRole("textbox").map((box)=>(box as HTMLTextAreaElement).value)).toEqual(["fix A","fix B"]);
		view.rerender(<ReadOnlyFileView annotation={model([second])} detail={detail} scope="uncommitted" sessionId="sess-1" source={{kind:"artifact",rawUrl:"http://x/app.ts"}}/>);
		expect(screen.getAllByRole("textbox").map((box)=>(box as HTMLTextAreaElement).value)).toEqual(["fix B"]);
		view.unmount();
	});
	it("gives the code view the same list of boxes until one opens or closes, as a new list redraws its rows mid-drag", () => {
		const first = { path: "app.ts", side: "file" as const, line: 1, lineKind: "context" as const, lineText: "one();", scope: "uncommitted" as const, surface: "focused" as const };
		const one = [first];
		const two = [first, { ...first, line: 3, lineText: "three();" }];
		const detail = baseDetail({ path: "app.ts", content: "one();\ntwo();\nthree();\n" });
		const shown = (targets: typeof one) => <ReadOnlyFileView annotation={annotation({ add: vi.fn(), targets })} detail={detail} scope="uncommitted" sessionId="sess-1" source={{ kind: "artifact", rawUrl: "http://x/app.ts" }} />;
		const view = render(shown(one));
		const before = annotationLists.at(-1);
		expect(before).toHaveLength(1);
		view.rerender(shown(one));
		expect(annotationLists.at(-1)).toBe(before);
		view.rerender(shown(two));
		expect(annotationLists.at(-1)).toHaveLength(2);
		view.unmount();
	});
	it("consumes a requested source line once per request key", async () => {
		lineScrollIntoView.mockClear();
		const onRevealLineConsumed = vi.fn();
		const { rerender } = render(
			<ReadOnlyFileView
				annotation={annotation()}
				detail={baseDetail()}
				onRevealLineConsumed={onRevealLineConsumed}
				revealLine={{ line: 120, requestKey: 1 }}
				sessionId="sess-1"
			/>,
		);
		await waitFor(() => expect(lineScrollIntoView).toHaveBeenCalledTimes(1));
		expect(onRevealLineConsumed).toHaveBeenCalledWith(1);

		rerender(
			<ReadOnlyFileView
				annotation={annotation()}
				detail={baseDetail()}
				onRevealLineConsumed={onRevealLineConsumed}
				revealLine={{ line: 120, requestKey: 1 }}
				sessionId="sess-1"
			/>,
		);
		await Promise.resolve();
		expect(lineScrollIntoView).toHaveBeenCalledTimes(1);

		rerender(
			<ReadOnlyFileView
				annotation={annotation()}
				detail={baseDetail()}
				onRevealLineConsumed={onRevealLineConsumed}
				revealLine={{ line: 120, requestKey: 2 }}
				sessionId="sess-1"
			/>,
		);
		await waitFor(() => expect(lineScrollIntoView).toHaveBeenCalledTimes(2));
		expect(onRevealLineConsumed).toHaveBeenLastCalledWith(2);
	});

	it("marks a revealed line, then clears the mark", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			render(
				<ReadOnlyFileView
					annotation={annotation()}
					detail={baseDetail()}
					revealLine={{ line: 120, requestKey: 1 }}
					sessionId="sess-1"
				/>,
			);
			await waitFor(() => expect(screen.getByTestId("pierre-file").dataset.selectedLines).toBe("120-120"));
			act(() => vi.advanceTimersByTime(REVEALED_LINE_HIGHLIGHT_MS));
			expect(screen.getByTestId("pierre-file").dataset.selectedLines).toBeUndefined();
		} finally {
			vi.useRealTimers();
		}
	});

	it("renders source through the wrapped Pierre/Shiki surface", () => {
		const { container } = render(<ReadOnlyFileView annotation={annotation()} detail={baseDetail()} sessionId="sess-1" />);
		expect(screen.getByText("hello world")).toBeInTheDocument();
		expect(container.querySelector(".ao-pierre-surface")).toHaveClass("select-text");
		expect(container.querySelector("[data-overflow]")).toHaveAttribute("data-overflow", "wrap");
		expect(container.querySelector("[data-overflow]")).toHaveAttribute("data-surface-css", expect.stringContaining("--diffs-bg: var(--ao-file-canvas, var(--color-bg-primary))"));
	});

	it("passes the opened path to Shiki for language inference", () => {
		render(
			<ReadOnlyFileView
				annotation={annotation()}
				detail={baseDetail({ content: '{"enabled": true}', path: "frontend/package.json" })}
				sessionId="sess-1"
			/>,
		);
		expect(screen.getByText('{"enabled": true}').closest("[data-file-name]")).toHaveAttribute("data-file-name", "frontend/package.json");
	});

	it("starts inline feedback from the file gutter", () => {
		const model = annotation();
		const { container } = render(<ReadOnlyFileView annotation={model} detail={baseDetail()} sessionId="sess-1" />);
		expect(container.querySelector("[data-gutter-enabled]")).toHaveAttribute("data-gutter-enabled", "true");
		screen.getByRole("button", { name: "Add feedback" }).click();
		expect(model.begin).toHaveBeenCalledWith(expect.objectContaining({ path: "README.md", side: "file", line: 1, lineText: "hello world" }));
	});

	it("uses Pierre edit mode and reports its syntax-aware document", () => {
		const onEditChange = vi.fn();
		const { container } = render(<ReadOnlyFileView annotation={annotation()} detail={baseDetail()} editing onEditChange={onEditChange} sessionId="sess-1" />);
		expect(container.querySelector("[data-edit]"))?.toHaveAttribute("data-edit", "true");
		screen.getByRole("button", { name: "type edit" }).click();
		expect(onEditChange).toHaveBeenCalledWith("edited\n");
	});

	it("uses a unique editor state key when the same file is open in two panes", () => {
		const detail = baseDetail({ path: "src/App.tsx" });
		const { container } = render(
			<>
				<ReadOnlyFileView annotation={annotation()} detail={detail} editing sessionId="sess-1" />
				<ReadOnlyFileView annotation={annotation()} detail={detail} editing sessionId="sess-1" />
			</>,
		);
		const keys = Array.from(container.querySelectorAll("[data-edit-state-key]"), (element) => element.getAttribute("data-edit-state-key"));
		expect(keys).toHaveLength(2);
		expect(new Set(keys).size).toBe(2);
	});

	it("shows an image preview for a binary image file instead of a placeholder", () => {
		render(
			<ReadOnlyFileView
				annotation={annotation()}
				detail={baseDetail({ binary: true, content: "", path: "logo.png", imageMediaType: "image/png" })}
				sessionId="sess-1"
			/>,
		);
		const img = screen.getByRole("img");
		expect(img).toHaveAttribute("src", expect.stringContaining("/api/v1/sessions/sess-1/workspace/file/blob"));
		expect(img).toHaveAttribute("src", expect.stringContaining("side=after"));
	});

	it("loads remote images through the selected host proxy and not local when offline", () => {
		baseUrlForHostMock.mockImplementation((hostId: string) => hostId === "host-a" ? "http://127.0.0.1:4000/token-a" : undefined);
		const detail = baseDetail({ binary: true, content: "", path: "logo.png", imageMediaType: "image/png" });
		const { rerender } = render(<ReadOnlyFileView annotation={annotation()} detail={detail} hostId="host-a" sessionId="same-id" />);
		expect(screen.getByRole("img")).toHaveAttribute("src", expect.stringContaining("http://127.0.0.1:4000/token-a/api/v1/sessions/same-id/"));
		rerender(<ReadOnlyFileView annotation={annotation()} detail={detail} hostId="offline" sessionId="same-id" />);
		expect(screen.getByRole("img")).not.toHaveAttribute("src");
	});

	it("reveals an unsupported ZIP artifact using the existing native action", async () => {
		const open = vi.spyOn(aoBridge.editorHandoff, "openArtifacts").mockResolvedValue({ id: "file-manager", kind: "file_manager", name: "Finder" });
		const client = new QueryClient();
		render(<QueryClientProvider client={client}><ReadOnlyFileView annotation={annotation()} detail={baseDetail({ binary: true, content: "", path: "exports/report.ZIP" })} sessionId="sess-1" source={{ kind: "artifact" }} /></QueryClientProvider>);
		expect(screen.getByText("Preview isn't available for .ZIP files.")).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: /^Show in/ }));
		await waitFor(() => expect(open).toHaveBeenCalledWith({ sessionId: "sess-1", path: "exports/report.ZIP", targetId: "file-manager" }));
		open.mockRestore();
	});

	it("opens a local binary artifact in the system's app from the artifacts folder", async () => {
		const open = vi.spyOn(aoBridge.localFile, "openInDefaultApp").mockResolvedValue({ outcome: "opened" });
		const client = new QueryClient();
		render(<QueryClientProvider client={client}><ReadOnlyFileView annotation={annotation()} detail={baseDetail({ binary: true, content: "", path: "exports/report.docx" })} sessionId="sess-1" source={{ kind: "artifact" }} /></QueryClientProvider>);
		expect(screen.getByRole("button", { name: /^Show in/ })).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Open in default app" }));
		await waitFor(() => expect(open).toHaveBeenCalledWith({ sessionId: "sess-1", path: "exports/report.docx", root: "artifact" }));
		open.mockRestore();
	});

	it("explains a reveal failure and clears it when another artifact opens", async () => {
		const open = vi.spyOn(aoBridge.editorHandoff, "openArtifacts").mockRejectedValue(new Error("This session has no artifacts folder yet."));
		const client = new QueryClient();
		const view = (path: string) => <QueryClientProvider client={client}><ReadOnlyFileView annotation={annotation()} detail={baseDetail({ binary: true, content: "", path })} sessionId="sess-1" source={{ kind: "artifact" }} /></QueryClientProvider>;
		const { rerender } = render(view("report.zip"));
		fireEvent.click(screen.getByRole("button", { name: /^Show in/ }));
		expect(await screen.findByRole("alert")).toHaveTextContent("This session has no artifacts folder yet.");
		rerender(view("archive"));
		expect(screen.getByText("Preview isn't available for this file type.")).toBeInTheDocument();
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		open.mockRestore();
	});

	it.each(["remote", "cloud"])("does not offer a local reveal for a %s artifact", (location) => {
		const client = new QueryClient();
		render(<QueryClientProvider client={client}><ReadOnlyFileView annotation={annotation()} detail={baseDetail({ binary: true, content: "", path: "report.zip" })} hostId={location === "remote" ? "remote-1" : undefined} sessionId="sess-1" source={{ kind: "artifact", cloud: location === "cloud" }} /></QueryClientProvider>);
		expect(screen.getByText("Preview isn't available for .zip files.")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /^Show in/ })).not.toBeInTheDocument();
	});

	it("shows a binary placeholder with an Open in default app button for a local workspace binary file", async () => {
		const openDefault = vi.spyOn(aoBridge.localFile, "openInDefaultApp").mockResolvedValue({ outcome: "opened" });
		try {
			render(<ReadOnlyFileView annotation={annotation()} detail={baseDetail({ binary: true, content: "", path: "docs/spec.docx" })} sessionId="sess-1" />);
			expect(screen.getByText("Binary file preview is not available.")).toBeInTheDocument();
			fireEvent.click(screen.getByRole("button", { name: "Open in default app" }));
			await waitFor(() => expect(openDefault).toHaveBeenCalledWith({ sessionId: "sess-1", path: "docs/spec.docx" }));
		} finally {
			openDefault.mockRestore();
		}
	});

	it("draws a long file's start first, but never gives an editor less than the whole file", async () => {
		const content = "const a = 1;\n".repeat(5_000);
		const show = (editing: boolean) => <ReadOnlyFileView annotation={annotation()} detail={baseDetail({ content, path: "app.ts" })} editing={editing} sessionId="sess-1" source={{ kind: "artifact" }} />;
		drawnContents.length = 0;
		const { unmount } = render(show(false));
		expect(drawnContents[0]!.length).toBeLessThan(content.length);
		await waitFor(() => expect(drawnContents.at(-1)).toBe(content));
		unmount();
		drawnContents.length = 0;
		render(show(true));
		expect(new Set(drawnContents)).toEqual(new Set([content]));
	});

	it("gives a file cut short no cache key, as its fingerprint is empty and one key would show another's text", async () => {
		const show = (path: string, content: string) => <ReadOnlyFileView annotation={annotation()} detail={baseDetail({ content, contentTruncated: true, fileFingerprint: "", path, workspaceVersion: "" })} firstPart sessionId="sess-1" source={{ kind: "artifact" }} />;
		drawnKeys.length = 0;
		const { rerender } = render(show("app.ts", "const a = 1;\n".repeat(5_000)));
		await waitFor(() => expect(drawnContents.at(-1)).toHaveLength(65_000));
		rerender(show("app.ts", "const b = 2;\n".repeat(5_000)));
		rerender(show("other.ts", "const c = 3;\n".repeat(5_000)));
		expect(new Set(drawnKeys)).toEqual(new Set([undefined]));
	});

	it("shows a too-large fallback instead of attempting to render truncated content", () => {
		render(<ReadOnlyFileView annotation={annotation()} detail={baseDetail({ contentTruncated: true, size: 5_000_000 })} sessionId="sess-1" />);
		expect(screen.getByText(/too large to preview/i)).toBeInTheDocument();
	});
});
