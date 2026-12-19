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

	// A Cloud task whose control plane takes no files still reaches a page's own rows (its secrets).
	it("keeps + for a page's own rows where files cannot be attached, with Files off", async () => {
		const onSelect = vi.fn();
		const { rerender } = render(<ChatComposer onSend={vi.fn()} artifactPicker addMenuItems={<button type="button" role="menuitem" onClick={onSelect}>Page row</button>} />, { wrapper: Providers });
		expect(screen.queryByRole("button", { name: "Add" })).toBeNull();
		rerender(<ChatComposer onSend={vi.fn()} artifactPicker addMenuWithoutFiles addMenuItems={<button type="button" role="menuitem" onClick={onSelect}>Page row</button>} />);
		await userEvent.click(screen.getByRole("button", { name: "Add" }));
		expect(await screen.findByRole("menuitem", { name: /Files/ })).toHaveAttribute("aria-disabled", "true");
		expect(screen.getByRole("menuitem", { name: /Artifacts/ })).toHaveAttribute("aria-disabled", "true");
		await userEvent.click(screen.getByRole("menuitem", { name: "Page row" }));
		expect(onSelect).toHaveBeenCalled();
	});

	it("attaches a picked artifact as a file with the message", async () => {
		const onSend = vi.fn();
		render(<ChatComposer draftSessionId="composer-artifact-pick" onSend={onSend} holdAttachments artifactPicker />, { wrapper: Providers });
		await userEvent.click(screen.getByRole("button", { name: "Add" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: /Artifacts/ }));
		await userEvent.click(await screen.findByRole("menuitem", { name: /notes\.md/ }));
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
		await userEvent.click(await screen.findByRole("menuitem", { name: /notes\.md/ }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't add notes.md");
		// Typing (a key press in the box) clears the stale error.
		fireEvent.keyDown(screen.getByLabelText("Message the agent"), { key: "x" });
		await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
	});

	it("waits for an artifact still being read before sending", async () => {
		let finish!: (response: Response) => void;
		vi.mocked(globalThis.fetch).mockImplementation(() => new Promise<Response>((resolve) => { finish = resolve; }));
		const onSend = vi.fn();
		render(<ChatComposer draftSessionId="composer-artifact-slow" onSend={onSend} holdAttachments artifactPicker />, { wrapper: Providers });
		await userEvent.click(screen.getByRole("button", { name: "Add" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: /Artifacts/ }));
		await userEvent.click(await screen.findByRole("menuitem", { name: /notes\.md/ }));
		expect(await screen.findByRole("status", { name: "Attaching notes.md" })).toBeInTheDocument();

		await typeInLexicalEditor(screen.getByLabelText("Message the agent"), "summarise");
		await userEvent.click(screen.getByLabelText("Message the agent"));
		await userEvent.keyboard("{Enter}");
		expect(onSend).not.toHaveBeenCalled();
		finish(new Response("# hello", { headers: { "content-type": "text/markdown" } }));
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
		await userEvent.click(await screen.findByRole("menuitem", { name: /notes\.md/ }));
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

	it("keeps the error for an artifact that could not be read when others in the batch attach", async () => {
		mocks.groups[0]!.rows.push({ ...mocks.groups[0]!.rows[0]!, path: "out/broken.md", name: "broken.md", rawUrl: "http://127.0.0.1:1/raw/broken.md" });
		vi.mocked(globalThis.fetch).mockImplementation(async (input) => String(input).endsWith("/broken.md")
			? new Response("", { status: 500 })
			: new Response("# hello", { headers: { "content-type": "text/markdown" } }));
		// Browse all's list is virtualized: give it room to render rows.
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			const height = this.id === "artifact-browse-list" ? 600 : 44;
			return { top: 0, left: 0, right: 500, bottom: height, width: 500, height, x: 0, y: 0, toJSON() { return this; } } as DOMRect;
		});
		vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600);
		vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(500);
		render(<ChatComposer draftSessionId="composer-artifact-partial" onSend={vi.fn()} holdAttachments artifactPicker />, { wrapper: Providers });
		await userEvent.click(screen.getByRole("button", { name: "Add" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: /Artifacts/ }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Browse all artifacts…" }));
		const list = await screen.findByRole("listbox");
		const options = await within(list).findAllByRole("option");
		for (const option of options) await userEvent.click(option);
		await userEvent.click(screen.getByRole("button", { name: "Add 2" }));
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
		await userEvent.click(await screen.findByRole("menuitem", { name: /notes\.md/ }));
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
		await userEvent.click(await screen.findByRole("menuitem", { name: /notes\.md/ }));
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
		for (const name of [/broken\.md/, /notes\.md/]) {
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
