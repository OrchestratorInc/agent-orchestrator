import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import type { CloudCpClientEvent } from "../../lib/cloud-cp";
import type { CloudCpClient } from "../../lib/cloud-cp/client";
import { CloudCpError } from "../../lib/cloud-cp/errors";
import { CHAT_COMPACT_FEATURE, MESSAGE_RERUN_FEATURE, TURN_RETRY_FEATURE } from "../../lib/cloud-offering";
import { useCloudChatControls, type CloudChatControlsInput } from "./useCloudChatControls";

const features = [TURN_RETRY_FEATURE, MESSAGE_RERUN_FEATURE, CHAT_COMPACT_FEATURE];
const event = (sequence: number, type: string): CloudCpClientEvent =>
	({ sessionId: "s-1", sequence, type, payload: {}, createdAt: "2026-12-13T00:00:00.000Z" }) as CloudCpClientEvent;

function setup(client: Partial<CloudCpClient>, events: CloudCpClientEvent[]) {
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
	const input = (next: CloudCpClientEvent[]): CloudChatControlsInput => ({
		client: client as CloudCpClient, orgId: "o-1", sessionId: "s-1", features, disabled: false,
		events: next, composerEpoch: () => undefined, refresh: () => {},
	});
	return { queryClient, ...renderHook(({ next }) => useCloudChatControls(input(next)), { wrapper, initialProps: { next: events } }) };
}

describe("useCloudChatControls", () => {
	it("shows a chat no edit branched without reading its branches", () => {
		const getChatBranches = vi.fn();
		const { result } = setup({ getChatBranches }, [event(1, "chat.user_message")]);
		expect(result.current.branchesUnknown).toBe(false);
		expect(result.current.branches?.hiddenTurnIds.size).toBe(0);
		expect(result.current.editable).toBe(true);
		expect(result.current.retryControl).toBeDefined();
		expect(getChatBranches).not.toHaveBeenCalled();
	});

	it("holds a branched chat, offering no Edit or Retry, until its branches are read, and says when they cannot be", async () => {
		const getChatBranches = vi.fn().mockRejectedValue(new Error("offline"));
		const { result } = setup({ getChatBranches }, [event(1, "chat.user_message"), event(5, "chat.branch_activated")]);
		expect(result.current.branchesUnknown).toBe(true);
		expect(result.current.editable).toBe(false);
		expect(result.current.onEditMessage).toBeUndefined();
		expect(result.current.retryControl).toBeUndefined();
		await waitFor(() => expect(result.current.branchesFailed).toBe(true));
		expect(result.current.branchesUnknown).toBe(true);
	});

	it("shows a branched chat once its branches are read", async () => {
		const getChatBranches = vi.fn().mockResolvedValue({ activeBranchId: "b-1", hiddenTurnIds: ["t-2"], branchPoints: [] });
		const { result, queryClient } = setup({ getChatBranches }, [event(1, "chat.user_message"), event(5, "chat.branch_activated")]);
		await waitFor(() => expect(result.current.branchesUnknown).toBe(false));
		expect(result.current.branches?.hiddenTurnIds.has("t-2")).toBe(true);
		expect(result.current.editable).toBe(true);
		expect(queryClient.getQueryCache().find({ queryKey: ["cloud-chat-branches", "o-1", "s-1", 5] })?.gcTime).toBe(60 * 60_000);
	});

	it("holds the chat again while another shown branch is read", async () => {
		let answer: (value: unknown) => void = () => {};
		const getChatBranches = vi.fn()
			.mockResolvedValueOnce({ activeBranchId: "b-1", hiddenTurnIds: ["t-2"], branchPoints: [] })
			.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
		const first = [event(1, "chat.user_message"), event(5, "chat.branch_activated")];
		const { result, rerender } = setup({ getChatBranches }, first);
		await waitFor(() => expect(result.current.branchesUnknown).toBe(false));
		rerender({ next: [...first, event(9, "chat.branch_activated")] });
		expect(result.current.branchesUnknown).toBe(true);
		expect(result.current.editable).toBe(false);
		expect(result.current.retryControl).toBeUndefined();
		await act(async () => answer({ activeBranchId: "b-2", hiddenTurnIds: ["t-3"], branchPoints: [] }));
		await waitFor(() => expect(result.current.branches?.activeBranchId).toBe("b-2"));
		expect(result.current.branchesUnknown).toBe(false);
	});

	it("hands a compaction's failure to its caller, and lets a refusal go once the chat moves on", async () => {
		const compactChat = vi.fn().mockRejectedValue(new CloudCpError("nothing", { status: 409, code: "NOTHING_TO_COMPACT" }));
		const { result, rerender } = setup({ compactChat }, [event(1, "session.updated")]);
		await act(async () => {
			await expect(result.current.onCompact?.()).rejects.toThrow("nothing");
		});
		await waitFor(() => expect(result.current.compactUnavailable).toBe("There is nothing to compact yet"));
		rerender({ next: [event(1, "session.updated"), event(2, "chat.turn_completed")] });
		await waitFor(() => expect(result.current.compactUnavailable).toBeUndefined());
	});

	it("stays compacting while the chat moves on", async () => {
		let answer: (value: unknown) => void = () => {};
		const compactChat = vi.fn().mockReturnValue(new Promise((resolve) => { answer = resolve; }));
		const { result, rerender } = setup({ compactChat }, [event(1, "session.updated")]);
		act(() => { void result.current.onCompact?.(); });
		await waitFor(() => expect(result.current.compacting).toBe(true));
		rerender({ next: [event(1, "session.updated"), event(2, "chat.assistant_delta")] });
		expect(result.current.compacting).toBe(true);
		await act(async () => answer({ event: event(3, "chat.compacted") }));
		await waitFor(() => expect(result.current.compacting).toBe(false));
	});
});
