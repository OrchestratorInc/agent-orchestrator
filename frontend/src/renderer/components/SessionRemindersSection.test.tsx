import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceSession } from "../types/workspace";
import { SessionRemindersSection } from "./SessionRemindersSection";

const api = vi.hoisted(() => ({ GET: vi.fn(), DELETE: vi.fn() }));
vi.mock("../lib/api-client", () => ({
	apiClient: api,
	apiErrorMessage: (_error: unknown, fallback: string) => fallback,
}));

const pending = {
	id: "rem_1",
	sessionId: "s1",
	projectId: "p",
	name: "Nightly",
	message: "Check ao-electron after the nightly build",
	dueAt: "2026-10-31T04:00:00Z",
	createdBy: "agent",
	status: "pending",
	createdAt: "2026-10-30T20:00:00Z",
};

const local = { id: "s1" } as WorkspaceSession;

function renderReminders(session: WorkspaceSession = local) {
	return render(
		<QueryClientProvider client={new QueryClient()}>
			<SessionRemindersSection session={session} />
		</QueryClientProvider>,
	);
}

describe("SessionRemindersSection", () => {
	beforeEach(() => {
		api.GET.mockReset();
		api.DELETE.mockReset();
	});

	it("shows nothing when the session has no follow-ups", async () => {
		api.GET.mockResolvedValue({ data: { reminders: [] }, error: undefined });
		const { container } = renderReminders();
		await waitFor(() => expect(api.GET).toHaveBeenCalled());
		expect(container).toBeEmptyDOMElement();
	});

	it("lists a pending follow-up and cancels it", async () => {
		api.GET.mockResolvedValueOnce({ data: { reminders: [pending] }, error: undefined })
			.mockResolvedValue({ data: { reminders: [] }, error: undefined });
		api.DELETE.mockResolvedValue({ data: { reminder: { ...pending, status: "cancelled" } }, error: undefined });
		renderReminders();
		const row = await screen.findByTitle(pending.message);
		expect(row.textContent).toContain("Nightly");
		expect(api.GET).toHaveBeenCalledWith("/api/v1/reminders", { params: { query: { sessionId: "s1" } } });

		fireEvent.click(screen.getByRole("button", { name: "Cancel follow-up" }));
		await waitFor(() =>
			expect(api.DELETE).toHaveBeenCalledWith("/api/v1/reminders/{reminderId}", { params: { path: { reminderId: "rem_1" } } }),
		);
		await waitFor(() => expect(screen.queryByTitle(pending.message)).toBeNull());
	});

	it("says so when a cancel fails", async () => {
		api.GET.mockResolvedValue({ data: { reminders: [{ ...pending, name: undefined }] }, error: undefined });
		api.DELETE.mockResolvedValue({ data: undefined, error: { code: "REMINDER_NOT_PENDING" } });
		renderReminders();
		// With no name, the message is the label.
		expect((await screen.findByTitle(pending.message)).textContent).toContain(pending.message);
		fireEvent.click(screen.getByRole("button", { name: "Cancel follow-up" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Could not cancel the follow-up.");
	});
});

describe("SessionRemindersSection with overlapping cancels", () => {
	it("keeps the first row's failure when a later cancel succeeds", async () => {
		const second = { ...pending, id: "rem_2", name: "Deploy", message: "Check the deploy" };
		api.GET.mockReset().mockResolvedValue({ data: { reminders: [pending, second] }, error: undefined });
		let failFirst!: (value: unknown) => void;
		api.DELETE.mockReset().mockImplementation((_path: string, { params }: { params: { path: { reminderId: string } } }) =>
			params.path.reminderId === "rem_1"
				? new Promise((resolve) => { failFirst = resolve; })
				: Promise.resolve({ data: { reminder: { ...second, status: "cancelled" } }, error: undefined }));
		renderReminders();
		await screen.findByTitle(second.message);
		const [firstCancel, secondCancel] = screen.getAllByRole("button", { name: "Cancel follow-up" });
		fireEvent.click(firstCancel!);
		fireEvent.click(secondCancel!);
		await waitFor(() => expect(api.DELETE).toHaveBeenCalledTimes(2));
		// The first row stays pending until its own request settles.
		expect(firstCancel).toBeDisabled();
		failFirst({ data: undefined, error: { code: "REMINDER_NOT_PENDING" } });
		expect(await screen.findByRole("alert")).toHaveTextContent("Could not cancel the follow-up.");
	});
});

describe("SessionRemindersSection for sessions on another daemon", () => {
	it("asks for nothing and renders nothing for remote and Cloud sessions", () => {
		api.GET.mockReset();
		for (const session of [{ id: "s1", hostId: "h1" }, { id: "s1", cloud: { orgId: "o" } }] as WorkspaceSession[]) {
			const { container, unmount } = renderReminders(session);
			expect(container).toBeEmptyDOMElement();
			unmount();
		}
		expect(api.GET).not.toHaveBeenCalled();
	});
});
