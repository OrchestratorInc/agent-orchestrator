import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceSession } from "../types/workspace";
import { ReplaceSessionButton } from "./ReplaceSessionDialog";
import { TooltipProvider } from "./ui/tooltip";

const { getMock, postMock, navigateMock } = vi.hoisted(() => ({ getMock: vi.fn(), postMock: vi.fn(), navigateMock: vi.fn() }));

vi.mock("../lib/host-clients", async (importOriginal) => ({
	...(await importOriginal<typeof import("../lib/host-clients")>()),
	clientForSessionHost: () => ({ GET: getMock, POST: postMock }),
}));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-router")>()),
	useNavigate: () => navigateMock,
}));

const session = { id: "p-1", workspaceId: "p", title: "Fix webhook", status: "idle" } as unknown as WorkspaceSession;

function open() {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
	render(
		<QueryClientProvider client={client}>
			<TooltipProvider><ReplaceSessionButton session={session} /></TooltipProvider>
		</QueryClientProvider>,
	);
	fireEvent.click(screen.getByRole("button", { name: "Start a new session here" }));
}

describe("ReplaceSessionButton", () => {
	beforeEach(() => {
		getMock.mockResolvedValue({
			data: {
				allowed: true, note: "# Handoff note\nWork on the webhook.", branch: "feature/webhook", workspacePath: "/w/p-1",
				claims: [{ id: "T-37", title: "Handoff", state: "running" }],
			},
		});
		postMock.mockResolvedValue({ data: { sessionId: "p-2", displayName: "Fix webhook (new session)" } });
	});
	afterEach(() => vi.clearAllMocks());

	it("shows the note, the branch and the claims before it starts anything", async () => {
		open();
		const note = await screen.findByLabelText("Handoff note");
		expect(note).toHaveValue("# Handoff note\nWork on the webhook.");
		expect(screen.getByText("feature/webhook")).toBeInTheDocument();
		expect(screen.getByText("/w/p-1")).toBeInTheDocument();
		expect(screen.getByTestId("replace-session-claims")).toHaveTextContent("T-37");
		expect(screen.getByTestId("replace-session-claims")).toHaveTextContent("Nothing moves them without your choice");
		expect(postMock).not.toHaveBeenCalled();
	});

	it("sends the note the user edited and opens the new session", async () => {
		open();
		const note = await screen.findByLabelText("Handoff note");
		fireEvent.change(note, { target: { value: "My own note" } });
		fireEvent.click(screen.getByRole("button", { name: "Start new session" }));
		await waitFor(() => expect(navigateMock).toHaveBeenCalled());
		expect(postMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/replace", expect.objectContaining({
			params: { path: { sessionId: "p-1" } },
			body: expect.objectContaining({ note: "My own note", clientRequestId: expect.any(String) }),
		}));
		expect(JSON.stringify(navigateMock.mock.calls[0][0])).toContain("p-2");
	});

	it("cannot start with an empty note", async () => {
		open();
		const note = await screen.findByLabelText("Handoff note");
		fireEvent.change(note, { target: { value: "  " } });
		expect(screen.getByRole("button", { name: "Start new session" })).toBeDisabled();
	});

	it("shows the refusal and offers no start", async () => {
		getMock.mockResolvedValue({ data: { allowed: false, refusal: { code: "REPLACE_CAN_RESUME", message: "This session can resume. Resume it instead." } } });
		open();
		expect(await screen.findByText("This session can resume. Resume it instead.")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Start new session" })).toBeDisabled();
	});

	it("says the claims are unknown when the queue cannot be read", async () => {
		getMock.mockResolvedValue({ data: { allowed: true, note: "n", branch: "b", workspacePath: "/w", claimsUnknown: true } });
		open();
		expect(await screen.findByText(/task queue could not be read/i)).toBeInTheDocument();
	});
});
