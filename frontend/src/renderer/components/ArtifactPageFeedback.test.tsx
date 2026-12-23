import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { artifactCommentsKey, useArtifactCommentsStore } from "../stores/artifact-comments-store";
import { ArtifactPageFeedback } from "./ArtifactPageFeedback";
import { TooltipProvider } from "./ui/tooltip";

const linkComments = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("../hooks/useCloudCp", () => ({
	useCloudCp: () => ({ client: { listArtifactShareComments: linkComments.list }, ready: true, baseUrl: "https://cp.test", userId: "u-1" }),
}));

const thread = {
	id: "t1", version: 1, status: "open", anchor: { path: "body", tag: "body", textHash: "e3b0c44298fc1c14", excerpt: "" }, createdAt: "2026-12-21T00:00:00Z", updatedAt: "2026-12-21T00:00:00Z", resolvedBy: null, resolvedAt: null, sentToAgentAt: null, sentToAgentCount: 0,
	comments: [{ id: "c1", threadId: "t1", clientId: "k1", author: { id: "u-2", name: "Sam" }, body: "Add a summary", createdAt: "2026-12-21T00:00:00Z", editedAt: null, deleted: false }],
};

function renderPage(props: { canSend?: boolean; noFeedback?: boolean; publishedSlug?: string | null }) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(
		<QueryClientProvider client={client}>
			<TooltipProvider>
				<ArtifactPageFeedback menuActions={{ current: [] }} name="page.html" path="page.html" sessionId="sess-1" {...props}>
					<div>Page</div>
				</ArtifactPageFeedback>
			</TooltipProvider>
		</QueryClientProvider>,
	);
}

describe("ArtifactPageFeedback", () => {
	afterEach(() => {
		useArtifactCommentsStore.setState({ pending: {}, sending: [], shown: null });
		linkComments.list.mockReset();
	});

	it.each([
		{ state: "live", canSend: true },
		{ state: "archived", canSend: false },
	])("shows an unregistered published page's threads from its link, sending them only while its session is $state", async ({ canSend }) => {
		linkComments.list.mockResolvedValue({ notModified: false, etag: "\"r0-v1-all\"", snapshot: { version: 1, currentVersion: 1, revision: 0, you: { userId: "u-1", isOwner: true }, threads: [thread] } });
		renderPage({ canSend, noFeedback: true, publishedSlug: "page-link" });
		const send = await screen.findByRole("button", { name: "Send 1 in chat" });
		if (canSend) expect(send).toBeEnabled();
		else expect(send).toBeDisabled();
		expect(screen.getByTestId("local-threads-footer")).toBeInTheDocument();
	});

	it("keeps an unregistered unpublished page's own threads, and its session's sending off once archived", () => {
		useArtifactCommentsStore.getState().addThread(artifactCommentsKey("sess-1", "page.html"), { sessionId: "sess-1", path: "page.html", name: "page.html" }, { place: { kind: "file" }, body: "Old note" });
		renderPage({ canSend: false, noFeedback: true });
		expect(screen.getByTestId("local-threads-footer")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Send 1 in chat" })).toBeDisabled();
		expect(linkComments.list).not.toHaveBeenCalled();
	});
});
