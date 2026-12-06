import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ArtifactGroup } from "../../lib/artifacts";
import { TooltipProvider } from "../ui/tooltip";
import { ChatComposer } from "./ChatComposer";

const mocks = vi.hoisted(() => ({ groups: [] as ArtifactGroup[] }));

vi.mock("../../hooks/useAllArtifacts", () => ({
	useAllArtifacts: () => ({ groups: mocks.groups, workspaceQuery: { isLoading: false } }),
}));
vi.mock("../../hooks/useCloudCp", () => ({
	useCloudCp: () => ({ client: {}, ready: false, baseUrl: "", userId: "" }),
}));

beforeEach(() => {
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

afterEach(() => vi.restoreAllMocks());

describe("ChatComposer artifact picker", () => {
	it("keeps the plain attach button without the picker", () => {
		render(<ChatComposer onSend={vi.fn()} onStageAttachments={vi.fn()} />, { wrapper: TooltipProvider });
		expect(screen.getByRole("button", { name: "Attach a file" })).toBeInTheDocument();
	});

	it("attaches a picked artifact as a file with the message", async () => {
		const onSend = vi.fn();
		render(<ChatComposer draftSessionId="composer-artifact-pick" onSend={onSend} holdAttachments artifactPicker />, { wrapper: TooltipProvider });
		await userEvent.click(screen.getByRole("button", { name: "Add" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: /Artifacts/ }));
		await userEvent.click(await screen.findByRole("menuitem", { name: /notes\.md/ }));
		await screen.findByLabelText("Remove notes.md");
		expect(globalThis.fetch).toHaveBeenCalledWith("http://127.0.0.1:1/raw/notes.md", expect.anything());

		await userEvent.click(screen.getByLabelText("Message the agent"));
		await userEvent.keyboard("summarise{Enter}");
		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
		expect(onSend.mock.calls[0]?.[1]).toEqual([{ mimeType: "text/markdown", data: btoa("# hello"), name: "notes.md" }]);
	});

	it("says which artifact could not be read", async () => {
		vi.mocked(globalThis.fetch).mockImplementation(async () => new Response("", { status: 500 }));
		render(<ChatComposer draftSessionId="composer-artifact-fail" onSend={vi.fn()} holdAttachments artifactPicker />, { wrapper: TooltipProvider });
		await userEvent.click(screen.getByRole("button", { name: "Add" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: /Artifacts/ }));
		await userEvent.click(await screen.findByRole("menuitem", { name: /notes\.md/ }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't add notes.md");
		// Typing clears the stale error.
		await userEvent.click(screen.getByLabelText("Message the agent"));
		await userEvent.keyboard("x");
		await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
	});

	it("waits for an artifact still being read before sending", async () => {
		let finish!: (response: Response) => void;
		vi.mocked(globalThis.fetch).mockImplementation(() => new Promise<Response>((resolve) => { finish = resolve; }));
		const onSend = vi.fn();
		render(<ChatComposer draftSessionId="composer-artifact-slow" onSend={onSend} holdAttachments artifactPicker />, { wrapper: TooltipProvider });
		await userEvent.click(screen.getByRole("button", { name: "Add" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: /Artifacts/ }));
		await userEvent.click(await screen.findByRole("menuitem", { name: /notes\.md/ }));
		expect(await screen.findByRole("status")).toHaveTextContent("Adding artifacts (1)");

		await userEvent.click(screen.getByLabelText("Message the agent"));
		await userEvent.keyboard("summarise{Enter}");
		expect(onSend).not.toHaveBeenCalled();
		finish(new Response("# hello", { headers: { "content-type": "text/markdown" } }));
		await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
		expect(onSend.mock.calls[0]?.[1]).toEqual([{ mimeType: "text/markdown", data: btoa("# hello"), name: "notes.md" }]);
	});

	it("reopens the + menu on its own rows after an artifact was added", async () => {
		render(<ChatComposer draftSessionId="composer-artifact-reopen" onSend={vi.fn()} holdAttachments artifactPicker />, { wrapper: TooltipProvider });
		await userEvent.click(screen.getByRole("button", { name: "Add" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: /Artifacts/ }));
		const search = await screen.findByRole("searchbox", { name: "Search artifacts" });
		await userEvent.type(search, "notes{Enter}");
		await screen.findByLabelText("Remove notes.md");
		await userEvent.click(screen.getByRole("button", { name: "Add" }));
		expect(await screen.findByRole("menuitem", { name: /Files/ })).toBeInTheDocument();
	});
});
