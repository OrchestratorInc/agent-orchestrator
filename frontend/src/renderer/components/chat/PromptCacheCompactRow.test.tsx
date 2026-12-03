import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PromptCacheCompactRow } from "./PromptCacheCompactRow";

const { getMock } = vi.hoisted(() => ({ getMock: vi.fn() }));

vi.mock("../../lib/host-clients", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../lib/host-clients")>()),
	clientForSessionHost: () => ({ GET: getMock }),
}));

const expired = (requestId: string) => ({
	data: { requestId, expired: true, expiresAt: "2026-08-02T10:00:00Z", contextTokens: 250_000, compactThreshold: 200_000, offerCompact: true },
	error: undefined,
});

function renderRow(props: Partial<Parameters<typeof PromptCacheCompactRow>[0]> = {}) {
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const onCompact = props.onCompact ?? vi.fn().mockResolvedValue(undefined);
	const ui = (refreshKey: string) => (
		<QueryClientProvider client={queryClient}>
			<PromptCacheCompactRow sessionId={props.sessionId ?? "sess-1"} enabled={props.enabled ?? true} refreshKey={refreshKey} onCompact={onCompact} />
		</QueryClientProvider>
	);
	const view = render(ui(props.refreshKey ?? "turn-1"));
	return { ...view, onCompact, rerenderWith: (refreshKey: string) => view.rerender(ui(refreshKey)) };
}

describe("PromptCacheCompactRow", () => {
	beforeEach(() => getMock.mockReset());

	it("offers to compact once the cache expired over a large context", async () => {
		getMock.mockResolvedValue(expired("msg-1"));
		const user = userEvent.setup();
		const { onCompact } = renderRow();
		expect(await screen.findByText("Prompt cache expired. The next message resends 250K tokens.")).toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Compact now" }));
		expect(onCompact).toHaveBeenCalledTimes(1);
		await waitFor(() => expect(screen.queryByRole("button", { name: "Compact now" })).not.toBeInTheDocument());
	});

	it("stays hidden while the cache is warm or the context small", async () => {
		getMock.mockResolvedValue({ data: { ...expired("msg-1").data, expired: false, offerCompact: false }, error: undefined });
		const { container } = renderRow({ sessionId: "sess-warm" });
		await waitFor(() => expect(getMock).toHaveBeenCalled());
		expect(container).toBeEmptyDOMElement();
	});

	it("does not read the cache for a busy or stopped chat", () => {
		const { container } = renderRow({ sessionId: "sess-busy", enabled: false });
		expect(getMock).not.toHaveBeenCalled();
		expect(container).toBeEmptyDOMElement();
	});

	it("stays dismissed until the agent's next request", async () => {
		getMock.mockResolvedValue(expired("msg-1"));
		const user = userEvent.setup();
		const { rerenderWith } = renderRow({ sessionId: "sess-dismiss" });
		await user.click(await screen.findByRole("button", { name: "Dismiss" }));
		expect(screen.queryByRole("button", { name: "Compact now" })).not.toBeInTheDocument();
		rerenderWith("turn-1-again");
		await waitFor(() => expect(getMock).toHaveBeenCalledTimes(2));
		expect(screen.queryByRole("button", { name: "Compact now" })).not.toBeInTheDocument();
		getMock.mockResolvedValue(expired("msg-2"));
		rerenderWith("turn-2");
		expect(await screen.findByRole("button", { name: "Compact now" })).toBeInTheDocument();
	});

	it("says so when compacting fails", async () => {
		getMock.mockResolvedValue(expired("msg-1"));
		const user = userEvent.setup();
		renderRow({ sessionId: "sess-fail", onCompact: vi.fn().mockRejectedValue(new Error("busy")) });
		await user.click(await screen.findByRole("button", { name: "Compact now" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Conversation history could not be compacted. Try again.");
	});
});
