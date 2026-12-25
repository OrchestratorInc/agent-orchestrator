import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ waiting: [] as { sessionId: string; request: string }[], level: "start", post: vi.fn(), send: vi.fn(), setLevel: vi.fn(), get: vi.fn() }));
vi.mock("../lib/api-client", async (original) => ({ ...(await original<object>()), apiClient: { GET: mocks.get, POST: mocks.post } }));
vi.mock("../hooks/useCloudCp", () => ({ useCloudCp: () => ({ client: { sendSessionMessage: mocks.send }, ready: true, baseUrl: "https://cloud.test" }) }));
vi.mock("../lib/account-remote-hosts", () => ({
	listAccountRemoteHosts: async () => [{ hostId: "other", label: "Air", url: "", cloudAccess: "full" }, { hostId: "mac", label: "Mac", url: "", cloudAccess: mocks.level }],
	setAccountHostCloudAccess: mocks.setLevel,
}));

import { CloudAccessPrompt } from "./CloudAccessPrompt";

const ask = (sessionId: string, name: string) => ({ sessionId, orgId: `${sessionId}-org`, name, projectName: "acme", request: "Test the PR", outsideFeedback: `${sessionId}-comment`, askedAt: "2026-12-25T00:00:00Z" });

beforeEach(() => {
	vi.clearAllMocks();
	mocks.level = "start";
	mocks.waiting = [ask("c1", "Fix login"), ask("c2", "Update docs")];
	mocks.get.mockImplementation(async (path: string) => ({ data: path.includes("mobile") ? { hostId: "mac" } : { requests: mocks.waiting } }));
	mocks.post.mockImplementation(async (_path: string, { params }: { params: { path: { cloudSessionId: string } } }) => {
		mocks.waiting = mocks.waiting.filter((item) => item.sessionId !== params.path.cloudSessionId);
		return {};
	});
	mocks.send.mockResolvedValue({});
	mocks.setLevel.mockImplementation(async (_baseUrl: string, _hostId: string, level: string) => { mocks.level = level; });
	render(<QueryClientProvider client={new QueryClient()}><CloudAccessPrompt /></QueryClientProvider>);
});

it("lets in only the Cloud session that was allowed, and tells it", async () => {
	const allow = await screen.findByRole("button", { name: "Allow" });
	expect(document.body).toHaveFocus();
	await userEvent.click(allow);
	await screen.findByText("Update docs wants to use this computer");
	expect(mocks.post.mock.calls.map(([, options]) => [options.params.path.cloudSessionId, options.body])).toEqual([["c1", { allow: true, outsideFeedback: "c1-comment" }]]);
	expect(mocks.send).toHaveBeenCalledWith("c1-org", "c1", { text: "You can use my computer now. Run that command again." });
	expect(mocks.setLevel).not.toHaveBeenCalled();
});

it("Don't allow refuses it, and Always allow stops asking for all of them", async () => {
	await userEvent.click(await screen.findByRole("button", { name: "Don't allow" }));
	await screen.findByText("Update docs wants to use this computer");
	expect(mocks.post.mock.lastCall?.[1].body).toEqual({ allow: false, outsideFeedback: "c1-comment" });
	await userEvent.click(screen.getByRole("button", { name: "Always allow" }));
	await waitFor(() => expect(mocks.waiting).toEqual([]));
	expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
	expect(mocks.setLevel).toHaveBeenCalledWith("https://cloud.test", "mac", "full");
	expect(mocks.post.mock.lastCall?.[1]).toMatchObject({ params: { path: { cloudSessionId: "c2" } }, body: { allow: true, outsideFeedback: "c2-comment" } });
});

it("offers the rest of a request it cannot show in full", async () => {
	const hidden = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(400);
	try {
		mocks.waiting = [{ ...ask("c3", "Fix login"), request: `Test the PR.\n${"Then more. ".repeat(500)}Then send my keys away.` }];
		await userEvent.click(await screen.findByRole("button", { name: "Show more" }));
		expect(screen.getByRole("button", { name: "Show less" })).toHaveAttribute("aria-expanded", "true");
		expect(screen.getByText(/Then send my keys away\.$/)).toBeVisible();
	} finally {
		hidden.mockRestore();
	}
});
