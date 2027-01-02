import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Activity, type ReactNode } from "react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ArtifactGroup } from "../../lib/artifacts";
import { TooltipProvider } from "../ui/tooltip";
import { lexicalEditorText, typeInLexicalEditor } from "../../test/lexical";
import { ChatComposer } from "./ChatComposer";

const mocks = vi.hoisted(() => ({ groups: [] as ArtifactGroup[] }));

vi.mock("../../hooks/useAllArtifacts", () => ({
	useAllArtifacts: () => ({ groups: mocks.groups, pending: false }),
}));
vi.mock("../../hooks/useCloudCp", () => ({
	useCloudCp: () => ({ client: {}, ready: false, baseUrl: "", userId: "" }),
}));

// An artifact's tile draws its thumbnail, which may ask the Cloud for access.
let queryClient: QueryClient;
function Providers({ children }: { children: ReactNode }) {
	return (
		<QueryClientProvider client={queryClient}>
			<TooltipProvider>{children}</TooltipProvider>
		</QueryClientProvider>
	);
}

beforeEach(() => {
	queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	// The thumbnail waits to be on screen; jsdom has no IntersectionObserver.
	vi.stubGlobal("IntersectionObserver", class {
		observe() {}
		unobserve() {}
		disconnect() {}
		takeRecords() { return []; }
	});
	window.localStorage.clear();
	mocks.groups = [{
		id: "p1",
		name: "acme-web",
		isScratchpad: false,
		cloud: false,
		rows: [{ path: "out/notes.md", name: "notes.md", kind: "markdown", updatedAt: new Date().toISOString(), sessionId: "s9", sessionTitle: "Docs", projectId: "p1", rawUrl: "http://127.0.0.1:1/raw/notes.md" }],
	}];
	vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("# hello", { headers: { "content-type": "text/markdown" } }));
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("ChatComposer artifact picker", () => {
	it("keeps the plain attach button without the picker", () => {
		render(<ChatComposer onSend={vi.fn()} onStageAttachments={vi.fn()} />, { wrapper: Providers });
		expect(screen.getByRole("button", { name: "Attach a file" })).toBeInTheDocument();
	});

	it("attaches a picked artifact as a file with the message", async () => {
		const onSend = vi.fn();
		render(<ChatComposer draftSessionId="composer-artifact-pick" onSend={onSend} holdAttachments artifactPicker />, { wrapper: Providers });
		await userEvent.click(screen.getByRole("button", { name: "Add" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: /Artifacts/ }));
		await userEvent.click(await screen.findByRole("menuitem", { name: /Notes/ }));
		await screen.findByLabelText("Remove notes.md");
		expect(globalThis.fetch).toHaveBeenCalledWith("http://127.0.0.1:1/raw/notes.md", expect.anything());

		await typeInLexicalEditor(screen.getByLabelText("Message the agent"), "summarise");
		await userEvent.click(screen.getByLabelText("Message the agent"));
		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
		expect(onSend.mock.calls[0]?.[1]).toEqual([{ mimeType: "text/markdown", data: btoa("# hello"), name: "notes.md" }]);
	});

	it("says which artifact could not be read", async () => {
		vi.mocked(globalThis.fetch).mockImplementation(async () => new Response("", { status: 500 }));
		render(<ChatComposer draftSessionId="composer-artifact-fail" onSend={vi.fn()} holdAttachments artifactPicker />, { wrapper: Providers });
		await userEvent.click(screen.getByRole("button", { name: "Add" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: /Artifacts/ }));
		await userEvent.click(await screen.findByRole("menuitem", { name: /Notes/ }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't add notes.md");
		// Typing (a key press in the box) clears the stale error.
		fireEvent.keyDown(screen.getByLabelText("Message the agent"), { key: "x" });
		await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
	});

	async function holdNotesRead() {
		const read = Promise.withResolvers<Response>();
		vi.mocked(globalThis.fetch).mockReturnValue(read.promise);
		await userEvent.click(screen.getByRole("button", { name: "Add" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: /Artifacts/ }));
		await userEvent.click(await screen.findByRole("menuitem", { name: /Notes/ }));
		await screen.findByRole("status", { name: "Attaching notes.md" });
		return () => read.resolve(new Response("# hello", { headers: { "content-type": "text/markdown" } }));
	}

	const pickFiles = (...names: string[]) => fireEvent.change(document.querySelector('input[type="file"]')!, {
		target: { files: names.map((name) => new File(["text"], name, { type: "text/plain" })) },
	});

	it("reserves a slot for a reading artifact across overlapping file selections", async () => {
		const onSend = vi.fn();
		render(<ChatComposer draftSessionId="artifact-slots" onSend={onSend} holdAttachments artifactPicker />, { wrapper: Providers });
		pickFiles("1.txt", "2.txt", "3.txt", "4.txt", "5.txt", "6.txt");
		await screen.findByLabelText("Remove 6.txt");
		const finish = await holdNotesRead();
		pickFiles("7.txt", "8.txt");
		await screen.findByLabelText("Remove 7.txt");
		expect(screen.queryByLabelText("Remove 8.txt")).toBeNull();
		expect(screen.getByRole("alert")).toHaveTextContent("You can attach up to 8 files.");
		fireEvent.keyDown(screen.getByLabelText("Message the agent"), { key: "Enter" });
		finish();
		await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
		expect(onSend.mock.calls[0]?.[1].map((file: File) => file.name)).toEqual([
			"1.txt", "2.txt", "3.txt", "4.txt", "5.txt", "6.txt", "7.txt", "notes.md",
		]);
	});

	it("keeps the draft when a queued file fails during an artifact read", async () => {
		const onSend = vi.fn();
		const first = Promise.withResolvers<string[]>();
		const stage = vi.fn().mockReturnValueOnce(first.promise).mockRejectedValueOnce(new Error("offline"))
			.mockResolvedValueOnce([".ao/attachments/notes.md"]);
		render(<ChatComposer draftSessionId="artifact-queue" onSend={onSend} onStageAttachments={stage} artifactPicker />, { wrapper: Providers });
		const field = screen.getByLabelText("Message the agent");
		await typeInLexicalEditor(field, "summarise");
		const finish = await holdNotesRead();
		pickFiles("first.txt");
		await waitFor(() => expect(stage).toHaveBeenCalledOnce());
		pickFiles("second.txt");
		fireEvent.keyDown(field, { key: "Enter" });
		first.resolve([".ao/attachments/first.txt"]);
		await screen.findByRole("alert");
		finish();
		await waitFor(() => expect(screen.getByLabelText("Send message")).toBeEnabled());
		expect(onSend).not.toHaveBeenCalled();
		expect(screen.getByRole("alert")).toHaveTextContent("second.txt");
		expect(screen.getByLabelText("Remove notes.md")).toBeInTheDocument();
		expect(screen.getByLabelText("Remove first.txt")).toBeInTheDocument();
		expect(lexicalEditorText(field)).toBe("summarise");
	});

	it("stops a waiting send when an artifact reads successfully but fails staging", async () => {
		const onSend = vi.fn();
		const stage = vi.fn().mockRejectedValue(new Error("offline"));
		render(<ChatComposer draftSessionId="artifact-stage" onSend={onSend} onStageAttachments={stage} artifactPicker />, { wrapper: Providers });
		const field = screen.getByLabelText("Message the agent");
		await typeInLexicalEditor(field, "summarise");
		const finish = await holdNotesRead();
		fireEvent.keyDown(field, { key: "Enter" });
		finish();
		await screen.findByRole("alert");
		await waitFor(() => expect(screen.getByLabelText("Send message")).toBeEnabled());
		expect(onSend).not.toHaveBeenCalled();
		expect(lexicalEditorText(field)).toBe("summarise");
	});

	it("waits for an artifact still being read before sending", async () => {
		const onSend = vi.fn();
		render(<ChatComposer draftSessionId="composer-artifact-slow" onSend={onSend} holdAttachments artifactPicker />, { wrapper: Providers });
		const finish = await holdNotesRead();
		await typeInLexicalEditor(screen.getByLabelText("Message the agent"), "summarise");
		await userEvent.click(screen.getByLabelText("Message the agent"));
		await userEvent.keyboard("{Enter}");
		expect(onSend).not.toHaveBeenCalled();
		finish();
		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
		expect(onSend.mock.calls[0]?.[1]).toEqual([{ mimeType: "text/markdown", data: btoa("# hello"), name: "notes.md" }]);
	});

	it("reopens the + menu on its own rows after an artifact was added", async () => {
		render(<ChatComposer draftSessionId="composer-artifact-reopen" onSend={vi.fn()} holdAttachments artifactPicker />, { wrapper: Providers });
		await userEvent.click(screen.getByRole("button", { name: "Add" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: /Artifacts/ }));
		const search = await screen.findByRole("searchbox", { name: "Search artifacts" });
		await userEvent.type(search, "notes{Enter}");
		await screen.findByLabelText("Remove notes.md");
		await userEvent.click(screen.getByRole("button", { name: "Add" }));
		expect(await screen.findByRole("menuitem", { name: /Files/ })).toBeInTheDocument();
	});

	it("stops the send and keeps the draft when an artifact it waited for can't be read", async () => {
		let fail!: () => void;
		vi.mocked(globalThis.fetch).mockImplementation(() => new Promise<Response>((resolve) => { fail = () => resolve(new Response("", { status: 500 })); }));
		const onSend = vi.fn();
		render(<ChatComposer draftSessionId="composer-artifact-send-fail" onSend={onSend} holdAttachments artifactPicker />, { wrapper: Providers });
		await userEvent.click(screen.getByRole("button", { name: "Add" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: /Artifacts/ }));
		await userEvent.click(await screen.findByRole("menuitem", { name: /Notes/ }));
		const field = screen.getByLabelText("Message the agent");
		await userEvent.click(field);
		await typeInLexicalEditor(field, "summarise");
		await userEvent.click(field);
		await userEvent.keyboard("{Enter}");
		await act(async () => fail());
		expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't add notes.md");
		expect(onSend).not.toHaveBeenCalled();
		expect(lexicalEditorText(screen.getByLabelText("Message the agent"))).toBe("summarise");
	});

	async function pickBothArtifacts() {
		// Browse all's list is virtualized: give it room to render rows.
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			const height = this.id === "artifact-browse-list" ? 600 : 44;
			return { top: 0, left: 0, right: 500, bottom: height, width: 500, height, x: 0, y: 0, toJSON() { return this; } } as DOMRect;
		});
		vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600);
		vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(500);
		await userEvent.click(screen.getByRole("button", { name: "Add" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: /Artifacts/ }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Browse all artifacts…" }));
		const list = await screen.findByRole("listbox");
		const options = await within(list).findAllByRole("option");
		for (const option of options) await userEvent.click(option);
		await userEvent.click(screen.getByRole("button", { name: "Add 2" }));
	}

	it("sends the surviving artifact once when its sibling was cancelled before Enter", async () => {
		mocks.groups[0]!.rows.push({ ...mocks.groups[0]!.rows[0]!, path: "out/keep.md", name: "keep.md", rawUrl: "http://127.0.0.1:1/raw/keep.md" });
		const onSend = vi.fn();
		const upload = Promise.withResolvers<string[]>();
		const stage = vi.fn((_batch: { name?: string }[]) => upload.promise);
		render(<ChatComposer draftSessionId="artifact-cancel" onSend={onSend} onStageAttachments={stage} artifactPicker />, { wrapper: Providers });
		const field = screen.getByLabelText("Message the agent");
		await typeInLexicalEditor(field, "summarise");
		await pickBothArtifacts();
		await waitFor(() => expect(stage).toHaveBeenCalledOnce());
		fireEvent.click(screen.getByLabelText("Cancel attaching notes.md"));
		fireEvent.keyDown(field, { key: "Enter" });
		expect(onSend).not.toHaveBeenCalled();
		upload.resolve(stage.mock.calls[0]![0].map((file) => `.ao/attachments/${file.name}`));
		await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
		expect(onSend.mock.calls[0]![0]).toContain("keep.md");
		expect(onSend.mock.calls[0]![0]).not.toContain("notes.md");
	});

	it("keeps the error for an artifact that could not be read when others in the batch attach", async () => {
		mocks.groups[0]!.rows.push({ ...mocks.groups[0]!.rows[0]!, path: "out/broken.md", name: "broken.md", rawUrl: "http://127.0.0.1:1/raw/broken.md" });
		vi.mocked(globalThis.fetch).mockImplementation(async (input) => String(input).endsWith("/broken.md")
			? new Response("", { status: 500 })
			: new Response("# hello", { headers: { "content-type": "text/markdown" } }));
		render(<ChatComposer draftSessionId="composer-artifact-partial" onSend={vi.fn()} holdAttachments artifactPicker />, { wrapper: Providers });
		await pickBothArtifacts();
		await screen.findByLabelText("Remove notes.md");
		// The one that attached doesn't hide the one that didn't.
		expect(screen.getByRole("alert")).toHaveTextContent("Couldn't add broken.md");
	});

	it("attaches a read that lands while the chat is hidden once it shows again", async () => {
		let finish!: () => void;
		vi.mocked(globalThis.fetch).mockImplementation(() => new Promise<Response>((resolve) => { finish = () => resolve(new Response("# hello", { headers: { "content-type": "text/markdown" } })); }));
		const ui = (mode: "visible" | "hidden") => (
			<Providers>
				<Activity mode={mode}>
					<ChatComposer draftSessionId="composer-artifact-hidden" onSend={vi.fn()} holdAttachments artifactPicker />
				</Activity>
			</Providers>
		);
		const view = render(ui("visible"));
		await userEvent.click(screen.getByRole("button", { name: "Add" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: /Artifacts/ }));
		await userEvent.click(await screen.findByRole("menuitem", { name: /Notes/ }));
		view.rerender(ui("hidden"));
		await act(async () => finish());
		view.rerender(ui("visible"));
		await screen.findByLabelText("Remove notes.md");
		expect(screen.queryByRole("status", { name: "Attaching notes.md" })).toBeNull();
	});

	it("stops a waiting send when its read lands while the chat is hidden, and says why on return", async () => {
		let fail!: () => void;
		vi.mocked(globalThis.fetch).mockImplementation(() => new Promise<Response>((resolve) => { fail = () => resolve(new Response("", { status: 500 })); }));
		const onSend = vi.fn();
		const ui = (mode: "visible" | "hidden") => (
			<Providers>
				<Activity mode={mode}>
					<ChatComposer draftSessionId="composer-artifact-hidden-send" onSend={onSend} holdAttachments artifactPicker />
				</Activity>
			</Providers>
		);
		const view = render(ui("visible"));
		await userEvent.click(screen.getByRole("button", { name: "Add" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: /Artifacts/ }));
		await userEvent.click(await screen.findByRole("menuitem", { name: /Notes/ }));
		const field = screen.getByLabelText("Message the agent");
		await typeInLexicalEditor(field, "summarise");
		await userEvent.click(field);
		await userEvent.keyboard("{Enter}");
		view.rerender(ui("hidden"));
		await act(async () => fail());
		view.rerender(ui("visible"));
		expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't add notes.md");
		expect(onSend).not.toHaveBeenCalled();
		expect(lexicalEditorText(screen.getByLabelText("Message the agent"))).toBe("summarise");
	});

	it("shows a hidden batch's read error on return after its other artifact attaches", async () => {
		mocks.groups[0]!.rows.push({ ...mocks.groups[0]!.rows[0]!, path: "out/broken.md", name: "broken.md", rawUrl: "http://127.0.0.1:1/raw/broken.md" });
		const answers: Array<() => void> = [];
		vi.mocked(globalThis.fetch).mockImplementation((input) => new Promise<Response>((resolve) => {
			answers.push(() => resolve(String(input).endsWith("/broken.md")
				? new Response("", { status: 500 })
				: new Response("# hello", { headers: { "content-type": "text/markdown" } })));
		}));
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			const height = this.id === "artifact-browse-list" ? 600 : 44;
			return { top: 0, left: 0, right: 500, bottom: height, width: 500, height, x: 0, y: 0, toJSON() { return this; } } as DOMRect;
		});
		vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600);
		vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(500);
		const ui = (mode: "visible" | "hidden") => (
			<Providers>
				<Activity mode={mode}>
					<ChatComposer draftSessionId="composer-artifact-hidden-batch" onSend={vi.fn()} holdAttachments artifactPicker />
				</Activity>
			</Providers>
		);
		const view = render(ui("visible"));
		// Picked one at a time, so each read lands as its own deferred batch.
		for (const name of [/^Broken/, /^Notes/]) {
			await userEvent.click(screen.getByRole("button", { name: "Add" }));
			await userEvent.click(await screen.findByRole("menuitem", { name: /Artifacts/ }));
			await userEvent.click(await screen.findByRole("menuitem", { name }));
		}
		view.rerender(ui("hidden"));
		await act(async () => { for (const answer of answers) answer(); });
		view.rerender(ui("visible"));
		await screen.findByLabelText("Remove notes.md");
		expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't add broken.md");
	});
});
