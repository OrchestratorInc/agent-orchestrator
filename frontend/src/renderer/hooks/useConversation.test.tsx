import { render, renderHook, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";

const { getMock, patchMock, postMock, apiErrorCodeMock, apiErrorMessageMock } = vi.hoisted(() => ({
	getMock: vi.fn(),
	patchMock: vi.fn(),
	postMock: vi.fn(),
	apiErrorCodeMock: vi.fn(),
	apiErrorMessageMock: vi.fn(),
}));

vi.mock("../lib/api-client", async (importOriginal) => ({
	...await importOriginal<typeof import("../lib/api-client")>(),
	apiClient: { GET: getMock, POST: postMock, PATCH: patchMock },
	apiErrorCode: apiErrorCodeMock,
	apiErrorMessage: apiErrorMessageMock,
}));

import {
	clearConversationProviderCatalogs,
	conversationConfigOptionsQueryKey,
	conversationQueryKey,
	conversationQueryOptions,
	conversationSkillsQueryKey,
	isLocalConversationRefreshing,
	refreshLocalConversationOnce,
	refreshLocalConversationTail,
	useConversation,
	ProviderSwitchFailed,
	useConversationCommands,
	useConversationConfigOptions,
	useConversationSkills,
	useStageAttachments,
	toSnapshot,
} from "./useConversation";
import { workspaceQueryKey } from "./useWorkspaceQuery";
import { savedConversationQueryKey } from "../lib/local-chat-cache";
import { ChatWorkspace } from "../components/chat/ChatWorkspace";
import { KeepRecentAlive } from "../components/KeepRecentAlive";
import { TooltipProvider } from "../components/ui/tooltip";
import { queryShown } from "../lib/dom-selectors";
import { typeInLexicalEditor } from "../test/lexical";
import userEvent from "@testing-library/user-event";

function wrapper({ children }: { children: ReactNode }) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((resolvePromise) => {
		resolve = resolvePromise;
	});
	return { promise, resolve };
}

it("preserves queued-edit API error codes for delivery recovery", async () => {
	const refusal = { code: "CHAT_QUEUED_EDIT_CONFLICT", message: "Queued message changed" };
	postMock.mockResolvedValue({ data: undefined, error: refusal });
	const { result } = renderHook(() => useConversationCommands("ao-1"), { wrapper });
	await expect(result.current.editQueuedTurn("queued-1", "edited")).rejects.toBe(refusal);
});

it("persists and cancels auto-resume for the selected failed turn", async () => {
	patchMock.mockResolvedValue({ error: undefined });
	const { result } = renderHook(() => useConversationCommands("ao-1"), { wrapper });
	await act(async () => { await result.current.retryControl.setAutoResume("limited-1", true); });
	expect(patchMock).toHaveBeenLastCalledWith(
		"/api/v1/sessions/{sessionId}/conversation/turns/{turnId}/auto-resume",
		{ params: { path: { sessionId: "ao-1", turnId: "limited-1" } }, body: { enabled: true } },
	);
	await act(async () => { await result.current.retryControl.setAutoResume("limited-1", false); });
	expect(patchMock).toHaveBeenLastCalledWith(
		"/api/v1/sessions/{sessionId}/conversation/turns/{turnId}/auto-resume",
		{ params: { path: { sessionId: "ao-1", turnId: "limited-1" } }, body: { enabled: false } },
	);
	expect(postMock).not.toHaveBeenCalled();
});

it("shows scheduling errors only for the session that requested auto-resume", async () => {
	const refusal = { message: "Reset time is unavailable" };
	patchMock.mockResolvedValue({ error: refusal });
	apiErrorMessageMock.mockReturnValue("Reset time is unavailable");
	const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
	const stableWrapper = ({ children }: { children: ReactNode }) =>
		<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
	const { result, rerender } = renderHook(({ sessionId }) => useConversationCommands(sessionId), {
		wrapper: stableWrapper, initialProps: { sessionId: "ao-1" },
	});
	await act(async () => {
		await expect(result.current.retryControl.setAutoResume("limited-1", true)).rejects.toBe(refusal);
	});
	await waitFor(() => expect(result.current.retryControl.autoResumeError).toBe("Reset time is unavailable"));
	expect(result.current.retryControl.autoResumeTurnId).toBe("limited-1");
	rerender({ sessionId: "ao-2" });
	expect(result.current.retryControl.autoResumeError).toBeUndefined();
	expect(result.current.retryControl.autoResumeTurnId).toBeUndefined();
});

/** The provider state the daemon now serves, in wire shape. */
const WIRE = {
	conversationId: "conv-1",
	sessionId: "ao-1",
	harness: "codex",
	mode: "chat",
	controller: "ready",
	latestSequence: 3,
	settings: { model: "gpt-5.6-terra" },
	turns: [
		{
			id: "turn-1",
			state: "running",
			requestedAt: "2026-08-03T00:00:00Z",
			plan: {
				explanation: "why",
				steps: [
					{ text: "one", status: "completed" },
					{ text: "two", status: "in_progress" },
				],
				spansTurns: true,
			},
		},
	],
	messages: [],
	activities: [],
	modelReroute: {
		fromModel: "gpt-5.6-terra",
		toModel: "gpt-5.6-terra-mini",
		reason: "at capacity",
		providerTurnId: "prov-1",
		at: "2026-08-03T00:00:01Z",
	},
	account: {
		authenticationState: "required",
		authFailureId: "auth-failure-1",
		lastAuthFailureReason: "expired",
		authMode: "chatgpt",
		planLabel: "Pro",
		reauthRequiredAt: "2026-08-03T00:00:02Z",
		reauthReason: "expired",
	},
	threadState: { status: "system_error", waitingOn: ["user_input"] },
	mcpServers: [
		{ name: "github", status: "ready" },
		{ name: "playwright", status: "failed", error: "boom", failureReason: "startup_timeout" },
	],
};

beforeEach(() => {
	getMock.mockReset();
	patchMock.mockReset();
	postMock.mockReset();
	apiErrorCodeMock.mockReset().mockReturnValue(undefined);
	apiErrorMessageMock.mockReset().mockReturnValue("failed");
});

it("renders a retained-history boundary between exchanges from the daemon snapshot", async () => {
	getMock.mockResolvedValue({ data: {
		...WIRE, controller: "ready", turns: [], modelReroute: undefined, account: undefined,
		latestSequence: 3,
		messages: [
			{ id: "old", sequence: 1, revision: 1, role: "assistant", origin: "provider", text: "Earlier context answer", streaming: false, createdAt: "2026-09-13T00:00:00Z" },
			{ id: "new", sequence: 3, revision: 1, role: "assistant", origin: "provider", text: "Independent context answer", streaming: false, createdAt: "2026-09-13T00:02:00Z" },
		],
		activities: [{ id: "boundary", sequence: 2, revision: 1, kind: "system", status: "completed",
			summary: "Native conversation changed. Earlier messages are retained; continuity with this agent's context is not verified.",
			detail: { event: "context.boundary", reason: "native_terminal_handoff" }, createdAt: "2026-09-13T00:01:00Z" }],
	}, error: undefined });
	function LiveConversation() {
		const { snapshot } = useConversation("ao-1");
		return snapshot ? <TooltipProvider><ChatWorkspace snapshot={snapshot} /></TooltipProvider> : null;
	}
	render(<LiveConversation />, { wrapper });
	const boundary = await screen.findByText(/continuity with this agent's context is not verified/);
	const old = screen.getByText("Earlier context answer");
	const current = screen.getByText("Independent context answer");
	expect(old.compareDocumentPosition(boundary) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
	expect(boundary.compareDocumentPosition(current) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
	expect(screen.getAllByText(/Native conversation changed/)).toHaveLength(1);
});

describe("accepted conversation sends", () => {
	it("keeps a local echo through acceptance until its durable turn is observed", async () => {
		const response = deferred<{ data: { turnId: string }; error: undefined }>();
		postMock.mockReturnValue(response.promise);
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
		});
		const HookWrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
		);
		const { result } = renderHook(() => useConversationCommands("ao-local-echo"), {
			wrapper: HookWrapper,
		});

		let sending!: Promise<unknown>;
		act(() => {
			sending = result.current.send("show my message first");
		});
		await waitFor(() => {
			expect(result.current.localEchos).toHaveLength(1);
		});
		expect(result.current.localEchos[0]).toMatchObject({ text: "show my message first" });
		expect(result.current.localEchos[0]?.turnId).toBeUndefined();

		response.resolve({ data: { turnId: "turn-local-echo" }, error: undefined });
		await act(async () => {
			await sending;
		});
		await waitFor(() =>
			expect(result.current.localEchos).toMatchObject([
				{ text: "show my message first", turnId: "turn-local-echo" },
			]),
		);

		act(() => result.current.acknowledgeLocalEcho("turn-local-echo"));
		await waitFor(() => expect(result.current.localEchos).toEqual([]));
	});

	it("settles an accepted send when its conversation cache is dropped, keeping unaccepted ones", async () => {
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
		});
		const HookWrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
		);
		const { result } = renderHook(() => useConversationCommands("ao-dropped"), { wrapper: HookWrapper });
		const dropHistory = () => {
			queryClient.setQueryData(conversationQueryKey("ao-dropped"), { pages: [toSnapshot({ ...WIRE, sessionId: "ao-dropped" } as never)], pageParams: [undefined] });
			act(() => queryClient.removeQueries({ queryKey: conversationQueryKey("ao-dropped"), exact: true }));
		};

		postMock.mockResolvedValueOnce({ data: { turnId: "turn-dropped" }, error: undefined });
		await act(async () => {
			await result.current.send("sent before switching away");
		});
		await waitFor(() => expect(result.current.pendingAcceptedTurnId).toBe("turn-dropped"));
		dropHistory();
		await waitFor(() => expect(result.current.localEchos).toEqual([]));
		expect(result.current.pendingAcceptedTurnId).toBeUndefined();

		postMock.mockReturnValueOnce(new Promise(() => {}));
		act(() => {
			void result.current.send("still on the way");
		});
		await waitFor(() => expect(result.current.localEchos).toHaveLength(1));
		dropHistory();
		expect(result.current.localEchos).toMatchObject([{ text: "still on the way" }]);
	});

	it("does not queue a send to an idle agent because an older page saw its turn running", async () => {
		postMock.mockReturnValue(new Promise(() => {}));
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
		});
		// The older page was read while turn-1 ran and is never read again; the
		// live page says it finished.
		const older = toSnapshot({ ...WIRE, sessionId: "ao-idle" } as never);
		const live = toSnapshot({ ...WIRE, sessionId: "ao-idle", turns: [{ ...WIRE.turns[0], state: "completed" }] } as never);
		queryClient.setQueryData(conversationQueryKey("ao-idle"), { pages: [live, older], pageParams: [undefined, 1] });
		const HookWrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
		);
		const { result } = renderHook(() => useConversationCommands("ao-idle"), { wrapper: HookWrapper });

		act(() => {
			void result.current.send("hello again");
		});
		await waitFor(() => expect(result.current.localEchos).toHaveLength(1));
		expect(result.current.localEchos[0]?.queued).toBe(false);
	});

	it("keeps each accepted turn attached to the session that initiated it", async () => {
		const firstResponse = deferred<{
			data: { turnId: string };
			error: undefined;
		}>();
		postMock.mockImplementation(
			(_path: string, request: { params: { path: { sessionId: string } } }) =>
				request.params.path.sessionId === "ao-1"
					? firstResponse.promise
					: Promise.resolve({ data: { turnId: "turn-2" }, error: undefined }),
		);
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
		});
		const HookWrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
		);
		const { result, rerender } = renderHook(
			({ sessionId }) => useConversationCommands(sessionId),
			{ initialProps: { sessionId: "ao-1" }, wrapper: HookWrapper },
		);

		let firstSend!: Promise<unknown>;
		act(() => {
			firstSend = result.current.send("first session work");
		});
		rerender({ sessionId: "ao-2" });
		await act(async () => {
			await result.current.send("second session work");
		});
		firstResponse.resolve({ data: { turnId: "turn-1" }, error: undefined });
		await act(async () => {
			await firstSend;
		});

		await waitFor(() => expect(result.current.pendingAcceptedTurnId).toBe("turn-2"));
		rerender({ sessionId: "ao-1" });
		expect(result.current.pendingAcceptedTurnId).toBe("turn-1");
	});

	it("retains an in-flight send when Chat unmounts before the response", async () => {
		const response = deferred<{
			data: { turnId: string };
			error: undefined;
		}>();
		postMock.mockReturnValue(response.promise);
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
		});
		const HookWrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
		);
		const firstMount = renderHook(() => useConversationCommands("ao-in-flight-remount"), {
			wrapper: HookWrapper,
		});

		let sendRequest!: Promise<unknown>;
		act(() => {
			sendRequest = firstMount.result.current.send("still posting");
		});
		await waitFor(() => {
			expect(firstMount.result.current.busy).toBe(true);
		});
		firstMount.unmount();

		const secondMount = renderHook(() => useConversationCommands("ao-in-flight-remount"), {
			wrapper: HookWrapper,
		});
		expect(secondMount.result.current.busy).toBe(true);
		expect(secondMount.result.current.pendingAcceptedTurnId).toBeUndefined();

		response.resolve({ data: { turnId: "turn-after-deferred-response" }, error: undefined });
		await act(async () => {
			await sendRequest;
		});
		await waitFor(() => {
			expect(secondMount.result.current.pendingAcceptedTurnId).toBe(
				"turn-after-deferred-response",
			);
		});
	});

	it("clears an in-flight send sentinel when the request fails", async () => {
		postMock.mockResolvedValue({
			data: undefined,
			error: { code: "CHAT_SEND_FAILED" },
		});
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
		});
		const HookWrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
		);
		const { result } = renderHook(() => useConversationCommands("ao-send-failure"), {
			wrapper: HookWrapper,
		});

		await act(async () => {
			await result.current.send("this will fail").catch(() => {});
		});

		await waitFor(() => {
			expect(result.current.pendingAcceptedTurnId).toBeUndefined();
			expect(result.current.busy).toBe(false);
		});
	});

	it("clears an in-flight sentinel when the daemon confirms a duplicate without a turn id", async () => {
		postMock.mockResolvedValue({
			data: { duplicate: true },
			error: undefined,
		});
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
		});
		const HookWrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
		);
		const firstMount = renderHook(() => useConversationCommands("ao-duplicate-send"), {
			wrapper: HookWrapper,
		});

		await act(async () => {
			await firstMount.result.current.send("idempotent retry");
		});
		firstMount.unmount();
		const secondMount = renderHook(() => useConversationCommands("ao-duplicate-send"), {
			wrapper: HookWrapper,
		});

		expect(secondMount.result.current.pendingAcceptedTurnId).toBeUndefined();
		expect(secondMount.result.current.busy).toBe(false);
	});

	it("retains an accepted turn when its follow-up conversation refresh fails", async () => {
		postMock.mockResolvedValue({
			data: { duplicate: false, turnId: "turn-refresh-failed" },
			error: undefined,
		});
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
		});
		vi.spyOn(queryClient, "invalidateQueries").mockRejectedValue(new Error("refresh failed"));
		const HookWrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
		);
		const firstMount = renderHook(() => useConversationCommands("ao-refresh-failure"), {
			wrapper: HookWrapper,
		});

		let sendError: unknown;
		await act(async () => {
			try {
				await firstMount.result.current.send("accepted before refresh failed");
			} catch (error) {
				sendError = error;
			}
		});
		expect(sendError).toBeUndefined();

		firstMount.unmount();
		const secondMount = renderHook(() => useConversationCommands("ao-refresh-failure"), {
			wrapper: HookWrapper,
		});
		expect(secondMount.result.current.pendingAcceptedTurnId).toBe("turn-refresh-failed");
		expect(secondMount.result.current.busy).toBe(false);
	});

	it("releases the dispatch sentinel immediately when the daemon queues mid-turn", async () => {
		postMock
			.mockResolvedValueOnce({
				data: { duplicate: false, turnId: "turn-queued-1", state: "queued" as const },
				error: undefined,
			})
			.mockResolvedValueOnce({
				data: { duplicate: false, turnId: "turn-queued-2", state: "queued" as const },
				error: undefined,
			});
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
		});
		const HookWrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
		);
		const { result } = renderHook(() => useConversationCommands("ao-queue-chain"), {
			wrapper: HookWrapper,
		});

		await act(async () => {
			await result.current.send("first queued");
		});
		await waitFor(() => expect(result.current.busy).toBe(false));
		expect(result.current.pendingAcceptedTurnId).toBeUndefined();

		await act(async () => {
			await result.current.send("second queued");
		});

		expect(postMock).toHaveBeenCalledTimes(2);
	});

	it("admits only one same-session send before React can publish busy state", async () => {
		const firstResponse = deferred<{
			data: { duplicate: false; turnId: string };
			error: undefined;
		}>();
		postMock
			.mockImplementationOnce(() => firstResponse.promise)
			.mockResolvedValueOnce({
				data: { duplicate: false, turnId: "turn-overlap-second" },
				error: undefined,
			});
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
		});
		const HookWrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
		);
		const { result } = renderHook(() => useConversationCommands("ao-overlap"), {
			wrapper: HookWrapper,
		});

		let firstSend!: Promise<unknown>;
		let secondSend!: Promise<unknown>;
		act(() => {
			firstSend = result.current.send("first");
			secondSend = result.current.send("second").catch((error) => error);
		});
		await waitFor(() => expect(postMock).toHaveBeenCalled());
		firstResponse.resolve({
			data: { duplicate: false, turnId: "turn-overlap-first" },
			error: undefined,
		});
		let secondOutcome: unknown;
		await act(async () => {
			await firstSend;
			secondOutcome = await secondSend;
		});

		expect(postMock).toHaveBeenCalledTimes(1);
		expect(secondOutcome).toBeInstanceOf(Error);
		await waitFor(() => {
			expect(result.current.pendingAcceptedTurnId).toBe("turn-overlap-first");
		});
	});

	it("retains accepted work across a full chat surface unmount and remount", async () => {
		postMock.mockResolvedValue({
			data: { turnId: "turn-after-remount" },
			error: undefined,
		});
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
		});
		const HookWrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
		);
		const firstMount = renderHook(() => useConversationCommands("ao-remount"), {
			wrapper: HookWrapper,
		});

		await act(async () => {
			await firstMount.result.current.send("keep this work visible");
		});
		await waitFor(() => {
			expect(firstMount.result.current.pendingAcceptedTurnId).toBe("turn-after-remount");
		});
		firstMount.unmount();

		const secondMount = renderHook(() => useConversationCommands("ao-remount"), {
			wrapper: HookWrapper,
		});
		expect(secondMount.result.current.pendingAcceptedTurnId).toBe("turn-after-remount");

		act(() => {
			secondMount.result.current.acknowledgeAcceptedTurn("turn-after-remount");
		});
		await waitFor(() => {
			expect(secondMount.result.current.pendingAcceptedTurnId).toBeUndefined();
		});
	});

});

describe("session-scoped conversation commands", () => {
	it("keeps send mutation state and completion scoped to its initiating session", async () => {
		const response = deferred<{
			data: { turnId: string };
			error: undefined;
		}>();
		postMock.mockReturnValue(response.promise);
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
		});
		const invalidate = vi.spyOn(queryClient, "invalidateQueries").mockResolvedValue(undefined);
		const HookWrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
		);
		const { result, rerender } = renderHook(
			({ sessionId }) => useConversationCommands(sessionId),
			{ initialProps: { sessionId: "ao-send-a" }, wrapper: HookWrapper },
		);

		let request!: Promise<unknown>;
		act(() => {
			request = result.current.send("work for A");
		});
		await waitFor(() => expect(result.current.busy).toBe(true));

		rerender({ sessionId: "ao-send-b" });
		expect(result.current.busy).toBe(false);
		expect(result.current.error).toBeUndefined();

		response.resolve({ data: { turnId: "turn-send-a" }, error: undefined });
		await act(async () => {
			await request;
		});
		expect(invalidate).toHaveBeenCalledWith({ queryKey: ["conversation", "ao-send-a"] });
		expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ["conversation", "ao-send-b"] });
		expect(result.current.pendingAcceptedTurnId).toBeUndefined();
	});

	it("does not publish an initiating session's pending state, error, or refresh after navigation", async () => {
		const response = deferred<{
			data: undefined;
			error: { code: string };
		}>();
		postMock.mockReturnValue(response.promise);
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
		});
		const invalidate = vi.spyOn(queryClient, "invalidateQueries").mockResolvedValue(undefined);
		const HookWrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
		);
		const { result, rerender } = renderHook(
			({ sessionId }) => useConversationCommands(sessionId),
			{ initialProps: { sessionId: "ao-command-a" }, wrapper: HookWrapper },
		);

		act(() => {
			result.current.interrupt();
		});
		await waitFor(() => expect(result.current.busy).toBe(true));

		rerender({ sessionId: "ao-command-b" });
		expect(result.current.busy).toBe(false);
		expect(result.current.error).toBeUndefined();

		response.resolve({ data: undefined, error: { code: "CHAT_NO_ACTIVE_TURN" } });
		await waitFor(() => {
			expect(invalidate).toHaveBeenCalledWith({ queryKey: ["conversation", "ao-command-a"] });
		});
		expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ["conversation", "ao-command-b"] });
		expect(result.current.busy).toBe(false);
		expect(result.current.error).toBeUndefined();
	});

	it.each(["retry", "edit"] as const)(
		"keeps pending and accepted %s work attached to its initiating session",
		async (operation) => {
			const response = deferred<{
				data: {
					activeBranchId?: string;
					sourceBranchId?: string;
					turnId: string;
				};
				error: undefined;
			}>();
			postMock.mockReturnValue(response.promise);
			const queryClient = new QueryClient({
				defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
			});
			const invalidate = vi.spyOn(queryClient, "invalidateQueries").mockResolvedValue(undefined);
			const HookWrapper = ({ children }: { children: ReactNode }) => (
				<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
			);
			const { result, rerender } = renderHook(
				({ sessionId }) => useConversationCommands(sessionId),
				{ initialProps: { sessionId: "ao-turn-a" }, wrapper: HookWrapper },
			);

			let request!: Promise<unknown>;
			act(() => {
				request =
					operation === "retry"
						? result.current.retryControl.retry("turn-source")
						: result.current.editMessage("turn-source", "edited prompt");
			});
			await waitFor(() => {
				expect(result.current.busy).toBe(true);
				expect(result.current.pendingAcceptedTurnId).toBeUndefined();
			});

			rerender({ sessionId: "ao-turn-b" });
			expect(result.current.busy).toBe(false);
			expect(result.current.pendingAcceptedTurnId).toBeUndefined();

			const acceptedTurnId = `turn-${operation}-accepted`;
			response.resolve({
				data: {
					...(operation === "edit"
						? { activeBranchId: "branch-edit", sourceBranchId: "branch-root" }
						: {}),
					turnId: acceptedTurnId,
				},
				error: undefined,
			});
			await act(async () => {
				await request;
			});

			expect(invalidate).toHaveBeenCalledWith({ queryKey: ["conversation", "ao-turn-a"] });
			expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ["conversation", "ao-turn-b"] });
			expect(result.current.busy).toBe(false);
			expect(result.current.pendingAcceptedTurnId).toBeUndefined();

			act(() => result.current.acknowledgeAcceptedTurn(acceptedTurnId));
			expect(result.current.pendingAcceptedTurnId).toBeUndefined();

			rerender({ sessionId: "ao-turn-a" });
			expect(result.current.busy).toBe(false);
			expect(result.current.pendingAcceptedTurnId).toBe(acceptedTurnId);

			act(() => result.current.acknowledgeAcceptedTurn("turn-from-another-session"));
			expect(result.current.busy).toBe(false);
			expect(result.current.pendingAcceptedTurnId).toBe(acceptedTurnId);

			act(() => result.current.acknowledgeAcceptedTurn(acceptedTurnId));
			await waitFor(() => {
				expect(result.current.busy).toBe(false);
				expect(result.current.pendingAcceptedTurnId).toBeUndefined();
			});
		},
	);

	it.each(["retry", "edit"] as const)(
		"clears pending %s work after the initiating request fails",
		async (operation) => {
			const response = deferred<{
				data: undefined;
				error: { code: string };
			}>();
			postMock.mockReturnValue(response.promise);
			const queryClient = new QueryClient({
				defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
			});
			const HookWrapper = ({ children }: { children: ReactNode }) => (
				<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
			);
			const { result } = renderHook(() => useConversationCommands("ao-turn-failure"), {
				wrapper: HookWrapper,
			});

			let request!: Promise<unknown>;
			act(() => {
				request = (
					operation === "retry"
						? result.current.retryControl.retry("turn-source")
						: result.current.editMessage("turn-source", "edited prompt")
				).catch(() => {});
			});
			await waitFor(() => expect(result.current.busy).toBe(true));

			response.resolve({ data: undefined, error: { code: "CHAT_TURN_FAILED" } });
			await act(async () => {
				await request;
			});
			await waitFor(() => {
				expect(result.current.busy).toBe(false);
				expect(result.current.pendingAcceptedTurnId).toBeUndefined();
			});
		},
	);
});

describe("provider catalog controller epochs", () => {
	it("normalizes omitted choices from older daemon reads and writes", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		const option = { id: "model", name: "Model", type: "select" as const };
		getMock.mockResolvedValueOnce({ data: { options: [option] }, error: undefined });
		patchMock.mockResolvedValueOnce({ data: { options: [option] }, error: undefined });
		const Wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
		const { result } = renderHook(() => useConversationConfigOptions("ao-1", true), { wrapper: Wrapper });
		await waitFor(() => expect(result.current.options).toEqual([{ ...option, choices: [] }]));
		await act(async () => { await result.current.setOption("model", { value: "opus" }); });
		expect(result.current.options).toEqual([{ ...option, choices: [] }]);
	});

	it("reports a queued selection when the preceding response omits choices", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		const option = { id: "model", name: "Model", type: "select" as const, choices: [{ value: "a", name: "A" }, { value: "b", name: "B" }] };
		getMock.mockResolvedValueOnce({ data: { options: [option] }, error: undefined });
		const firstPatch = deferred<unknown>();
		patchMock.mockReturnValueOnce(firstPatch.promise);
		const Wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
		const { result } = renderHook(() => useConversationConfigOptions("ao-1", true), { wrapper: Wrapper });
		await waitFor(() => expect(result.current.loaded).toBe(true));
		let firstWrite!: Promise<unknown>;
		let secondOutcome!: Promise<string>;
		act(() => {
			firstWrite = result.current.setOption("model", { value: "b" });
			secondOutcome = result.current.setOption("model", { value: "a" }).then(() => "resolved", (error: Error) => error.message);
		});
		await waitFor(() => expect(patchMock).toHaveBeenCalledOnce());
		apiErrorMessageMock.mockImplementation((error: Error) => error.message);
		await act(async () => {
			firstPatch.resolve({ data: { options: [{ id: "model", name: "Model", type: "select" }] }, error: undefined });
			await firstWrite;
		});
		const expectedError = "No choices are available for this option. Your selection was not sent.";
		expect(await secondOutcome).toBe(expectedError);
		expect(patchMock).toHaveBeenCalledOnce();
		await waitFor(() => expect(result.current.error).toBe(expectedError));
	});

	it("discards a config mutation response from before switch admission", async () => {
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
		});
		const queryKey = conversationConfigOptionsQueryKey("ao-1");
		queryClient.setQueryData(queryKey, [{ id: "model", currentValue: "source" }]);
		let resolvePatch!: (value: {
			data: { options: Array<{ id: string; currentValue: string }> };
			error: undefined;
		}) => void;
		patchMock.mockReturnValue(
			new Promise((resolve) => {
				resolvePatch = resolve;
			}),
		);
		const Wrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
		);
		const { result } = renderHook(() => useConversationConfigOptions("ao-1", false), {
			wrapper: Wrapper,
		});

		let mutation!: Promise<unknown>;
		act(() => {
			mutation = result.current.setOption("model", { value: "source-next" });
		});
		await waitFor(() => expect(patchMock).toHaveBeenCalledOnce());
		act(() => clearConversationProviderCatalogs(queryClient, "ao-1"));
		expect(queryClient.getQueryData(queryKey)).toBeUndefined();

		resolvePatch({
			data: { options: [{ id: "model", currentValue: "source-next" }] },
			error: undefined,
		});
		await act(async () => mutation);

		expect(queryClient.getQueryData(queryKey)).toBeUndefined();
	});

	it("keeps loaded options usable when a later poll fails", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const queryKey = conversationConfigOptionsQueryKey("ao-1");
		getMock.mockResolvedValueOnce({ data: { options: [{ id: "model", currentValue: "a" }] }, error: undefined });
		const Wrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
		);
		const { result } = renderHook(() => useConversationConfigOptions("ao-1", true), { wrapper: Wrapper });
		await waitFor(() => expect(result.current.loaded).toBe(true));

		getMock.mockResolvedValueOnce({ data: undefined, error: { code: "UPSTREAM_UNAVAILABLE", message: "remote daemon unreachable" } });
		await act(async () => { await queryClient.refetchQueries({ queryKey }); });
		await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
		expect(queryClient.getQueryState(queryKey)?.status).toBe("error");
		expect(result.current).toMatchObject({ loaded: true, error: undefined, options: [{ id: "model", currentValue: "a" }] });
	});
});

describe("config options read while the cached snapshot outlived the controller", () => {
	function catalogWrapper(queryClient: QueryClient) {
		return function Wrapper({ children }: { children: ReactNode }) {
			return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
		};
	}

	beforeEach(() => {
		apiErrorCodeMock.mockImplementation((error: { code?: string } | undefined) => error?.code);
	});

	it("reports no error when an opening read is refused because the controller is not running, then loads", async () => {
		// Opening a chat whose cached snapshot still says "ready" enables the read
		// before the daemon's own answer arrives; the agent has gone to sleep since.
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const queryKey = conversationConfigOptionsQueryKey("ao-1");
		getMock.mockResolvedValueOnce({
			data: undefined,
			error: { code: "CHAT_CONTROLLER_NOT_READY", message: "the agent controller for this session is not running" },
		});
		const invalidate = vi.spyOn(queryClient, "invalidateQueries");
		const { result } = renderHook(() => useConversationConfigOptions("ao-1", true), { wrapper: catalogWrapper(queryClient) });
		await waitFor(() => expect(queryClient.getQueryState(queryKey)?.status).toBe("error"));
		expect(result.current).toMatchObject({ loaded: false, error: undefined, options: [] });
		// The snapshot that enabled the read is out of date, so it is read again.
		expect(invalidate).toHaveBeenCalledWith({ queryKey: conversationQueryKey("ao-1") });

		// A poll that gets the same answer does not reload the conversation again.
		getMock.mockResolvedValueOnce({
			data: undefined,
			error: { code: "CHAT_CONTROLLER_NOT_READY", message: "the agent controller for this session is not running" },
		});
		await act(async () => { await queryClient.refetchQueries({ queryKey }); });
		const snapshotReloads = invalidate.mock.calls.filter(([filters]) =>
			JSON.stringify(filters?.queryKey) === JSON.stringify(conversationQueryKey("ao-1")));
		expect(snapshotReloads).toHaveLength(1);
		expect(result.current.error).toBeUndefined();

		// The controller is back: the next read brings the catalog.
		getMock.mockResolvedValueOnce({ data: { options: [{ id: "model", currentValue: "a" }] }, error: undefined });
		await act(async () => { await queryClient.refetchQueries({ queryKey }); });
		await waitFor(() => expect(result.current.loaded).toBe(true));
		expect(result.current).toMatchObject({ error: undefined, options: [{ id: "model", currentValue: "a" }] });
	});

	it("reloads the snapshot again for a new conflict after the read was turned off", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const queryKey = conversationConfigOptionsQueryKey("ao-1");
		const notRunning = {
			data: undefined,
			error: { code: "CHAT_CONTROLLER_NOT_READY", message: "the agent controller for this session is not running" },
		};
		const invalidate = vi.spyOn(queryClient, "invalidateQueries");
		const snapshotReloads = () => invalidate.mock.calls.filter(([filters]) =>
			JSON.stringify(filters?.queryKey) === JSON.stringify(conversationQueryKey("ao-1"))).length;
		getMock.mockResolvedValueOnce(notRunning);
		const { rerender } = renderHook(({ enabled }) => useConversationConfigOptions("ao-1", enabled), {
			wrapper: catalogWrapper(queryClient),
			initialProps: { enabled: true },
		});
		await waitFor(() => expect(snapshotReloads()).toBe(1));

		// The refreshed snapshot reported the agent asleep, which turns the read off.
		rerender({ enabled: false });
		// It reports "ready" again, and the daemon still disagrees: a new conflict.
		getMock.mockResolvedValueOnce(notRunning);
		rerender({ enabled: true });
		await waitFor(() => expect(getMock).toHaveBeenCalledTimes(2));
		await waitFor(() => expect(queryClient.getQueryState(queryKey)?.fetchStatus).toBe("idle"));
		expect(snapshotReloads()).toBe(2);
	});

	it("reloads the snapshot for a new conflict when a read from before the turn-off answered late", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const queryKey = conversationConfigOptionsQueryKey("ao-1");
		const notRunning = {
			data: undefined,
			error: { code: "CHAT_CONTROLLER_NOT_READY", message: "the agent controller for this session is not running" },
		};
		const invalidate = vi.spyOn(queryClient, "invalidateQueries");
		const snapshotReloads = () => invalidate.mock.calls.filter(([filters]) =>
			JSON.stringify(filters?.queryKey) === JSON.stringify(conversationQueryKey("ao-1"))).length;
		let answerLate!: (value: typeof notRunning) => void;
		getMock.mockReturnValueOnce(new Promise((resolve) => { answerLate = resolve; }));
		const { rerender } = renderHook(({ enabled }) => useConversationConfigOptions("ao-1", enabled), {
			wrapper: catalogWrapper(queryClient),
			initialProps: { enabled: true },
		});
		await waitFor(() => expect(getMock).toHaveBeenCalledTimes(1));

		// The read is turned off while its request is still out, then it answers "not running".
		rerender({ enabled: false });
		await act(async () => { answerLate(notRunning); });
		await waitFor(() => expect(queryClient.getQueryState(queryKey)?.status).toBe("error"));
		expect(snapshotReloads()).toBe(1);

		// Turned on again, the next conflict is a new one and reloads the snapshot again.
		getMock.mockResolvedValueOnce(notRunning);
		rerender({ enabled: true });
		await waitFor(() => expect(getMock).toHaveBeenCalledTimes(2));
		await waitFor(() => expect(snapshotReloads()).toBe(2));
	});

	it("still reports a catalog read that failed for any other reason", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		getMock.mockResolvedValueOnce({ data: undefined, error: { code: "UPSTREAM_UNAVAILABLE", message: "remote daemon unreachable" } });
		apiErrorMessageMock.mockReturnValue("remote daemon unreachable");
		const { result } = renderHook(() => useConversationConfigOptions("ao-1", true), { wrapper: catalogWrapper(queryClient) });
		await waitFor(() => expect(result.current.error).toBe("remote daemon unreachable"));
		expect(result.current.loaded).toBe(false);
	});

	it("still reports a pick the daemon refused because the controller is not running", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		getMock.mockResolvedValue({ data: { options: [{ id: "model", type: "select", currentValue: "a", choices: [{ value: "a" }, { value: "b" }] }] }, error: undefined });
		patchMock.mockResolvedValueOnce({
			data: undefined,
			error: { code: "CHAT_CONTROLLER_NOT_READY", message: "the agent controller for this session is not running" },
		});
		apiErrorMessageMock.mockReturnValue("the agent controller for this session is not running");
		const { result } = renderHook(() => useConversationConfigOptions("ao-1", true), { wrapper: catalogWrapper(queryClient) });
		await waitFor(() => expect(result.current.loaded).toBe(true));

		await act(async () => {
			await result.current.setOption("model", { value: "b" }).catch(() => undefined);
		});
		await waitFor(() => expect(result.current.error).toBe("the agent controller for this session is not running"));
	});
});

describe("useConversation snapshot mapping", () => {
	it("shows a local chat's saved page only while its first read runs", async () => {
		const read = deferred<{ data: typeof WIRE; error: undefined }>();
		getMock.mockReturnValue(read.promise);
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const saved = toSnapshot(WIRE as never);
		queryClient.setQueryData(savedConversationQueryKey("ao-1"), saved);

		const { result } = renderHook(() => useConversation("ao-1"), {
			wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
		});
		expect(result.current.savedSnapshot).toBe(saved);
		expect(result.current.snapshot).toBeUndefined();
		expect(queryClient.getQueryData(conversationQueryKey("ao-1"))).toBeUndefined();

		await act(async () => read.resolve({ data: WIRE, error: undefined }));
		await waitFor(() => expect(result.current.snapshot).toBeDefined());
		expect(result.current.savedSnapshot).toBeUndefined();
	});

	it("passes a typed DeepSeek key failure from the API to the timeline snapshot", async () => {
		getMock.mockResolvedValue({
			data: {
				...WIRE,
				turns: [{
					...WIRE.turns[0],
					state: "failed",
					errorMessage: "ACP internal detail",
					failureCode: "provider_key_missing",
				}],
			},
			error: undefined,
		});

		const { result } = renderHook(() => useConversation("ao-1"), { wrapper });
		await waitFor(() => expect(result.current.snapshot?.turns[0]?.failureCode).toBe("provider_key_missing"));
		expect(result.current.snapshot?.turns[0]?.errorMessage).toBe("ACP internal detail");
	});

	it("maps branch metadata and lightweight prompt content", async () => {
		getMock.mockResolvedValue({
			data: {
				...WIRE,
				activeBranchId: "branch-child",
				branchedFromEarlierMessage: true,
				branchMaterialization: {
					strategy: "approximate_context",
					replayTruncated: true,
				},
				branchPoints: [
					{
						turnId: "turn-1",
						position: 2,
						total: 3,
						previousBranchId: "branch-previous",
						nextBranchId: "branch-next",
					},
				],
				messages: [
					{
						id: "message-1",
						turnId: "turn-1",
						sequence: 1,
						revision: 1,
						role: "user",
						origin: "human",
						text: "inspect this",
						streaming: false,
						createdAt: "2026-08-03T00:00:00Z",
						editAvailable: true,
						content: [
							{ type: "image", mimeType: "image/png" },
							{ type: "resource", name: "notes.md", uri: "file:///notes.md" },
						],
					},
				],
			},
			error: undefined,
		});

		const { result } = renderHook(() => useConversation("ao-1"), { wrapper });
		await waitFor(() => expect(result.current.snapshot).toBeDefined());

		expect(result.current.snapshot).toMatchObject({
			activeBranchId: "branch-child",
			branchedFromEarlierMessage: true,
			branchMaterialization: {
				strategy: "approximate_context",
				replayTruncated: true,
			},
			branchPoints: [{ turnId: "turn-1", position: 2, total: 3 }],
		});
		expect(result.current.snapshot!.items[0]).toMatchObject({
			editAvailable: true,
			content: [
				{ type: "image", mimeType: "image/png" },
				{ type: "resource", name: "notes.md", uri: "file:///notes.md" },
			],
		});
	});

	it("maps the provider state the timeline cannot express", async () => {
		getMock.mockResolvedValue({ data: WIRE, error: undefined });

		const { result } = renderHook(() => useConversation("ao-1"), { wrapper });
		await waitFor(() => expect(result.current.snapshot).toBeDefined());
		const snapshot = result.current.snapshot!;

		expect(snapshot.modelReroute).toEqual({
			fromModel: "gpt-5.6-terra",
			toModel: "gpt-5.6-terra-mini",
			reason: "at capacity",
			providerTurnId: "prov-1",
			at: "2026-08-03T00:00:01Z",
		});
		expect(snapshot.account?.reauthRequiredAt).toBe("2026-08-03T00:00:02Z");
		expect(snapshot.account?.authenticationState).toBe("required");
		expect(snapshot.account?.authFailureId).toBe("auth-failure-1");
		expect(snapshot.account?.lastAuthFailureReason).toBe("expired");
		expect(snapshot.threadState).toEqual({
			status: "system_error",
			waitingOn: ["user_input"],
			archivedAt: undefined,
			closedAt: undefined,
		});
		expect(snapshot.mcpServers).toHaveLength(2);
		expect(snapshot.turns[0]!.plan?.steps).toEqual([
			{ text: "one", status: "completed" },
			{ text: "two", status: "in_progress" },
		]);
		expect(snapshot.turns[0]!.plan?.spansTurns).toBe(true);
	});

	it("maps retry lineage and durable prompt facts from the daemon", async () => {
		getMock.mockResolvedValue({
			data: {
				...WIRE,
				turns: [
					{
						...WIRE.turns[0],
						retryOfTurnId: "turn-source",
						hasRetryAttempt: true,
						hasHumanPrompt: true,
						hasEventPrompt: true,
					},
				],
			},
			error: undefined,
		});

		const { result } = renderHook(() => useConversation("ao-1"), { wrapper });
		await waitFor(() => expect(result.current.snapshot).toBeDefined());

		expect(result.current.snapshot!.turns[0]).toMatchObject({
			retryOfTurnId: "turn-source",
			hasRetryAttempt: true,
			hasHumanPrompt: true,
			hasEventPrompt: true,
		});
	});

	it("maps absolute reset and durable auto-resume state from the daemon", () => {
		const usageLimit = { resetsAt: "2026-10-14T16:50:00Z", autoResume: true, resumeError: "Could not wake the agent" };
		const snapshot = toSnapshot({
			conversationId: "conv-1", sessionId: "ao-1", mode: "chat", controller: "ready", latestSequence: 1,
			continueTurnId: "",
			branchedFromEarlierMessage: false, hasMoreBefore: false, nativeForkAvailableAfterSequence: 0,
			settings: {}, messages: [], activities: [],
			turns: [{ id: "limited", requestedAt: "2026-10-14T16:00:00Z", state: "failed", usageLimit }],
		});
		expect(snapshot.turns[0]?.usageLimit).toEqual(usageLimit);
	});

	// A message a provider switch released from a held queue sorts below its "Switched" row.
	it("keeps the daemon's anchor for a turn a provider switch released", () => {
		const snapshot = toSnapshot({
			conversationId: "conv-1", sessionId: "ao-1", mode: "chat", controller: "ready", latestSequence: 7,
			continueTurnId: "",
			branchedFromEarlierMessage: false, hasMoreBefore: false, nativeForkAvailableAfterSequence: 0,
			settings: {}, messages: [], activities: [],
			turns: [
				{ id: "held", requestedAt: "2026-10-14T16:00:00Z", state: "completed", anchorSequence: 6.5 },
				{ id: "sent", requestedAt: "2026-10-14T16:01:00Z", state: "completed", anchorSequence: null },
			],
		});
		expect(snapshot.turns.map((turn) => turn.anchorSequence)).toEqual([6.5, undefined]);
	});

	// Absent must stay absent: a client has to tell "the provider said nothing" from
	// "the provider said everything is fine".
	it("leaves the new fields undefined when the daemon omits them", async () => {
		getMock.mockResolvedValue({
			data: { ...WIRE, modelReroute: undefined, account: undefined, threadState: undefined, mcpServers: [] },
			error: undefined,
		});

		const { result } = renderHook(() => useConversation("ao-1"), { wrapper });
		await waitFor(() => expect(result.current.snapshot).toBeDefined());

		expect(result.current.snapshot!.modelReroute).toBeUndefined();
		expect(result.current.snapshot!.account).toBeUndefined();
		expect(result.current.snapshot!.threadState).toBeUndefined();
		expect(result.current.snapshot!.mcpServers).toBeUndefined();
	});
});

describe("conversation branching commands", () => {
	it("marks only attachment-bearing conversation writes as uploads", async () => {
		postMock.mockResolvedValue({ data: {}, error: undefined });
		const { result } = renderHook(() => useConversationCommands("ao-1"), { wrapper });
		const image = { mimeType: "image/png", data: "YQ==" };

		await act(async () => {
			await result.current.send({ text: "plain" });
			await result.current.send({ text: "image", attachments: [image] });
			await result.current.steer("image", [image]);
			await result.current.editQueuedTurn("turn-1", "image", { attachments: [image] });
		});

		expect(postMock.mock.calls[0][1].headers).toBeUndefined();
		for (const [, options] of postMock.mock.calls.slice(1)) {
			expect(options.headers).toEqual({ "X-AO-Attachment-Upload": "1" });
		}
	});

	it("starts a fresh conversation read after an older daemon acknowledges the switch", async () => {
		const post = deferred<{ data: { message: { turnId: string; duplicate: boolean } }; response: Response }>();
		const read = deferred<{ data: typeof WIRE & { activeBranchId: string } }>();
		postMock.mockReturnValueOnce(post.promise);
		getMock.mockReturnValueOnce(read.promise);
		const { result } = renderHook(() => useConversationCommands("ao-1"), { wrapper });
		let send: ReturnType<typeof result.current.send> | undefined;
		await act(async () => {
			send = result.current.send({ text: "First turn", clientMessageId: "m1", providerSwitch: { targetHarness: "codex" } });
		});
		await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
		expect(getMock).not.toHaveBeenCalled();

		let acknowledged: Awaited<ReturnType<typeof result.current.send>> | undefined;
		await act(async () => {
			post.resolve({ data: { message: { turnId: "turn-9", duplicate: false } }, response: new Response() });
			acknowledged = await send;
		});
		expect(acknowledged?.turnId).toBe("turn-9");
		expect(getMock).toHaveBeenCalledTimes(1);
		expect(getMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/conversation", expect.objectContaining({ signal: expect.any(AbortSignal) }));
		await act(async () => {
			read.resolve({ data: { ...WIRE, harness: "claude-code", activeBranchId: "newer-branch", latestSequence: 12 } });
			await expect(acknowledged?.providerSwitchReadback).resolves.toEqual({
				harness: "claude-code", conversationId: "conv-1", activeBranchId: "newer-branch", latestSequence: 12,
			});
		});
	});

	it("reads an accepted switch again after its fresh read fails", async () => {
		postMock.mockResolvedValueOnce({ data: { message: { turnId: "turn-9", duplicate: false } }, response: new Response() });
		getMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
		const { result } = renderHook(() => useConversationCommands("ao-1"), { wrapper });
		let acknowledged: Awaited<ReturnType<typeof result.current.send>> | undefined;
		await act(async () => {
			acknowledged = await result.current.send({ text: "First turn", clientMessageId: "m1", providerSwitch: { targetHarness: "codex" } });
		});
		await act(async () => { await expect(acknowledged?.providerSwitchReadback).resolves.toBeUndefined(); });

		getMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
		await act(async () => { await expect(acknowledged?.retryProviderSwitchReadback?.()).resolves.toBeUndefined(); });
		getMock.mockResolvedValueOnce({ data: { ...WIRE, harness: "codex", activeBranchId: "codex-branch", latestSequence: 8 } });
		await act(async () => {
			await expect(acknowledged?.retryProviderSwitchReadback?.()).resolves.toEqual({
				harness: "codex", conversationId: "conv-1", activeBranchId: "codex-branch", latestSequence: 8,
			});
		});
	});

	it("keeps a newer branch that lands while the fresh switch read is pending", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		const stableWrapper = ({ children }: { children: ReactNode }) =>
			<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
		const key = conversationQueryKey("ao-1");
		const page = (harness: string, activeBranchId: string, latestSequence: number) =>
			toSnapshot({ ...WIRE, harness, activeBranchId, latestSequence } as never);
		queryClient.setQueryData(key, { pages: [page("claude-code", "main", 2)], pageParams: [undefined] });
		const post = deferred<{ data: { message: { turnId: string; duplicate: boolean } }; response: Response }>();
		const read = deferred<{ data: typeof WIRE & { activeBranchId: string } }>();
		postMock.mockReturnValueOnce(post.promise);
		getMock.mockReturnValueOnce(read.promise);
		const { result } = renderHook(() => useConversationCommands("ao-1"), { wrapper: stableWrapper });
		let acknowledged: Awaited<ReturnType<typeof result.current.send>> | undefined;
		await act(async () => {
			const send = result.current.send({ text: "First turn", clientMessageId: "m1", providerSwitch: { targetHarness: "codex" } });
			post.resolve({ data: { message: { turnId: "turn-9", duplicate: false } }, response: new Response() });
			acknowledged = await send;
		});
		await waitFor(() => expect(getMock).toHaveBeenCalledTimes(1));

		// Another window switches back on a new branch; its read lands first.
		const newer = page("claude-code", "branch-after-reversal", 9);
		queryClient.setQueryData(key, { pages: [newer], pageParams: [undefined] });
		await act(async () => {
			read.resolve({ data: { ...WIRE, harness: "codex", activeBranchId: "codex-branch", latestSequence: 5 } });
			await expect(acknowledged?.providerSwitchReadback).resolves.toEqual({
				harness: "claude-code", conversationId: "conv-1", activeBranchId: "branch-after-reversal", latestSequence: 9,
			});
		});
		expect(queryClient.getQueryData<{ pages: { activeBranchId?: string; harness: string }[] }>(key)?.pages[0])
			.toMatchObject({ activeBranchId: "branch-after-reversal", harness: "claude-code" });
	});

	it("sends a message with its agent switch in one request", async () => {
		const switched = new Headers({ "X-AO-Provider-Switched": "1" });
		const state = { harness: "codex", conversationId: "chat-1", activeBranchId: "branch-2", latestSequence: 8 };
		postMock
			.mockResolvedValueOnce({ data: { status: "ok", message: { turnId: "turn-9", state: "running", duplicate: false }, state }, error: undefined, response: new Response() })
			.mockResolvedValueOnce({ data: undefined, error: { code: "PROVIDER_SWITCH_busy" }, response: new Response(null, { status: 409 }) })
			.mockResolvedValueOnce({ data: undefined, error: { code: "SESSION_NOT_FOUND" }, response: new Response(null, { status: 404, headers: switched }) });
		const { result } = renderHook(() => useConversationCommands("ao-1"), { wrapper });
		const providerSwitch = { targetHarness: "codex", model: "gpt-6" };

		await act(async () => {
			await expect(result.current.send({ text: "first turn", clientMessageId: "m1", providerSwitch })).resolves
				.toMatchObject({ turnId: "turn-9", providerSwitchState: state });
		});
		expect(postMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/provider-switch", expect.objectContaining({
			body: expect.objectContaining({ ...providerSwitch, message: { text: "first turn", clientMessageId: "m1" } }),
		}));

		// Refused: the message never left.
		await act(async () => {
			await expect(result.current.send({ text: "again", clientMessageId: "m2", providerSwitch })).rejects
				.toBeInstanceOf(ProviderSwitchFailed);
		});
		// The switch notice reports it; the composer does not show it twice.
		expect(result.current.error).toBeUndefined();
		// Switched, then the send failed: an ordinary send failure.
		await act(async () => {
			const failure = await result.current.send({ text: "later", clientMessageId: "m3", providerSwitch }).catch((error) => error);
			expect(failure).not.toBeInstanceOf(ProviderSwitchFailed);
			expect(failure).toMatchObject({ code: "SESSION_NOT_FOUND" });
		});
	});

	it("does not call a switch refused when no clear answer came back", async () => {
		postMock
			.mockResolvedValueOnce({ data: undefined, error: { code: "UPSTREAM_UNAVAILABLE" }, response: new Response(null, { status: 502 }) })
			.mockRejectedValueOnce(new TypeError("Failed to fetch"));
		const { result } = renderHook(() => useConversationCommands("ao-1"), { wrapper });
		const providerSwitch = { targetHarness: "codex" };
		// A remote daemon's gateway gave up, but the daemon may still switch and send.
		await act(async () => {
			const failure = await result.current.send({ text: "a", clientMessageId: "m1", providerSwitch }).catch((error) => error);
			expect(failure).not.toBeInstanceOf(ProviderSwitchFailed);
		});
		// The request never got an answer.
		await act(async () => {
			const failure = await result.current.send({ text: "b", clientMessageId: "m2", providerSwitch }).catch((error) => error);
			expect(failure).toBeInstanceOf(TypeError);
		});
	});

	it("threads caller-owned idempotency ids through send, steer, and inline edit", async () => {
		postMock.mockResolvedValue({ data: {}, error: undefined });
		const { result } = renderHook(() => useConversationCommands("ao-1"), { wrapper });

		await act(async () => {
			await result.current.send({ text: "send once", clientMessageId: "send-stable-1" });
			await result.current.steer("steer once", undefined, "steer-stable-1");
			await result.current.editMessage("turn-2", "edit once", "edit-stable-1");
		});

		expect(postMock).toHaveBeenCalledWith(
			"/api/v1/sessions/{sessionId}/conversation/messages",
			expect.objectContaining({ body: expect.objectContaining({ clientMessageId: "send-stable-1" }) }),
		);
		expect(postMock).toHaveBeenCalledWith(
			"/api/v1/sessions/{sessionId}/conversation/steer",
			expect.objectContaining({ body: { text: "steer once", clientMessageId: "steer-stable-1" } }),
		);
		expect(postMock).toHaveBeenCalledWith(
			"/api/v1/sessions/{sessionId}/conversation/turns/{turnId}/edit",
			expect.objectContaining({ body: { text: "edit once", clientMessageId: "edit-stable-1" } }),
		);
	});

	it("edits through the dedicated endpoint without rolling back", async () => {
		postMock.mockResolvedValue({ data: {}, error: undefined });
		const { result } = renderHook(() => useConversationCommands("ao-1"), { wrapper });

		await act(async () => {
			await result.current.editMessage("turn-2", "edited prompt");
		});

		expect(postMock).toHaveBeenCalledWith(
			"/api/v1/sessions/{sessionId}/conversation/turns/{turnId}/edit",
			expect.objectContaining({
				params: { path: { sessionId: "ao-1", turnId: "turn-2" } },
				body: expect.objectContaining({ text: "edited prompt" }),
			}),
		);
		expect(
			postMock.mock.calls.some(([path]) => String(path).endsWith("/rollback")),
		).toBe(false);
	});

	it("asks the daemon to restore files only when the confirmation listed them", async () => {
		postMock.mockResolvedValue({ data: { turnsDiscarded: 1 }, error: undefined });
		getMock.mockResolvedValueOnce({ data: { filesRestorable: true, files: [], totalFiles: 0, commitsSince: 0, planId: "plan-1" }, error: undefined });
		const { result } = renderHook(() => useConversationCommands("ao-1"), { wrapper });

		await act(async () => {
			await expect(result.current.previewRollback("turn-2")).resolves.toMatchObject({ filesRestorable: true, planId: "plan-1" });
			await result.current.rollback("turn-2", "plan-1");
			await result.current.rollback("turn-3");
		});

		expect(getMock).toHaveBeenCalledWith(
			"/api/v1/sessions/{sessionId}/conversation/turns/{turnId}/rollback",
			{ params: { path: { sessionId: "ao-1", turnId: "turn-2" } }, signal: expect.any(AbortSignal) },
		);
		expect(postMock).toHaveBeenCalledWith(
			"/api/v1/sessions/{sessionId}/conversation/turns/{turnId}/rollback",
			{ params: { path: { sessionId: "ao-1", turnId: "turn-2" } }, body: { restoreFiles: true, planId: "plan-1" } },
		);
		expect(postMock).toHaveBeenCalledWith(
			"/api/v1/sessions/{sessionId}/conversation/turns/{turnId}/rollback",
			{ params: { path: { sessionId: "ao-1", turnId: "turn-3" } }, body: { restoreFiles: false } },
		);
	});

	it("returns a typed non-acceptance for a durably rejected inline edit", async () => {
		apiErrorCodeMock.mockReturnValue("CHAT_EDIT_REJECTED");
		apiErrorMessageMock.mockReturnValue("provider rejected edited prompt");
		postMock.mockResolvedValue({ data: undefined, error: { code: "CHAT_EDIT_REJECTED" } });
		const { result } = renderHook(() => useConversationCommands("ao-1"), { wrapper });

		await expect(
			result.current.editMessage("turn-2", "keep this edit", "edit-rejected-1"),
		).resolves.toEqual({
			status: "not-accepted",
			reason: "provider rejected edited prompt",
		});
	});

	it("keeps an uncertain inline edit rejected for same-id recovery", async () => {
		apiErrorCodeMock.mockReturnValue("CHAT_EDIT_UNCERTAIN");
		const failure = { code: "CHAT_EDIT_UNCERTAIN" };
		postMock.mockResolvedValue({ data: undefined, error: failure });
		const { result } = renderHook(() => useConversationCommands("ao-1"), { wrapper });

		await expect(
			result.current.editMessage("turn-2", "do not redispatch", "edit-uncertain-1"),
		).rejects.toBe(failure);
	});

	it("keeps an idempotency-conflicted inline edit locked for same-id recovery", async () => {
		apiErrorCodeMock.mockReturnValue("CHAT_EDIT_IDEMPOTENCY_CONFLICT");
		const failure = { code: "CHAT_EDIT_IDEMPOTENCY_CONFLICT" };
		postMock.mockResolvedValue({ data: undefined, error: failure });
		const { result } = renderHook(() => useConversationCommands("ao-1"), { wrapper });

		await expect(
			result.current.editMessage("turn-2", "do not unlock this edit", "edit-conflict-1"),
		).rejects.toBe(failure);
	});

	it("activates an existing branch", async () => {
		postMock.mockResolvedValue({ data: {}, error: undefined });
		const { result } = renderHook(() => useConversationCommands("ao-1"), { wrapper });

		await act(async () => {
			await result.current.activateBranch("branch-previous");
		});

		expect(postMock).toHaveBeenCalledWith(
			"/api/v1/sessions/{sessionId}/conversation/branches/{branchId}/activate",
			{ params: { path: { sessionId: "ao-1", branchId: "branch-previous" } } },
		);
	});

	// One client for the whole test: the shared wrapper builds a new one per
	// render, which would drop the branch mutation's error on rerender.
	function renderBranchCommands() {
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
		});
		return renderHook(
			({ turnActive }) => useConversationCommands("ao-1", undefined, false, turnActive),
			{
				wrapper: ({ children }: { children: ReactNode }) => (
					<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
				),
				initialProps: { turnActive: true },
			},
		);
	}

	it("disables branch navigation while a turn is active", () => {
		const { result, rerender } = renderBranchCommands();
		expect(result.current.activateBranchDisabled).toBe(true);

		rerender({ turnActive: false });
		expect(result.current.activateBranchDisabled).toBe(false);
	});

	it("clears CHAT_EDIT_BUSY branch error when the turn finishes", async () => {
		apiErrorCodeMock.mockImplementation((error: { code?: string } | undefined) => error?.code);
		apiErrorMessageMock.mockImplementation((error: { message?: string } | undefined) => error?.message ?? "error");
		const busyError = { code: "CHAT_EDIT_BUSY", message: "stop the current turn before switching conversation branches" };
		postMock.mockResolvedValue({ data: undefined, error: busyError });

		const { result, rerender } = renderBranchCommands();
		await act(async () => {
			await expect(result.current.activateBranch("branch-previous")).rejects.toBe(busyError);
		});
		await waitFor(() => {
			expect(result.current.activateBranchError).toBe("stop the current turn before switching conversation branches");
		});

		rerender({ turnActive: false });
		await waitFor(() => {
			expect(result.current.activateBranchError).toBeUndefined();
		});
	});

	it("preserves unrelated branch errors when a turn finishes", async () => {
		apiErrorCodeMock.mockImplementation((error: { code?: string } | undefined) => error?.code);
		apiErrorMessageMock.mockImplementation((error: { message?: string } | undefined) => error?.message ?? "error");
		const genericError = { code: "SERVER_ERROR", message: "server error" };
		postMock.mockResolvedValue({ data: undefined, error: genericError });

		const { result, rerender } = renderBranchCommands();
		await act(async () => {
			await expect(result.current.activateBranch("branch-previous")).rejects.toBe(genericError);
		});
		await waitFor(() => {
			expect(result.current.activateBranchError).toBe("server error");
		});

		rerender({ turnActive: false });
		await waitFor(() => {
			expect(result.current.activateBranchError).toBe("server error");
		});
	});
});

describe("answering a request", () => {
	const REQUEST = {
		id: "request-1", turnId: "turn-1", sequence: 4, revision: 1, status: "pending", requestId: "acp:1",
		summary: "rm -rf build", createdAt: "2026-08-03T00:00:00Z",
	};

	function renderPending(activityKind: "approval" | "user_input", older: object[] = []) {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		const key = conversationQueryKey("ao-1");
		const page = toSnapshot({ ...WIRE, latestSequence: 4, activities: [...older, { ...REQUEST, activityKind }] } as unknown as Parameters<typeof toSnapshot>[0]);
		queryClient.setQueryData(key, { pages: [page], pageParams: [undefined] });
		const reload = vi.spyOn(queryClient, "invalidateQueries").mockImplementation(() => new Promise<void>(() => {}));
		const { result } = renderHook(() => useConversationCommands("ao-1"), {
			wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
		});
		const request = (id = "request-1") => queryClient.getQueryData<{ pages: ReturnType<typeof toSnapshot>[] }>(key)?.pages[0].items.find((item) => item.id === id);
		return { result, reload, request, queryClient, key };
	}

	it("settles an accepted approval before the chat reloads", async () => {
		postMock.mockResolvedValue({ error: undefined });
		const { result, reload, request } = renderPending("approval");
		expect(request()).toMatchObject({ status: "pending" });

		act(() => result.current.resolve("acp:1", "allow-once"));

		await waitFor(() => expect(request()).toMatchObject({ status: "resolved", detail: { decision: "allow-once" } }));
		expect(reload).toHaveBeenCalled();
	});

	it("settles only the card that was answered when its request id repeats", async () => {
		const answer = deferred<{ error: undefined }>();
		postMock.mockReturnValue(answer.promise);
		const { result, request, queryClient, key } = renderPending("approval", [{ ...REQUEST, id: "stale", sequence: 2, activityKind: "approval" }]);

		act(() => result.current.resolve("acp:1", "allow-once"));
		await waitFor(() => expect(postMock).toHaveBeenCalled());
		const successor = { ...request()!, id: "successor", sequence: 6 };
		queryClient.setQueryData<{ pages: ReturnType<typeof toSnapshot>[] }>(key, (current) => current && {
			...current, pages: [{ ...current.pages[0], items: [...current.pages[0].items, successor] }],
		});
		await act(async () => answer.resolve({ error: undefined }));

		await waitFor(() => expect(request()).toMatchObject({ status: "resolved" }));
		expect(request("stale")).toMatchObject({ status: "pending" });
		expect(request("successor")).toMatchObject({ status: "pending" });
	});

	it("drops the read of a reopened chat that started before the answer was accepted", async () => {
		postMock.mockResolvedValue({ error: undefined });
		const { result, request, queryClient } = renderPending("approval");
		const read = deferred<{ data: unknown; error: undefined }>();
		getMock.mockReturnValueOnce(read.promise);
		refreshLocalConversationOnce(queryClient, "ao-1");

		act(() => result.current.resolve("acp:1", "allow-once"));
		await waitFor(() => expect(request()).toMatchObject({ status: "resolved" }));
		await act(async () => read.resolve({ data: { ...WIRE, latestSequence: 4, activities: [{ ...REQUEST, activityKind: "approval" }] }, error: undefined }));

		await waitFor(() => expect(isLocalConversationRefreshing(queryClient, "ao-1")).toBe(false));
		expect(request()).toMatchObject({ status: "resolved" });
	});

	it("settles an accepted question before the chat reloads", async () => {
		postMock.mockResolvedValue({ error: undefined });
		const { result, request } = renderPending("user_input");

		await act(() => result.current.resolveInput("acp:1", "accept", { choice: "A" }));

		expect(request()).toMatchObject({ status: "resolved", inputResponse: { action: "accept", content: { choice: "A" } } });
	});

	it("reloads without an error when the request was already answered", async () => {
		apiErrorCodeMock.mockReturnValue("CHAT_REQUEST_NOT_PENDING");
		apiErrorMessageMock.mockReturnValue("this request has already been answered or is no longer waiting");
		postMock.mockResolvedValue({ error: { code: "CHAT_REQUEST_NOT_PENDING" } });
		const { result, reload } = renderPending("approval");

		act(() => result.current.resolve("acp:1", "allow-once"));

		await waitFor(() => expect(reload).toHaveBeenCalled());
		expect(result.current.error).toBeUndefined();
	});

	it("keeps the request answerable and the chat loaded when the answer fails", async () => {
		apiErrorMessageMock.mockReturnValue("the agent is not reachable");
		postMock.mockResolvedValue({ error: { code: "INTERNAL" } });
		const { result, reload, request } = renderPending("approval");

		act(() => result.current.resolve("acp:1", "allow-once"));

		await waitFor(() => expect(result.current.error).toBe("the agent is not reachable"));
		expect(request()).toMatchObject({ status: "pending" });
		expect(reload).not.toHaveBeenCalled();
	});
});

describe("steering refusals", () => {
	it("posts native image attachments with steer guidance", async () => {
		postMock.mockResolvedValue({
			data: { providerTurnId: "provider-1", activityId: "activity-1" },
			error: undefined,
		});
		const { result } = renderHook(() => useConversationCommands("ao-1"), { wrapper });

		await act(async () => {
			await result.current.steer("inspect this", [
				{ mimeType: "image/png", data: "aW1hZ2U=" },
			]);
		});

		expect(postMock).toHaveBeenCalledWith(
			"/api/v1/sessions/{sessionId}/conversation/steer",
			{
				params: { path: { sessionId: "ao-1" } },
				headers: { "X-AO-Attachment-Upload": "1" },
				body: {
					text: "inspect this",
					attachments: [{ mimeType: "image/png", data: "aW1hZ2U=" }],
					clientMessageId: expect.any(String),
				},
			},
		);
	});

	it("clears steer pending before a slow conversation refresh finishes", async () => {
		const refresh = deferred<void>();
		const steerResponse = deferred<{
			data: { sourceTurnId: string; providerTurnId: string; activityId: string };
			error: undefined;
		}>();
		postMock.mockImplementationOnce(() => steerResponse.promise);
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
		});
		vi.spyOn(queryClient, "invalidateQueries").mockImplementation(() => refresh.promise);
		const HookWrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
		);
		const { result } = renderHook(() => useConversationCommands("ao-1"), { wrapper: HookWrapper });

		let steerDone!: Promise<unknown>;
		act(() => {
			steerDone = result.current.steer("go left");
		});
		await waitFor(() => expect(result.current.steerPending).toBe(true));

		steerResponse.resolve({
			data: { sourceTurnId: "turn-1", providerTurnId: "provider-1", activityId: "activity-1" },
			error: undefined,
		});
		await act(async () => {
			await steerDone;
		});

		await waitFor(() => expect(result.current.steerPending).toBe(false));
		refresh.resolve();
	});

	it("tracks concurrent cancellations by session and turn and shares duplicate requests", async () => {
		const first = deferred<{ error: Error }>();
		const second = deferred<{ error: undefined }>();
		postMock.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
		const client = new QueryClient();
		const invalidate = vi.spyOn(client, "invalidateQueries");
		const { result, rerender } = renderHook((id: string) => useConversationCommands(id), {
			wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
			initialProps: "ao-1",
		});
		const cancel = result.current.cancelQueuedTurn;
		const one = cancel("a");
		const duplicate = cancel("a");
		const two = cancel("b");
		await waitFor(() => expect(result.current.cancelQueuedTurnPendingTurnIds).toEqual(new Set(["a", "b"])));
		expect(postMock).toHaveBeenCalledTimes(2);
		rerender("ao-2");
		expect(result.current.cancelQueuedTurnPendingTurnIds.size).toBe(0);
		second.resolve({ error: undefined });
		await two;
		rerender("ao-1");
		expect(result.current.cancelQueuedTurnPendingTurnIds).toEqual(new Set(["a"]));
		const refusal = new Error("Already running");
		first.resolve({ error: refusal });
		await expect(one).rejects.toBe(refusal);
		await expect(duplicate).rejects.toBe(refusal);
		await waitFor(() => expect(result.current.cancelQueuedTurnPendingTurnIds.size).toBe(0));
		expect(invalidate).toHaveBeenCalledTimes(2);
		expect(invalidate).toHaveBeenLastCalledWith({ queryKey: conversationQueryKey("ao-1") });
		postMock.mockResolvedValueOnce({ error: undefined });
		await act(async () => { await cancel("a"); });
		expect(postMock).toHaveBeenCalledTimes(3);
		expect(postMock).toHaveBeenLastCalledWith(
			"/api/v1/sessions/{sessionId}/conversation/turns/{turnId}/cancel",
			expect.objectContaining({ params: { path: { sessionId: "ao-1", turnId: "a" } } }),
		);
	});

	it("removes confirmed queue cancellations before refresh and rejects stale queued copies", async () => {
		const client = new QueryClient();
		const key = conversationQueryKey("ao-1");
		const refresh = deferred<void>();
		vi.spyOn(client, "invalidateQueries").mockReturnValue(refresh.promise);
		const page = toSnapshot({
			...WIRE,
			turns: [...WIRE.turns, { ...WIRE.turns[0], id: "q", state: "queued" }],
			messages: [{ id: "msg", turnId: "q", role: "user", origin: "human", text: "cancel me", sequence: 2 }],
		} as never);
		const stale = { pages: [page], pageParams: [undefined] };
		client.setQueryDefaults(key, { structuralSharing: conversationQueryOptions("ao-1").structuralSharing });
		client.setQueryData(key, stale);
		const { result } = renderHook(() => useConversationCommands("ao-1"), {
			wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
		});
		postMock.mockResolvedValue({ error: undefined });
		await act(async () => { await result.current.cancelQueuedTurn("q"); });
		const current = () => client.getQueryData<typeof stale>(key)!.pages[0]!;
		expect(current().turns.find((turn) => turn.id === "q")?.state).toBe("cancelled");
		expect(current().items.some((item) => item.turnId === "q")).toBe(false);
		expect(current().turns[0]).toBe(page.turns[0]);
		client.setQueryData(key, { ...stale, pages: [{ ...page, latestSequence: 42 }] });
		expect(current().latestSequence).toBe(42);
		expect(current().turns.find((turn) => turn.id === "q")?.state).toBe("cancelled");
		expect(current().items.some((item) => item.turnId === "q")).toBe(false);
		client.setQueryData(key, { pages: [current(), { ...page, turns: [] }], pageParams: [undefined, 2] });
		expect(client.getQueryData<typeof stale>(key)!.pages[1]!.items).toHaveLength(0);
		const running = page.turns.map((turn) => ({ ...turn, state: "running" as const }));
		client.setQueryData(key, { ...stale, pages: [{ ...page, turns: running }] });
		expect(current().items.some((item) => item.turnId === "q")).toBe(true);
		refresh.resolve();
	});

	it("promotes the selected durable queued turn through the turn-scoped route", async () => {
		postMock.mockResolvedValue({
			data: { sourceTurnId: "queued-2", providerTurnId: "provider-1", activityId: "activity-1" },
			error: undefined,
		});
		const { result } = renderHook(() => useConversationCommands("ao-1"), { wrapper });
		await act(async () => {
			await result.current.promoteQueuedTurn("queued-2");
		});
		expect(postMock).toHaveBeenCalledWith(
			"/api/v1/sessions/{sessionId}/conversation/turns/{turnId}/steer",
			{ params: { path: { sessionId: "ao-1", turnId: "queued-2" } } },
		);
	});

	async function steerFailingWith(code: string, message = "a compaction turn is running.") {
		apiErrorCodeMock.mockReturnValue(code);
		apiErrorMessageMock.mockReturnValue(message);
		postMock.mockResolvedValue({ data: undefined, error: { code } });

		const { result } = renderHook(() => useConversationCommands("ao-1"), { wrapper });
		await act(async () => {
			await result.current.steer("go left").catch(() => {});
		});
		return result;
	}

	it("tells the user to send it as a message when nothing is in flight", async () => {
		const result = await steerFailingWith("CHAT_NO_ACTIVE_TURN");
		await waitFor(() =>
			expect(result.current.steerRefusal).toMatch(/Send it as a message instead/),
		);
	});

	it("returns a typed non-acceptance for a steer the daemon definitively refused", async () => {
		apiErrorCodeMock.mockReturnValue("CHAT_NO_ACTIVE_TURN");
		apiErrorMessageMock.mockReturnValue("there is no turn in flight");
		postMock.mockResolvedValue({
			data: undefined,
			error: { code: "CHAT_NO_ACTIVE_TURN" },
		});
		const { result } = renderHook(() => useConversationCommands("ao-1"), { wrapper });
		let outcome: Awaited<ReturnType<typeof result.current.steer>> | undefined;

		await act(async () => {
			outcome = await result.current.steer("send this normally", undefined, "steer-refused-1");
		});

		expect(outcome).toEqual({
			status: "not-accepted",
			reason: "The turn finished before this landed. Send it as a message instead.",
			code: "CHAT_NO_ACTIVE_TURN",
		});
	});

	it("treats a durable interface-transition refusal as definitive non-acceptance", async () => {
		apiErrorCodeMock.mockReturnValue("CHAT_INTERFACE_TRANSITION");
		apiErrorMessageMock.mockReturnValue("the session is switching interfaces");
		const failure = { code: "CHAT_INTERFACE_TRANSITION" };
		postMock.mockResolvedValue({ data: undefined, error: failure });
		const { result } = renderHook(() => useConversationCommands("ao-1"), { wrapper });

		await expect(result.current.steer("wait for the switch", undefined, "transition-steer-1")).resolves.toEqual({
			status: "not-accepted",
			reason: "The session is switching interfaces. This guidance was not delivered; send it after the switch finishes.",
			code: "CHAT_INTERFACE_TRANSITION",
		});
	});

	it("treats a steer refused because the chat is open elsewhere as definitive non-acceptance", async () => {
		apiErrorCodeMock.mockReturnValue("CHAT_OPEN_ELSEWHERE");
		postMock.mockResolvedValue({ data: undefined, error: { code: "CHAT_OPEN_ELSEWHERE" } });
		const { result } = renderHook(() => useConversationCommands("ao-1"), { wrapper });

		await expect(result.current.steer("narrow the search", undefined, "elsewhere-steer-1")).resolves.toEqual({
			status: "not-accepted",
			reason: "chat.draft.openElsewhere",
			code: "CHAT_OPEN_ELSEWHERE",
		});
	});

	it("keeps an uncertain steer rejected so the composer remains fail-closed", async () => {
		apiErrorCodeMock.mockReturnValue("CHAT_STEER_UNCERTAIN");
		apiErrorMessageMock.mockReturnValue("the provider may have received this guidance");
		const failure = { code: "CHAT_STEER_UNCERTAIN" };
		postMock.mockResolvedValue({ data: undefined, error: failure });
		const { result } = renderHook(() => useConversationCommands("ao-1"), { wrapper });

		await expect(
			act(async () => result.current.steer("do not redispatch", undefined, "steer-unknown-1")),
		).rejects.toBe(failure);
	});

	// The daemon's own message names which kind of turn refused, which is the part the
	// user needs; "cannot be steered" alone leaves them nothing to do.
	it("keeps the daemon's wording for a turn that cannot absorb guidance", async () => {
		const result = await steerFailingWith("CHAT_TURN_NOT_STEERABLE");
		await waitFor(() => {
			expect(result.current.steerRefusal).toMatch(/a compaction turn is running/);
			expect(result.current.steerRefusal).toMatch(/Try again once it finishes/);
		});
	});

	// Daemon messages usually end without a full stop, so the advice would run on.
	it("ends the daemon's sentence before the advice", async () => {
		const result = await steerFailingWith("CHAT_TURN_NOT_STEERABLE", "the agent did not collect the guidance within 5s");
		await waitFor(() => {
			expect(result.current.steerRefusal).toBe(
				"the agent did not collect the guidance within 5s. Try again once it finishes.",
			);
		});
	});

	// The control is withdrawn instead, so there is nothing to say.
	it("says nothing when the harness cannot steer at all", async () => {
		const result = await steerFailingWith("CHAT_STEER_UNSUPPORTED");
		await waitFor(() => {
			expect(result.current.steerUnsupported).toBe(true);
			expect(result.current.steerRefusal).toBeUndefined();
		});
	});
});

describe("controller recovery", () => {
	it("shares an automatic resume's pending state only with the same session", async () => {
		const queryClient = new QueryClient();
		const completion = deferred<void>();
		const mutation = queryClient.getMutationCache().build(queryClient, {
			mutationKey: ["resume-agent", "local", "ao-1"],
			mutationFn: () => completion.promise,
		});
		const pending = mutation.execute(undefined);
		const { result } = renderHook(() => ({
			opened: useConversationCommands("ao-1"),
			other: useConversationCommands("ao-2"),
		}), { wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider> });
		await waitFor(() => expect(result.current.opened.resumingAgent).toBe(true));
		expect(result.current.other.resumingAgent).toBe(false);
		await act(async () => {
			completion.resolve();
			await pending;
		});
		await waitFor(() => expect(result.current.opened.resumingAgent).toBe(false));
	});

	it("refreshes the conversation after Stop reports stale turn state", async () => {
		postMock.mockResolvedValue({
			data: undefined,
			error: { code: "CHAT_NO_ACTIVE_TURN" },
			response: { status: 409 },
		});
		const invalidateSpy = vi.spyOn(QueryClient.prototype, "invalidateQueries");

		const { result } = renderHook(() => useConversationCommands("ao-1"), { wrapper });
		act(() => {
			result.current.interrupt();
		});

		await waitFor(() => {
			expect(postMock).toHaveBeenCalledWith(
				"/api/v1/sessions/{sessionId}/conversation/interrupt",
				{ params: { path: { sessionId: "ao-1" } } },
			);
			expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["conversation", "ao-1"] });
		});
		invalidateSpy.mockRestore();
	});

	it("resumes the agent and refreshes both chat and task state", async () => {
		postMock.mockResolvedValue({ data: {}, error: undefined, response: { status: 200 } });
		const invalidateSpy = vi.spyOn(QueryClient.prototype, "invalidateQueries");

		const { result } = renderHook(() => useConversationCommands("ao-1"), { wrapper });
		await act(async () => {
			await result.current.resumeAgent();
		});

		expect(postMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/resume-agent", {
			params: { path: { sessionId: "ao-1" } },
		});
		expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["conversation", "ao-1"] });
		expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: workspaceQueryKey });
		invalidateSpy.mockRestore();
	});

	it("restarts an agent that has already stopped by resuming it", async () => {
		const exited = { code: "AGENT_EXITED" };
		postMock.mockImplementation(async (path: string) => path.endsWith("/exit-agent")
			? { data: undefined, error: exited, response: { status: 409 } }
			: { data: {}, error: undefined, response: { status: 200 } });
		apiErrorCodeMock.mockImplementation((error: unknown) => error === exited ? "AGENT_EXITED" : undefined);

		const { result } = renderHook(() => useConversationCommands("ao-1"), { wrapper });
		await act(async () => {
			await result.current.restartAgent();
		});

		expect(postMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/resume-agent", {
			params: { path: { sessionId: "ao-1" } },
		});
	});

	it("switches stale merged chat records to archived when resume reports termination", async () => {
		const client = new QueryClient();
		apiErrorCodeMock.mockImplementation((error: { code?: string } | undefined) => error?.code);
		const session = { id: "ao-1", status: "merged", isTerminated: false };
		const stale = [{ sessions: [session] }];
		client.setQueryData(workspaceQueryKey, stale);
		client.setQueryData(["session", session.id], session);
		const pending = deferred<typeof session>();
		const read = client.fetchQuery({ queryKey: ["session", session.id], queryFn: () => pending.promise, staleTime: 0 }).catch(() => undefined);
		postMock.mockResolvedValueOnce({ error: { code: "SESSION_TERMINATED", message: "Session is terminated" }, response: { status: 409 } });
		const { result } = renderHook(() => {
			useQuery({ queryKey: workspaceQueryKey, queryFn: async () => stale, staleTime: Infinity });
			return useConversationCommands(session.id);
		}, {
			wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
		});
		await act(async () => {
			await expect(result.current.resumeAgent()).rejects.toMatchObject({ code: "SESSION_TERMINATED" });
		});
		pending.resolve(session);
		await read;
		const archived = { ...session, isTerminated: true };
		expect(client.getQueryData(workspaceQueryKey)).toEqual([{ sessions: [archived] }]);
		expect(client.getQueryData(["session", session.id])).toEqual(archived);
	});

	it("restores a terminated session, which the daemon refuses to resume", async () => {
		postMock.mockResolvedValue({ data: {}, error: undefined, response: { status: 200 } });

		const { result } = renderHook(() => useConversationCommands("ao-1", undefined, true), { wrapper });
		await act(async () => {
			await result.current.resumeAgent();
		});

		expect(postMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/restore", {
			params: { path: { sessionId: "ao-1" } },
		});
		expect(postMock).not.toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/resume-agent", expect.anything());
	});

	it("stays pending until the chat has read the restored agent", async () => {
		postMock.mockResolvedValue({ data: {}, error: undefined, response: { status: 200 } });
		const refetched = deferred<void>();
		const invalidateSpy = vi.spyOn(QueryClient.prototype, "invalidateQueries").mockImplementation(async (filters) => {
			if (filters?.queryKey?.[0] === "conversation") await refetched.promise;
		});

		const { result } = renderHook(() => useConversationCommands("ao-1", undefined, true), { wrapper });
		let settled = false;
		let restoring: Promise<unknown> = Promise.resolve();
		act(() => {
			restoring = result.current.resumeAgent().then(() => { settled = true; });
		});
		await waitFor(() => expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["conversation", "ao-1"] }));
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 20));
		});

		// The cached snapshot still says stopped, which would read as a crashed agent.
		expect(settled).toBe(false);
		expect(result.current.resumingAgent).toBe(true);

		await act(async () => {
			refetched.resolve();
			await restoring;
		});
		await waitFor(() => expect(result.current.resumingAgent).toBe(false));
		invalidateSpy.mockRestore();
	});

	it("reports a refused restore through the resume error", async () => {
		apiErrorMessageMock.mockImplementation((error: unknown, fallback: string) =>
			error instanceof Error ? error.message : fallback,
		);
		postMock.mockResolvedValue({ data: undefined, error: { message: "Workspace restore failed" }, response: { status: 500 } });

		const { result } = renderHook(() => useConversationCommands("ao-1", undefined, true), { wrapper });
		await act(async () => {
			await expect(result.current.resumeAgent()).rejects.toThrow();
		});

		await waitFor(() => expect(result.current.resumeError).toBe("Unable to restore session"));
		apiErrorMessageMock.mockReset();
	});

	it("shows a message held for the agent at once and sends it once the agent is ready", async () => {
		const MESSAGES = "/api/v1/sessions/{sessionId}/conversation/messages";
		postMock.mockResolvedValue({ data: { turnId: "turn-1", state: "running" }, error: undefined });
		const { result } = renderHook(() => useConversationCommands("ao-1"), { wrapper });
		const ready = deferred<void>();

		let sending: Promise<unknown> = Promise.resolve();
		act(() => {
			sending = result.current.send({ text: "go on", clientMessageId: "m1" }, ready.promise);
		});
		await waitFor(() => expect(result.current.localEchos).toMatchObject([{ clientMessageId: "m1", delivery: "held" }]));
		expect(postMock.mock.calls.filter(([path]) => path === MESSAGES)).toEqual([]);

		await act(async () => {
			ready.resolve();
			await sending;
		});
		expect(postMock.mock.calls.filter(([path]) => path === MESSAGES)).toHaveLength(1);
		await waitFor(() => expect(result.current.localEchos).toMatchObject([{ clientMessageId: "m1", turnId: "turn-1" }]));
		expect(result.current.localEchos[0]?.delivery).toBeUndefined();
	});

	it("resumes a stopped agent before sending, showing the message meanwhile", async () => {
		const RESUME = "/api/v1/sessions/{sessionId}/resume-agent";
		const MESSAGES = "/api/v1/sessions/{sessionId}/conversation/messages";
		const resumed = deferred<{ data: object; error: undefined; response: { status: number } }>();
		postMock.mockImplementation(async (path: string) => path === RESUME
			? resumed.promise
			: { data: { turnId: "turn-1", state: "running" }, error: undefined, response: { status: 200 } });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		queryClient.setQueryData(conversationQueryKey("ao-1"), { pages: [toSnapshot({ ...WIRE, controller: "stopped" } as never)], pageParams: [undefined] });
		const { result } = renderHook(() => useConversationCommands("ao-1"), {
			wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
		});
		const posted = () => postMock.mock.calls.map(([path]) => path).filter((path) => path === RESUME || path === MESSAGES);

		let sending: Promise<unknown> = Promise.resolve();
		act(() => {
			sending = result.current.send({ text: "wake up", clientMessageId: "m1" });
		});
		await waitFor(() => expect(result.current.localEchos).toMatchObject([{ clientMessageId: "m1" }]));
		expect(posted()).toEqual([RESUME]);

		await act(async () => {
			resumed.resolve({ data: {}, error: undefined, response: { status: 200 } });
			await sending;
		});
		expect(posted()).toEqual([RESUME, MESSAGES]);
	});

	describe("sending to an archived chat", () => {
		const RESTORE = "/api/v1/sessions/{sessionId}/restore";
		const MESSAGES = "/api/v1/sessions/{sessionId}/conversation/messages";
		const archived = { id: "ao-1", workspaceId: "project-1", isTerminated: true, status: "terminated" };
		function archivedClient() {
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
			queryClient.setQueryData(workspaceQueryKey, [{ id: "project-1", sessions: [archived] }]);
			return queryClient;
		}
		const archivedInCache = (queryClient: QueryClient) =>
			(queryClient.getQueryData(workspaceQueryKey) as { sessions: { isTerminated?: boolean }[] }[])[0]?.sessions[0]?.isTerminated;
		const paths = () => postMock.mock.calls.map(([path]) => path);
		const sentIds = () => postMock.mock.calls
			.filter(([path]) => path === MESSAGES)
			.map(([, request]) => (request as { body: { clientMessageId: string } }).body.clientMessageId);

		it("shows the message at once, restores, then sends it once after the restore", async () => {
			const restored = deferred<{ data: object; error: undefined }>();
			postMock.mockImplementation((path: string) => path === RESTORE
				? restored.promise
				: Promise.resolve({ data: { turnId: "turn-1", state: "running" }, error: undefined }));
			const queryClient = archivedClient();
			const { result } = renderHook(() => useConversationCommands("ao-1", undefined, true), {
				wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
			});

			let sending: Promise<unknown> = Promise.resolve();
			act(() => {
				sending = result.current.send({ text: "pick this up", clientMessageId: "m1" });
			});
			await waitFor(() => expect(result.current.localEchos.map((echo) => echo.clientMessageId)).toEqual(["m1"]));
			expect(result.current.localEchos[0]?.text).toBe("pick this up");
			expect(paths()).toEqual([RESTORE]);
			// Nothing marks it active before the daemon confirms the restore.
			expect(archivedInCache(queryClient)).toBe(true);
			// A second Enter while restoring cannot send the message twice.
			await expect(result.current.send({ text: "pick this up", clientMessageId: "m2" })).rejects.toThrow();

			await act(async () => {
				restored.resolve({ data: {}, error: undefined });
				await sending;
			});
			expect(paths().filter((path) => path === RESTORE)).toHaveLength(1);
			expect(paths().indexOf(RESTORE)).toBeLessThan(paths().indexOf(MESSAGES));
			expect(sentIds()).toEqual(["m1"]);
		});

		it("stages a file taken during the restore only once the restore is done", async () => {
			const ATTACHMENTS = "/api/v1/sessions/{sessionId}/attachments";
			const restored = deferred<{ data: object; error: undefined }>();
			postMock.mockImplementation((path: string) => path === RESTORE
				? restored.promise
				: Promise.resolve({ data: path === ATTACHMENTS ? { paths: [".ao/attachments/a.png"] } : { turnId: "turn-1", state: "running" }, error: undefined }));
			const queryClient = archivedClient();
			const { result } = renderHook(() => ({ commands: useConversationCommands("ao-1", undefined, true), stage: useStageAttachments("ao-1", undefined, true) }), {
				wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
			});

			let sending: Promise<unknown> = Promise.resolve();
			act(() => {
				sending = result.current.commands.send({ text: "pick this up", clientMessageId: "m1" });
			});
			await waitFor(() => expect(paths()).toEqual([RESTORE]));
			const staging = result.current.stage([{ mimeType: "image/png", data: "iVBORw0KGgo=" }]);
			const removed = new AbortController();
			const cancelled = result.current.stage([{ mimeType: "image/png", data: "iVBORw0KGgo=" }], removed.signal).catch((error: unknown) => error);
			removed.abort();
			await act(async () => {});
			expect(paths()).toEqual([RESTORE]);

			await act(async () => {
				restored.resolve({ data: {}, error: undefined });
				await sending;
			});
			await expect(staging).resolves.toEqual([".ao/attachments/a.png"]);
			expect(await cancelled).toMatchObject({ name: "AbortError" });
			expect(paths().filter((path) => path === ATTACHMENTS)).toHaveLength(1);
		});

		it("stages nothing when the restore fails", async () => {
			apiErrorMessageMock.mockImplementation((error: { message?: string }, fallback: string) => error?.message ?? fallback);
			const restored = deferred<{ data: undefined; error: object; response: { status: number } }>();
			postMock.mockImplementation((path: string) => path === RESTORE ? restored.promise : Promise.reject(new Error(`unexpected ${path}`)));
			const queryClient = archivedClient();
			const { result } = renderHook(() => ({ commands: useConversationCommands("ao-1", undefined, true), stage: useStageAttachments("ao-1", undefined, true) }), {
				wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
			});

			let sending: Promise<unknown> = Promise.resolve();
			act(() => {
				sending = result.current.commands.send({ text: "keep me", clientMessageId: "m1" }).catch(() => undefined);
			});
			await waitFor(() => expect(paths()).toEqual([RESTORE]));
			const staging = result.current.stage([{ mimeType: "image/png", data: "iVBORw0KGgo=" }]).catch((error: unknown) => error);
			await act(async () => {
				restored.resolve({ data: undefined, error: { code: "WORKSPACE_RESTORE_FAILED", message: "Workspace restore failed" }, response: { status: 500 } });
				await sending;
			});
			expect(await staging).toMatchObject({ code: "SESSION_RESTORE_FAILED" });
			expect(paths()).toEqual([RESTORE]);
		});

		it("sends nothing and keeps the session archived when the restore fails", async () => {
			apiErrorMessageMock.mockImplementation((error: { message?: string }, fallback: string) => error?.message ?? fallback);
			postMock.mockResolvedValue({ data: undefined, error: { code: "WORKSPACE_RESTORE_FAILED", message: "Workspace restore failed" }, response: { status: 500 } });
			const queryClient = archivedClient();
			const { result } = renderHook(() => useConversationCommands("ao-1", undefined, true), {
				wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
			});

			let failure: unknown;
			await act(async () => {
				failure = await result.current.send({ text: "keep me", clientMessageId: "m1" }).catch((error: unknown) => error);
			});
			expect(failure).toMatchObject({ code: "SESSION_RESTORE_FAILED", message: "Workspace restore failed" });
			expect(paths()).toEqual([RESTORE]);
			expect(result.current.localEchos).toEqual([]);
			expect(archivedInCache(queryClient)).toBe(true);

			// The failed attempt released the session: sending again retries the restore.
			await act(async () => {
				await result.current.send({ text: "keep me", clientMessageId: "m2" }).catch(() => undefined);
			});
			expect(paths()).toEqual([RESTORE, RESTORE]);
		});

		it("sends when another window restored the session first", async () => {
			postMock.mockImplementation((path: string) => Promise.resolve(path === RESTORE
				? { data: undefined, error: { code: "SESSION_NOT_RESTORABLE", message: "Session is not restorable" }, response: { status: 409 } }
				: { data: { turnId: "turn-1", state: "running" }, error: undefined }));
			const { result } = renderHook(() => useConversationCommands("ao-1", undefined, true), { wrapper });

			await act(async () => {
				await result.current.send({ text: "already back", clientMessageId: "m1" });
			});
			expect(paths()).toEqual([RESTORE, MESSAGES]);
			expect(sentIds()).toEqual(["m1"]);
		});

		it("retries an unanswered send after a restore with the same message id", async () => {
			let restores = 0;
			let sends = 0;
			postMock.mockImplementation((path: string) => {
				if (path === RESTORE) {
					restores += 1;
					// The first restore took; the session is live by the retry.
					return Promise.resolve(restores === 1
						? { data: {}, error: undefined }
						: { data: undefined, error: { code: "SESSION_NOT_RESTORABLE", message: "Session is not restorable" }, response: { status: 409 } });
				}
				sends += 1;
				// The first send's answer is lost; the daemon answers the retry as a duplicate.
				return sends === 1 ? Promise.reject(new TypeError("Failed to fetch")) : Promise.resolve({ data: { duplicate: true }, error: undefined });
			});
			const { result } = renderHook(() => useConversationCommands("ao-1", undefined, true), { wrapper });

			await act(async () => {
				await expect(result.current.send({ text: "once", clientMessageId: "m1" })).rejects.toBeInstanceOf(TypeError);
			});
			await act(async () => {
				await result.current.send({ text: "once", clientMessageId: "m1" });
			});
			expect(paths()).toEqual([RESTORE, MESSAGES, RESTORE, MESSAGES]);
			expect(sentIds()).toEqual(["m1", "m1"]);
			expect(result.current.localEchos).toEqual([]);
		});
	});
});

describe("useConversationSkills polling", () => {
	function skillsWrapper(queryClient: QueryClient) {
		return function Wrapper({ children }: { children: ReactNode }) {
			return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
		};
	}

	it("stops polling while the controller is not ready", async () => {
		vi.useFakeTimers();
		try {
			// The daemon answers 409 CHAT_CONTROLLER_NOT_READY while no live controller
			// owns the session. A fixed-interval poll would re-request the catalog every
			// minute for as long as the surface stayed mounted, turning one readiness
			// conflict into a steady stream of 409s.
			apiErrorCodeMock.mockReturnValue("CHAT_CONTROLLER_NOT_READY");
			getMock.mockResolvedValue({ error: { code: "CHAT_CONTROLLER_NOT_READY" } });
			const queryClient = new QueryClient({
				defaultOptions: { queries: { retry: false } },
			});

			renderHook(() => useConversationSkills("ao-skills", true), {
				wrapper: skillsWrapper(queryClient),
			});

			await act(async () => {
				await vi.advanceTimersByTimeAsync(0);
			});
			expect(getMock).toHaveBeenCalledTimes(1);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(5 * 60_000);
			});
			// No further requests: the readiness conflict backs the poll off entirely.
			expect(getMock).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("rechecks an early empty list quickly, then polls at the normal pace", async () => {
		vi.useFakeTimers();
		try {
			// An ACP agent publishes its commands a few seconds after it starts, so the
			// first answer is often empty. It is asked again every few seconds until the
			// empty answer has held for the grace period, then once a minute: an empty
			// catalog is still a real answer, and a skill published later shows up.
			getMock.mockResolvedValue({ data: { skills: [] } });
			const queryClient = new QueryClient({
				defaultOptions: { queries: { retry: false } },
			});

			const { result } = renderHook(() => useConversationSkills("ao-skills-ok", true), {
				wrapper: skillsWrapper(queryClient),
			});

			await act(async () => {
				await vi.advanceTimersByTimeAsync(0);
			});
			expect(getMock).toHaveBeenCalledTimes(1);
			expect(result.current.loading).toBe(true);
			// Not yet the list to remember: it may still be filled in.
			expect(result.current.settled).toBe(false);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(10_000);
			});
			expect(getMock.mock.calls.length).toBeGreaterThanOrEqual(4);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(15_000);
			});
			// Believed now: `/` is an ordinary character again, and the empty list is
			// what gets remembered, so removed skills stop being offered.
			expect(result.current.loading).toBe(false);
			expect(result.current.skills).toEqual([]);
			expect(result.current.settled).toBe(true);
			const settledCalls = getMock.mock.calls.length;

			await act(async () => {
				await vi.advanceTimersByTimeAsync(30_000);
			});
			expect(getMock).toHaveBeenCalledTimes(settledCalls);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(35_000);
			});
			expect(getMock).toHaveBeenCalledTimes(settledCalls + 1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("restarts the grace period when the controller comes back", async () => {
		vi.useFakeTimers();
		try {
			// A restart keeps the session's query, and with it an empty answer from the
			// last controller. That old answer must not count toward the new one's
			// grace period, or the first fresh empty answer would be believed at once
			// and skills published moments later would wait a full minute.
			getMock.mockResolvedValue({ data: { skills: [] } });
			const queryClient = new QueryClient({
				defaultOptions: { queries: { retry: false } },
			});
			queryClient.setQueryData(conversationSkillsQueryKey("ao-skills-restart"), [], { updatedAt: Date.now() - 5 * 60_000 });

			const { result, rerender } = renderHook(
				({ enabled }: { enabled: boolean }) => useConversationSkills("ao-skills-restart", enabled),
				{ wrapper: skillsWrapper(queryClient), initialProps: { enabled: false } },
			);
			expect(result.current.settled).toBe(false);

			rerender({ enabled: true });
			await act(async () => {
				await vi.advanceTimersByTimeAsync(0);
			});
			expect(getMock).toHaveBeenCalledTimes(1);
			expect(result.current.settled).toBe(false);
			expect(result.current.loading).toBe(true);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(6_000);
			});
			// Still rechecked quickly rather than once a minute.
			expect(getMock.mock.calls.length).toBeGreaterThanOrEqual(3);
		} finally {
			vi.useRealTimers();
		}
	});

	it("polls once a minute after a non-empty list", async () => {
		vi.useFakeTimers();
		try {
			getMock.mockResolvedValue({ data: { skills: [{ name: "review", displayName: "review", source: "repo" }] } });
			const queryClient = new QueryClient({
				defaultOptions: { queries: { retry: false } },
			});

			renderHook(() => useConversationSkills("ao-skills-full", true), {
				wrapper: skillsWrapper(queryClient),
			});

			await act(async () => {
				await vi.advanceTimersByTimeAsync(0);
			});
			expect(getMock).toHaveBeenCalledTimes(1);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(59_000);
			});
			expect(getMock).toHaveBeenCalledTimes(1);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(1_000);
			});
			expect(getMock).toHaveBeenCalledTimes(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it("bounds each read so a provider that never answers cannot hold the list", async () => {
		getMock.mockResolvedValue({ data: { skills: [] } });
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});

		renderHook(() => useConversationSkills("ao-skills-timeout", true), {
			wrapper: skillsWrapper(queryClient),
		});

		await waitFor(() => expect(getMock).toHaveBeenCalled());
		expect(getMock).toHaveBeenCalledWith(
			"/api/v1/sessions/{sessionId}/conversation/skills",
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);
	});

	it("shows the remembered list until the live one arrives", async () => {
		// `/` must open at once on a chat whose agent is still starting: the list it
		// reported last time stands in, and the live answer replaces it.
		let answer: (value: unknown) => void = () => undefined;
		getMock.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const remembered = [{ name: "old-skill", displayName: "old-skill", source: "agent" }];

		const { result } = renderHook(() => useConversationSkills("ao-skills-remembered", true, undefined, remembered), {
			wrapper: skillsWrapper(queryClient),
		});

		expect(result.current.skills).toEqual(remembered);
		expect(result.current.remembered).toBe(true);
		expect(result.current.loading).toBe(false);
		expect(result.current.settled).toBe(false);

		const live = [{ name: "new-skill", displayName: "new-skill", source: "agent" }];
		await act(async () => {
			answer({ data: { skills: live } });
		});
		await waitFor(() => expect(result.current.skills).toEqual(live));
		expect(result.current.remembered).toBe(false);
		expect(result.current.settled).toBe(true);
	});

	it("keeps the remembered list while an early empty answer may still be filled in", async () => {
		getMock.mockResolvedValue({ data: { skills: [] } });
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const remembered = [{ name: "old-skill", displayName: "old-skill", source: "agent" }];

		const { result } = renderHook(() => useConversationSkills("ao-skills-early-empty", true, undefined, remembered), {
			wrapper: skillsWrapper(queryClient),
		});

		await waitFor(() => expect(getMock).toHaveBeenCalled());
		expect(result.current.skills).toEqual(remembered);
	});

	it("shows the remembered list without asking while the agent is not running", () => {
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const remembered = [{ name: "old-skill", displayName: "old-skill", source: "agent" }];

		const { result } = renderHook(() => useConversationSkills("ao-skills-asleep", false, undefined, remembered), {
			wrapper: skillsWrapper(queryClient),
		});

		expect(getMock).not.toHaveBeenCalled();
		expect(result.current.skills).toEqual(remembered);
		// Nothing is being read, so there is nothing to say is loading.
		expect(result.current.loading).toBe(false);
	});
});


describe("toSnapshot", () => {
	it.each([
		{ action: "accept", content: { question_0: "keep", question_0_custom: "Tell me the names first" }, expectedAction: "accept" },
		{ action: "decline", content: undefined, expectedAction: "decline" },
		{ action: "cancel", content: undefined, expectedAction: "cancel" },
		{ action: "unknown", content: {}, expectedAction: undefined },
	])("decodes structured input resolution $action from persisted activity details", ({ action, content, expectedAction }) => {
		const snapshot = toSnapshot({
			conversationId: "c1", sessionId: "s1", harness: "claude-code", mode: "chat", controller: "ready",
			latestSequence: 1, oldestSequence: 1, hasMoreBefore: false, turns: [], messages: [], settings: {},
			branchedFromEarlierMessage: false, continueTurnId: "", nativeForkAvailableAfterSequence: 0,
			activities: [{
				kind: "activity", id: "input-1", sequence: 1, revision: 1, activityKind: "user_input",
				status: "resolved", summary: "Choose worktrees", createdAt: "2026-10-19T00:00:00Z",
				detail: { action, content },
			}],
		});
		const item = snapshot.items[0];
		if (item?.kind !== "activity") throw new Error("missing input activity");
		expect(item.inputResponse?.action).toBe(expectedAction);
		if (expectedAction) expect(item.inputResponse?.content).toEqual(content);
	});

	it("keeps the client ID and routing when a queued message replaces its echo", () => {
		const snapshot = toSnapshot({
			conversationId: "c1",
			sessionId: "s1",
			harness: "claude-code",
			mode: "chat",
			controller: "ready",
			latestSequence: 1,
			turns: [{ id: "t1", state: "queued", requestedAt: "2026-10-08T00:00:00Z", switchTo: "codex", resetContext: true }],
			messages: [
				{
					kind: "message",
					id: "m1",
					turnId: "t1",
					sequence: 1,
					revision: 0,
					role: "user",
					origin: "human",
					text: "hi",
					clientMessageId: "client-1",
					editAvailable: true,
					streaming: false,
					createdAt: "2026-10-08T00:00:00Z",
				},
			],
			activities: [],
		} as unknown as Parameters<typeof toSnapshot>[0]);

		const message = snapshot.items.find((item) => item.kind === "message");
		expect(message).toMatchObject({ id: "m1", clientMessageId: "client-1" });
		expect(snapshot.turns[0]).toMatchObject({ id: "t1", switchTo: "codex", resetContext: true });
	});
});

it("loads a small initial page and keeps older history through refreshes and revisits", async () => {
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const local = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
	const message = (sequence: number, text = `Message ${sequence}`, revision = 1) => ({
		id: `m${sequence}`, sequence, revision, role: "assistant", origin: "provider", text,
		streaming: false, createdAt: "2026-11-12T00:00:00Z",
	});
	let latest = [message(31), message(32)];
	getMock.mockImplementation((_path, options) => {
		const older = options.params.query.beforeSequence !== undefined;
		return Promise.resolve({ data: {
			conversationId: "conv-1", sessionId: "ao-1", harness: "codex", mode: "chat", controller: "ready", settings: {},
			latestSequence: 32, oldestSequence: older ? 1 : 31, hasMoreBefore: !older,
			turns: [], messages: older ? [message(1), message(2)] : latest, activities: [],
		} });
	});
	const first = renderHook(() => useConversation("ao-1"), { wrapper: local });
	await waitFor(() => expect(first.result.current.snapshot?.items).toHaveLength(2));
	expect(getMock.mock.calls[0][1].params.query).toEqual({ limit: 30, beforeSequence: undefined, outputLimit: 512 });
	expect(first.result.current.hasOlder).toBe(true);

	act(() => first.result.current.loadOlder());
	await waitFor(() => expect(first.result.current.snapshot?.items.map((item) => item.id)).toEqual(["m1", "m2", "m31", "m32"]));
	expect(getMock.mock.calls[1][1].params.query).toEqual({ limit: 200, beforeSequence: 31, outputLimit: 512 });
	expect(first.result.current.hasOlder).toBe(false);

	latest = [message(31), message(32, "Updated answer", 2)];
	await act(async () => { await queryClient.invalidateQueries({ queryKey: ["conversation", "ao-1"] }); });
	await waitFor(() => expect(first.result.current.snapshot?.items.at(-1)).toMatchObject({ text: "Updated answer", revision: 2 }));
	expect(first.result.current.snapshot?.items.map((item) => item.id)).toEqual(["m1", "m2", "m31", "m32"]);
	first.unmount();
	getMock.mockClear();
	const revisit = renderHook(() => useConversation("ao-1"), { wrapper: local });
	expect(revisit.result.current.snapshot?.items).toHaveLength(4);
	expect(getMock).not.toHaveBeenCalled();
	revisit.unmount();
	queryClient.clear();
});

it("keeps a live refresh that is in flight when older history starts loading", async () => {
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const local = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
	const page = (latestSequence: number, older = false) => ({
		data: {
			conversationId: "conv-1", sessionId: "ao-1", harness: "codex", mode: "chat", controller: "ready", settings: {},
			latestSequence, oldestSequence: older ? 1 : 20, hasMoreBefore: !older, turns: [], messages: [], activities: [],
		},
		error: undefined,
	});
	const refresh = deferred<ReturnType<typeof page>>();
	getMock.mockReset()
		.mockResolvedValueOnce(page(20))
		.mockReturnValueOnce(refresh.promise)
		.mockResolvedValue(page(20, true));
	const { result } = renderHook(() => useConversation("ao-1"), { wrapper: local });
	await waitFor(() => expect(result.current.snapshot?.latestSequence).toBe(20));

	// A conversation event starts a refresh; the reader scrolls to the top before it lands.
	void queryClient.invalidateQueries({ queryKey: ["conversation", "ao-1"] }, { cancelRefetch: false });
	await waitFor(() => expect(getMock).toHaveBeenCalledTimes(2));
	act(() => result.current.loadOlder());
	await act(async () => { refresh.resolve(page(21)); });

	await waitFor(() => expect(result.current.snapshot?.latestSequence).toBe(21));
	// Asked for during the refresh, the older page loads once the refresh lands.
	await waitFor(() => expect(result.current.hasOlder).toBe(false));
	expect(getMock.mock.calls.at(-1)?.[1].params.query).toMatchObject({ beforeSequence: 20 });
	expect(result.current.snapshot?.latestSequence).toBe(21);
});

it("keeps a local chat on screen when only its older page fails", async () => {
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 0 } } });
	const local = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
	getMock.mockReset().mockImplementation((_path, options) => Promise.resolve(options.params.query.beforeSequence === undefined
		? { data: {
			conversationId: "conv-1", sessionId: "ao-1", harness: "codex", mode: "chat", controller: "ready", settings: {},
			latestSequence: 20, oldestSequence: 20, hasMoreBefore: true, turns: [], activities: [],
			messages: [{ id: "m20", sequence: 20, revision: 1, role: "assistant", origin: "provider", text: "Latest", streaming: false, createdAt: "2026-11-18T00:00:00Z" }],
		} }
		: { error: { code: "INTERNAL", message: "older page failed" } }));
	const { result } = renderHook(() => useConversation("ao-1"), { wrapper: local });
	await waitFor(() => expect(result.current.snapshot?.items).toHaveLength(1));

	act(() => result.current.loadOlder());
	await waitFor(() => expect(queryClient.getQueryCache().find({ queryKey: ["conversation", "ao-1"] })?.state.error).toBeTruthy());
	await waitFor(() => expect(result.current.isLoadingOlder).toBe(false));
	expect(result.current.error).toBeUndefined();
	expect(result.current.snapshot?.items.map((item) => item.id)).toEqual(["m20"]);
	expect(result.current.hasOlder).toBe(true);
	queryClient.clear();
});

describe("opening a local chat it has cached", () => {
	const page = (latestSequence: number, oldestSequence: number, hasMoreBefore: boolean, turnState = "running", activeBranchId?: string) => ({
		data: {
			conversationId: "conv-1", sessionId: "ao-1", harness: "codex", mode: "chat", controller: "ready", settings: {},
			latestSequence, oldestSequence, hasMoreBefore, activeBranchId,
			turns: [{ id: "t1", state: turnState, requestedAt: "2026-11-16T00:00:00Z" }], messages: [], activities: [],
		},
		error: undefined,
	});
	const mount = (queryClient: QueryClient) => renderHook(() => useConversation("ao-1"), {
		wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
	});

	it("leaves an open read in flight to land instead of merging a tail it would overwrite", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const key = conversationQueryKey("ao-1");
		const openRead = deferred<ReturnType<typeof page>>();
		getMock.mockReset()
			.mockResolvedValueOnce(page(20, 1, false))
			.mockReturnValueOnce(openRead.promise)
			.mockRejectedValue(new Error("read during the open read"));
		const first = mount(queryClient);
		await waitFor(() => expect(first.result.current.snapshot?.latestSequence).toBe(20));
		first.unmount();
		await queryClient.invalidateQueries({ queryKey: key });

		const second = mount(queryClient);
		await waitFor(() => expect(getMock).toHaveBeenCalledTimes(2));
		// An event for the open chat arrives while its open read is in flight.
		await expect(refreshLocalConversationTail(queryClient, "ao-1")).resolves.toBe(false);
		expect(getMock).toHaveBeenCalledTimes(2);
		await act(async () => { openRead.resolve(page(21, 1, false)); });
		await waitFor(() => expect(second.result.current.snapshot?.latestSequence).toBe(21));
		second.unmount();
	});

	it("reads only the live page when the chat changed while closed, keeping older pages", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		getMock.mockReset()
			.mockResolvedValueOnce(page(20, 11, true))
			.mockResolvedValueOnce(page(20, 1, false))
			.mockResolvedValueOnce(page(21, 11, true, "completed"))
			.mockRejectedValue(new Error("an older page was read again"));
		const first = mount(queryClient);
		await waitFor(() => expect(first.result.current.snapshot?.latestSequence).toBe(20));
		act(() => first.result.current.loadOlder());
		await waitFor(() => expect(first.result.current.hasOlder).toBe(false));
		first.unmount();

		// The turn finishes while another session is on screen: the event only marks the chat stale.
		await queryClient.invalidateQueries({ queryKey: conversationQueryKey("ao-1") });
		expect(getMock).toHaveBeenCalledTimes(2);

		const second = mount(queryClient);
		await waitFor(() => expect(second.result.current.snapshot?.turns[0]?.state).toBe("completed"));
		expect(getMock).toHaveBeenCalledTimes(3);
		expect(getMock.mock.calls[2][1]).toMatchObject({ params: { query: { beforeSequence: undefined } } });
		expect(second.result.current.snapshot).toMatchObject({ latestSequence: 21, oldestSequence: 1 });
		expect(second.result.current.hasOlder).toBe(false);
	});

	it("uses an afterSequence delta to merge a settled turn on reopen instead of reading the whole page", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const initial = {
			data: {
				conversationId: "conv-1", sessionId: "ao-1", harness: "codex", mode: "chat", controller: "busy", settings: {},
				latestSequence: 4, oldestSequence: 1, hasMoreBefore: false,
				turns: [
					{ id: "t1", state: "completed", requestedAt: "2026-11-16T00:00:01Z" },
					{ id: "t2", state: "running", requestedAt: "2026-11-16T00:00:02Z" },
				],
				messages: [
					{ id: "m1", turnId: "t1", sequence: 1, revision: 1, role: "user", origin: "human", text: "hi", createdAt: "" },
					{ id: "r1", turnId: "t1", sequence: 2, revision: 1, role: "assistant", origin: "provider", text: "hello", createdAt: "" },
					{ id: "m2", turnId: "t2", sequence: 3, revision: 1, role: "user", origin: "human", text: "work", createdAt: "" },
					{ id: "r2", turnId: "t2", sequence: 4, revision: 1, role: "assistant", origin: "provider", text: "working", createdAt: "" },
				],
				activities: [],
			},
			error: undefined,
		};
		const delta = {
			data: {
				conversationId: "conv-1", sessionId: "ao-1", harness: "codex", mode: "chat", controller: "ready", settings: {},
				afterSequence: 2, latestSequence: 5, oldestSequence: 3, hasMoreBefore: false,
				turns: [{ id: "t2", state: "completed", requestedAt: "2026-11-16T00:00:02Z" }],
				messages: [
					{ id: "m2", turnId: "t2", sequence: 3, revision: 1, role: "user", origin: "human", text: "work", createdAt: "" },
					{ id: "r2", turnId: "t2", sequence: 5, revision: 2, role: "assistant", origin: "provider", text: "all done", createdAt: "" },
				],
				activities: [],
			},
			error: undefined,
		};
		getMock.mockReset()
			.mockResolvedValueOnce(initial)
			.mockResolvedValueOnce(delta)
			.mockRejectedValue(new Error("fell back to a full page read"));
		const first = mount(queryClient);
		await waitFor(() => expect(first.result.current.snapshot?.latestSequence).toBe(4));
		first.unmount();

		await queryClient.invalidateQueries({ queryKey: conversationQueryKey("ao-1") });
		const second = mount(queryClient);
		await waitFor(() => expect(second.result.current.snapshot?.controller.state).toBe("ready"));
		expect(getMock).toHaveBeenCalledTimes(2);
		expect(getMock.mock.calls[1][1]).toMatchObject({ params: { query: { afterSequence: 2, limit: 30 } } });
		expect(second.result.current.snapshot?.turns.map((turn) => `${turn.id}:${turn.state}`)).toEqual(["t1:completed", "t2:completed"]);
		expect(second.result.current.snapshot?.items.map((item) => item.id)).toEqual(["m1", "r1", "m2", "r2"]);
		second.unmount();
	});

	it("reads only the tail after a send instead of re-paging the chat", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		const turn = (id: string, state: string, second: number) => ({ id, state, requestedAt: `2026-11-16T00:00:0${second}Z` });
		const message = (id: string, turnId: string, sequence: number, role: "user" | "assistant", text: string) =>
			({ id, turnId, sequence, revision: 1, role, origin: role === "user" ? "human" : "provider", text, createdAt: "" });
		const live = {
			conversationId: "conv-1", sessionId: "ao-1", harness: "codex", mode: "chat", controller: "ready", settings: {},
			latestSequence: 4, oldestSequence: 1, hasMoreBefore: true,
			turns: [turn("t1", "completed", 1), turn("t2", "completed", 2)],
			messages: [message("m1", "t1", 1, "user", "hi"), message("r1", "t1", 2, "assistant", "hello"), message("m2", "t2", 3, "user", "work"), message("r2", "t2", 4, "assistant", "done")],
			activities: [],
		};
		const tail = {
			...live, controller: "busy", afterSequence: 2, latestSequence: 5, oldestSequence: 3, hasMoreBefore: false,
			turns: [turn("t2", "completed", 2), turn("t3", "running", 3)],
			messages: [message("m2", "t2", 3, "user", "work"), message("r2", "t2", 4, "assistant", "done"), message("m3", "t3", 5, "user", "more")],
		};
		getMock.mockReset()
			.mockResolvedValueOnce({ data: live, error: undefined })
			.mockResolvedValueOnce({ data: tail, error: undefined })
			.mockRejectedValue(new Error("re-paged the whole chat"));
		postMock.mockResolvedValue({ data: { duplicate: false, state: "running", turnId: "t3" }, error: undefined });
		const view = mount(queryClient);
		await waitFor(() => expect(view.result.current.snapshot?.latestSequence).toBe(4));
		const invalidate = vi.spyOn(queryClient, "invalidateQueries");
		const commands = renderHook(() => useConversationCommands("ao-1"), {
			wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
		});

		await act(async () => { await commands.result.current.send("more"); });

		await waitFor(() => expect(view.result.current.snapshot?.items.map((item) => item.id)).toEqual(["m1", "r1", "m2", "r2", "m3"]));
		expect(getMock).toHaveBeenCalledTimes(2);
		expect(getMock.mock.calls[1][1]).toMatchObject({ params: { query: { afterSequence: 2, limit: 30 } } });
		// The live page keeps its oldest rows: nothing above the view is dropped and remounted.
		expect(view.result.current.snapshot).toMatchObject({ oldestSequence: 1, hasMoreBefore: true });
		expect(invalidate).not.toHaveBeenCalledWith({ queryKey: conversationQueryKey("ao-1") });
		commands.unmount();
		view.unmount();
	});

	it("reloads the chat after a send when an older-page read overlapped its tail", async () => {
		// The older read copied the live page before the tail merged and writes it back
		// when it lands, so the send takes the full reload instead of trusting the tail.
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		const turn = (id: string, state: string, second: number) => ({ id, state, requestedAt: `2026-11-16T00:00:0${second}Z` });
		const message = (id: string, turnId: string, sequence: number, role: "user" | "assistant", text: string) =>
			({ id, turnId, sequence, revision: 1, role, origin: role === "user" ? "human" : "provider", text, createdAt: "" });
		const live = {
			conversationId: "conv-1", sessionId: "ao-1", harness: "codex", mode: "chat", controller: "ready", settings: {},
			latestSequence: 6, oldestSequence: 3, hasMoreBefore: true,
			turns: [turn("t1", "completed", 1), turn("t2", "completed", 2)],
			messages: [message("m1", "t1", 3, "user", "hi"), message("r1", "t1", 4, "assistant", "hello"), message("m2", "t2", 5, "user", "work"), message("r2", "t2", 6, "assistant", "done")],
			activities: [],
		};
		const olderPage = { ...live, latestSequence: 2, oldestSequence: 1, hasMoreBefore: false, turns: [turn("t0", "completed", 0)], messages: [message("m0", "t0", 1, "user", "old"), message("r0", "t0", 2, "assistant", "older")] };
		const tail = { ...live, controller: "busy", afterSequence: 4, latestSequence: 7, oldestSequence: 5, hasMoreBefore: false, turns: [turn("t2", "completed", 2), turn("t3", "running", 3)], messages: [message("m2", "t2", 5, "user", "work"), message("r2", "t2", 6, "assistant", "done"), message("m3", "t3", 7, "user", "more")] };
		const tailRead = deferred<{ data: typeof tail; error: undefined }>();
		const olderRead = deferred<{ data: typeof olderPage; error: undefined }>();
		getMock.mockReset().mockImplementation((_path: string, init: { params: { query: { afterSequence?: number; beforeSequence?: number } } }) => {
			const { afterSequence, beforeSequence } = init.params.query;
			if (afterSequence) return tailRead.promise;
			if (beforeSequence) return olderRead.promise;
			return Promise.resolve({ data: live, error: undefined });
		});
		postMock.mockResolvedValue({ data: { duplicate: false, state: "running", turnId: "t3" }, error: undefined });
		const view = mount(queryClient);
		await waitFor(() => expect(view.result.current.snapshot?.latestSequence).toBe(6));
		const invalidate = vi.spyOn(queryClient, "invalidateQueries");
		const commands = renderHook(() => useConversationCommands("ao-1"), {
			wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
		});

		let sent: Promise<unknown> | undefined;
		act(() => { sent = commands.result.current.send("more"); });
		await waitFor(() => expect(getMock.mock.calls.some((call) => call[1].params.query.afterSequence)).toBe(true));
		act(() => view.result.current.loadOlder());
		await waitFor(() => expect(getMock.mock.calls.some((call) => call[1].params.query.beforeSequence)).toBe(true));
		await act(async () => {
			tailRead.resolve({ data: tail, error: undefined });
			await sent;
		});

		await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: conversationQueryKey("ao-1") }));
		olderRead.resolve({ data: olderPage, error: undefined });
		commands.unmount();
		view.unmount();
	});

	it("keeps the chat stale when it changes again before its open read lands", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const key = conversationQueryKey("ao-1");
		const openRead = deferred<ReturnType<typeof page>>();
		getMock.mockReset()
			.mockResolvedValueOnce(page(20, 1, false))
			.mockReturnValueOnce(openRead.promise)
			.mockResolvedValueOnce(page(22, 1, false, "completed"))
			.mockRejectedValue(new Error("read again"));
		const first = mount(queryClient);
		await waitFor(() => expect(first.result.current.snapshot?.latestSequence).toBe(20));
		first.unmount();
		await queryClient.invalidateQueries({ queryKey: key });

		// Opened and left again before its read lands; the turn finishes in between.
		const second = mount(queryClient);
		await waitFor(() => expect(getMock).toHaveBeenCalledTimes(2));
		second.unmount();
		await queryClient.invalidateQueries({ queryKey: key });
		await act(async () => { openRead.resolve(page(21, 1, false)); });
		await waitFor(() => expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true));

		const third = mount(queryClient);
		await waitFor(() => expect(third.result.current.snapshot?.latestSequence).toBe(22));
		expect(third.result.current.snapshot?.turns[0]?.state).toBe("completed");
		expect(getMock).toHaveBeenCalledTimes(3);
	});

	it("reads again when the chat changed while closed and reopened during its open read", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const key = conversationQueryKey("ao-1");
		const openRead = deferred<ReturnType<typeof page>>();
		getMock.mockReset()
			.mockResolvedValueOnce(page(20, 1, false))
			.mockReturnValueOnce(openRead.promise)
			.mockResolvedValueOnce(page(22, 1, false, "completed"))
			.mockRejectedValue(new Error("read again"));
		const first = mount(queryClient);
		await waitFor(() => expect(first.result.current.snapshot?.latestSequence).toBe(20));
		first.unmount();
		await queryClient.invalidateQueries({ queryKey: key });

		const second = mount(queryClient);
		await waitFor(() => expect(getMock).toHaveBeenCalledTimes(2));
		second.unmount();
		await queryClient.invalidateQueries({ queryKey: key });
		// Back before the first read lands: that read is still the one in flight.
		const third = mount(queryClient);
		await act(async () => { openRead.resolve(page(21, 1, false)); });

		await waitFor(() => expect(third.result.current.snapshot?.latestSequence).toBe(22));
		expect(getMock).toHaveBeenCalledTimes(3);
	});

	it("loads older history asked for during the open read after it, keeping the read's live page", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const openRead = deferred<ReturnType<typeof page>>();
		getMock.mockReset()
			.mockResolvedValueOnce(page(20, 11, true))
			.mockReturnValueOnce(openRead.promise)
			.mockResolvedValueOnce(page(10, 1, false, "completed"))
			.mockRejectedValue(new Error("read again"));
		const first = mount(queryClient);
		await waitFor(() => expect(first.result.current.snapshot?.latestSequence).toBe(20));
		first.unmount();
		await queryClient.invalidateQueries({ queryKey: conversationQueryKey("ao-1") });

		const second = mount(queryClient);
		await waitFor(() => expect(getMock).toHaveBeenCalledTimes(2));
		// The reader scrolls up before the open read lands.
		act(() => second.result.current.loadOlder());
		expect(getMock).toHaveBeenCalledTimes(2);
		await act(async () => { openRead.resolve(page(21, 11, true, "completed")); });

		await waitFor(() => expect(second.result.current.hasOlder).toBe(false));
		expect(getMock.mock.calls[2][1]).toMatchObject({ params: { query: { beforeSequence: 11 } } });
		expect(second.result.current.snapshot).toMatchObject({ latestSequence: 21, oldestSequence: 1 });
	});

	it("cancels a reload left running from before the chat closed so it cannot write over the open read", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const key = conversationQueryKey("ao-1");
		const reloadOlder = deferred<ReturnType<typeof page>>();
		getMock.mockReset()
			.mockResolvedValueOnce(page(20, 11, true))
			.mockResolvedValueOnce(page(10, 1, false))
			.mockResolvedValueOnce(page(20, 11, true))
			.mockReturnValueOnce(reloadOlder.promise)
			.mockResolvedValueOnce(page(21, 11, true, "completed"))
			.mockRejectedValue(new Error("read again"));
		const first = mount(queryClient);
		await waitFor(() => expect(first.result.current.snapshot?.latestSequence).toBe(20));
		act(() => first.result.current.loadOlder());
		await waitFor(() => expect(first.result.current.hasOlder).toBe(false));

		// An event reloads every page; the chat closes while the older one is still loading.
		void queryClient.invalidateQueries({ queryKey: key }, { cancelRefetch: false });
		await waitFor(() => expect(getMock).toHaveBeenCalledTimes(4));
		first.unmount();

		const second = mount(queryClient);
		await waitFor(() => expect(second.result.current.snapshot?.latestSequence).toBe(21));
		expect(second.result.current.snapshot).toMatchObject({ oldestSequence: 1 });
		await act(async () => { reloadOlder.resolve(page(10, 1, false)); });

		expect(queryClient.getQueryData<{ pages: { latestSequence: number }[] }>(key)?.pages[0]?.latestSequence).toBe(21);
		expect(getMock).toHaveBeenCalledTimes(5);
	});

	it("drops an open read that lands after the chat moved to another branch", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const key = conversationQueryKey("ao-1");
		const openRead = deferred<ReturnType<typeof page>>();
		getMock.mockReset()
			.mockResolvedValueOnce(page(20, 1, false, "running", "branch-a"))
			.mockReturnValueOnce(openRead.promise)
			.mockRejectedValue(new Error("read again"));
		const first = mount(queryClient);
		await waitFor(() => expect(first.result.current.snapshot?.latestSequence).toBe(20));
		first.unmount();
		await queryClient.invalidateQueries({ queryKey: key });

		const second = mount(queryClient);
		await waitFor(() => expect(getMock).toHaveBeenCalledTimes(2));
		// The reader switches branch; its refetch lands before the open read does.
		act(() => {
			queryClient.setQueryData(key, { pages: [toSnapshot(page(22, 1, false, "completed", "branch-b").data as never)], pageParams: [undefined] });
		});
		await act(async () => { openRead.resolve(page(21, 1, false, "completed", "branch-a")); });

		expect(queryClient.getQueryData<{ pages: { activeBranchId?: string; latestSequence: number }[] }>(key)?.pages[0])
			.toMatchObject({ activeBranchId: "branch-b", latestSequence: 22 });
		await waitFor(() => expect(second.result.current.snapshot).toMatchObject({ activeBranchId: "branch-b", latestSequence: 22 }));
		expect(getMock).toHaveBeenCalledTimes(2);
	});

	it("makes no request when the chat did not change while closed", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		getMock.mockReset().mockResolvedValueOnce(page(20, 1, false)).mockRejectedValue(new Error("read again"));
		const first = mount(queryClient);
		await waitFor(() => expect(first.result.current.snapshot?.latestSequence).toBe(20));
		first.unmount();

		const second = mount(queryClient);
		expect(second.result.current.snapshot?.latestSequence).toBe(20);
		await act(async () => {});
		expect(getMock).toHaveBeenCalledTimes(1);
	});
});

describe("Stop", () => {
	type StopProps = { turnId?: string };
	const renderStop = (initialProps: StopProps = { turnId: "turn-1" }) => renderHook(
		({ turnId }: StopProps) => useConversationCommands("ao-1", undefined, false, Boolean(turnId), turnId),
		{ initialProps, wrapper },
	);

	it("names the turn it stops and ignores a second press while that turn winds down", async () => {
		postMock.mockResolvedValue({ data: undefined, error: undefined, response: { status: 204 } });
		const { result } = renderStop();

		act(() => {
			result.current.interrupt();
			result.current.interrupt();
		});
		await waitFor(() => expect(result.current.stoppingTurn).toBe(true));
		act(() => {
			result.current.interrupt();
		});

		const stops = postMock.mock.calls.filter(([path]) => path === "/api/v1/sessions/{sessionId}/conversation/interrupt");
		expect(stops).toEqual([[
			"/api/v1/sessions/{sessionId}/conversation/interrupt",
			{ params: { path: { sessionId: "ao-1" } }, body: { turnId: "turn-1" } },
		]]);
	});

	it("stops the next turn normally once the stopped one is gone", async () => {
		postMock.mockResolvedValue({ data: undefined, error: undefined, response: { status: 204 } });
		const { result, rerender } = renderStop();
		act(() => {
			result.current.interrupt();
		});
		await waitFor(() => expect(result.current.stoppingTurn).toBe(true));

		rerender({ turnId: "turn-2" });
		expect(result.current.stoppingTurn).toBe(false);
		act(() => {
			result.current.interrupt();
		});
		await waitFor(() => expect(postMock).toHaveBeenLastCalledWith(
			"/api/v1/sessions/{sessionId}/conversation/interrupt",
			{ params: { path: { sessionId: "ao-1" } }, body: { turnId: "turn-2" } },
		));
	});

	// The turn ended before Stop landed. That is the answer to Stop, not a failure.
	it("shows no error when the turn had already ended", async () => {
		apiErrorCodeMock.mockReturnValue("CHAT_NO_ACTIVE_TURN");
		apiErrorMessageMock.mockReturnValue("there is no turn in flight to interrupt");
		postMock.mockResolvedValue({ data: undefined, error: { code: "CHAT_NO_ACTIVE_TURN" }, response: { status: 409 } });
		const { result } = renderStop();

		act(() => {
			result.current.interrupt();
		});
		await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(result.current.busy).toBe(false));
		expect(result.current.error).toBeUndefined();
	});

	// A turn the session has queued but not started yet answers "nothing to stop".
	// Stop must stay usable, or the turn could not be stopped once it starts.
	it("keeps Stop usable when the daemon had nothing to stop", async () => {
		apiErrorCodeMock.mockReturnValue("CHAT_NO_ACTIVE_TURN");
		postMock.mockResolvedValue({ data: undefined, error: { code: "CHAT_NO_ACTIVE_TURN" }, response: { status: 409 } });
		const { result } = renderStop();

		act(() => {
			result.current.interrupt();
		});
		await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(result.current.stoppingTurn).toBe(false));

		apiErrorCodeMock.mockReturnValue(undefined);
		postMock.mockResolvedValue({ data: undefined, error: undefined, response: { status: 204 } });
		act(() => {
			result.current.interrupt();
		});
		await waitFor(() => expect(postMock).toHaveBeenCalledTimes(2));
	});

	it("lets Stop be pressed again when the turn keeps running long after Stop landed", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			postMock.mockResolvedValue({ data: undefined, error: undefined, response: { status: 204 } });
			const { result } = renderStop();
			act(() => {
				result.current.interrupt();
			});
			await waitFor(() => expect(result.current.stoppingTurn).toBe(true));

			act(() => {
				vi.advanceTimersByTime(10_000);
			});
			expect(result.current.stoppingTurn).toBe(false);
			act(() => {
				result.current.interrupt();
			});
			await waitFor(() => expect(postMock).toHaveBeenCalledTimes(2));
		} finally {
			vi.useRealTimers();
		}
	});

	it("reports a Stop that failed and lets the user press it again", async () => {
		apiErrorCodeMock.mockReturnValue("INTERNAL");
		apiErrorMessageMock.mockReturnValue("session/cancel did not reach the agent");
		postMock.mockResolvedValue({ data: undefined, error: { code: "INTERNAL" }, response: { status: 500 } });
		const { result } = renderStop();

		act(() => {
			result.current.interrupt();
		});
		await waitFor(() => expect(result.current.error).toBe("session/cancel did not reach the agent"));
		await waitFor(() => expect(result.current.stoppingTurn).toBe(false));

		act(() => {
			result.current.interrupt();
		});
		await waitFor(() => expect(postMock).toHaveBeenCalledTimes(2));
	});

	it("drops a failed Stop's error once its turn is no longer running", async () => {
		apiErrorCodeMock.mockReturnValue("INTERNAL");
		apiErrorMessageMock.mockReturnValue("session/cancel did not reach the agent");
		postMock.mockResolvedValue({ data: undefined, error: { code: "INTERNAL" }, response: { status: 500 } });
		const { result, rerender } = renderStop();
		act(() => {
			result.current.interrupt();
		});
		await waitFor(() => expect(result.current.error).toBeDefined());

		rerender({ turnId: undefined });
		expect(result.current.error).toBeUndefined();
	});

	it("drops a steer refusal once the turn it was aimed at is gone", async () => {
		apiErrorCodeMock.mockImplementation((error: { code?: string } | undefined) => error?.code);
		apiErrorMessageMock.mockReturnValue("the agent did not collect the guidance");
		postMock.mockResolvedValue({ data: undefined, error: { code: "CHAT_TURN_NOT_STEERABLE" } });
		const { result, rerender } = renderStop();
		await act(async () => {
			await result.current.steer("go left").catch(() => {});
		});
		await waitFor(() => expect(result.current.steerRefusal).toBeDefined());

		rerender({ turnId: undefined });
		await waitFor(() => expect(result.current.steerRefusal).toBeUndefined());
	});

	it("does not show a refusal for an earlier turn that lands during the next one", async () => {
		const response = deferred<{ data: undefined; error: { code: string } }>();
		apiErrorCodeMock.mockImplementation((error: { code?: string } | undefined) => error?.code);
		postMock.mockReturnValue(response.promise);
		const { result, rerender } = renderStop();
		let steered: Promise<unknown> | undefined;
		act(() => {
			steered = result.current.steer("go left");
		});
		await waitFor(() => expect(result.current.steerPending).toBe(true));

		rerender({ turnId: "turn-2" });
		await act(async () => {
			response.resolve({ data: undefined, error: { code: "CHAT_NO_ACTIVE_TURN" } });
			await steered;
		});
		await waitFor(() => expect(result.current.steerPending).toBe(false));
		expect(result.current.steerRefusal).toBeUndefined();
	});

	it("does not bring back a refusal from before a turn once that turn ends", async () => {
		apiErrorCodeMock.mockImplementation((error: { code?: string } | undefined) => error?.code);
		postMock.mockResolvedValue({ data: undefined, error: { code: "CHAT_NO_ACTIVE_TURN" } });
		const { result, rerender } = renderStop({ turnId: undefined });
		await act(async () => {
			await result.current.steer("go left").catch(() => {});
		});
		await waitFor(() => expect(result.current.steerRefusal).toMatch(/Send it as a message instead/));

		rerender({ turnId: "turn-2" });
		expect(result.current.steerRefusal).toBeUndefined();
		rerender({ turnId: undefined });
		expect(result.current.steerRefusal).toBeUndefined();
	});

	it("still knows the harness cannot steer after the turn changes", async () => {
		apiErrorCodeMock.mockImplementation((error: { code?: string } | undefined) => error?.code);
		postMock.mockResolvedValue({ data: undefined, error: { code: "CHAT_STEER_UNSUPPORTED" } });
		const { result, rerender } = renderStop();
		await act(async () => {
			await result.current.steer("go left").catch(() => {});
		});
		await waitFor(() => expect(result.current.steerUnsupported).toBe(true));

		rerender({ turnId: "turn-2" });
		expect(result.current.steerUnsupported).toBe(true);
	});

	it("keeps a steer that is still in flight pending when the turn changes", async () => {
		const response = deferred<{ data: undefined; error: { code: string } }>();
		apiErrorCodeMock.mockImplementation((error: { code?: string } | undefined) => error?.code);
		postMock.mockReturnValue(response.promise);
		const { result, rerender } = renderStop();
		let steered: Promise<unknown> | undefined;
		act(() => {
			steered = result.current.steer("go left");
		});
		await waitFor(() => expect(result.current.steerPending).toBe(true));

		rerender({ turnId: undefined });
		expect(result.current.steerPending).toBe(true);

		await act(async () => {
			response.resolve({ data: undefined, error: { code: "CHAT_NO_ACTIVE_TURN" } });
			await steered;
		});
		await waitFor(() => expect(result.current.steerRefusal).toMatch(/Send it as a message instead/));
	});
});

describe("kept-alive chat mutations across Activity hide/show", () => {
	function readySnapshot(sessionId: string) {
		return toSnapshot({
			conversationId: `conv-${sessionId}`,
			sessionId,
			harness: "codex",
			mode: "chat",
			controller: "ready",
			latestSequence: 0,
			continueTurnId: "",
			branchedFromEarlierMessage: false,
			hasMoreBefore: false,
			nativeForkAvailableAfterSequence: 0,
			settings: { model: "gpt-5.6-terra" },
			turns: [],
			messages: [],
			activities: [],
		});
	}

	function keptChats(renderChat: (sessionId: string, commands: ReturnType<typeof useConversationCommands>) => ReactNode) {
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
		});
		const latest: { commands?: ReturnType<typeof useConversationCommands> } = {};
		function KeptChat({ sessionId }: { sessionId: string }) {
			const commands = useConversationCommands(sessionId);
			if (sessionId === "ao-1") latest.commands = commands;
			return renderChat(sessionId, commands);
		}
		const host = (activeId: string) => (
			<QueryClientProvider client={queryClient}>
				<TooltipProvider>
					<KeepRecentAlive activeKey={activeId}>
						<KeptChat key={activeId} sessionId={activeId} />
					</KeepRecentAlive>
				</TooltipProvider>
			</QueryClientProvider>
		);
		const { rerender } = render(host("ao-1"));
		return { latest, show: (activeId: string) => act(() => rerender(host(activeId))) };
	}

	it("clears sendPending and busy when a send settles while hidden in KeepRecentAlive", async () => {
		const firstResponse = deferred<{ data: { turnId: string }; error: undefined }>();
		const secondResponse = deferred<{ data: { turnId: string }; error: undefined }>();
		postMock
			.mockReturnValueOnce(firstResponse.promise)
			.mockReturnValueOnce(secondResponse.promise);
		const { latest, show } = keptChats((sessionId, commands) => (
			<ChatWorkspace
				snapshot={readySnapshot(sessionId)}
				busy={commands.busy}
				sendPending={commands.sendPending}
				onSend={(text, attachments, clientMessageId) =>
					commands.send({ text, attachments, clientMessageId })
				}
			/>
		));
		const user = userEvent.setup();

		const firstEditor = queryShown<HTMLElement>('[aria-label="Message the agent"]')!;
		expect(firstEditor).not.toBeNull();
		await typeInLexicalEditor(firstEditor, "first prompt");
		await user.click(queryShown<HTMLButtonElement>('button[aria-label="Send message"]')!);
		await waitFor(() => {
			expect(postMock).toHaveBeenCalledTimes(1);
			expect(latest.commands?.sendPending).toBe(true);
			expect(latest.commands?.busy).toBe(true);
		});

		show("ao-2");
		await act(async () => {
			firstResponse.resolve({ data: { turnId: "turn-1" }, error: undefined });
			await Promise.resolve();
		});
		show("ao-1");
		await waitFor(() => {
			expect(latest.commands?.sendPending).toBe(false);
			expect(latest.commands?.busy).toBe(false);
		});

		const editor = queryShown<HTMLElement>('[aria-label="Message the agent"]')!;
		expect(editor).not.toBeNull();
		await typeInLexicalEditor(editor, "ok try now");

		const sendButton = queryShown<HTMLButtonElement>('button[aria-label="Send message"]')!;
		expect(sendButton).not.toBeNull();
		await waitFor(() => expect(sendButton).not.toBeDisabled());
		expect(sendButton.querySelector(".animate-spin")).toBeNull();

		await user.click(sendButton);
		await waitFor(() => {
			expect(postMock).toHaveBeenCalledTimes(2);
		});
		await act(async () => {
			secondResponse.resolve({ data: { turnId: "turn-2" }, error: undefined });
			await Promise.resolve();
		});
		await waitFor(() => {
			expect(latest.commands?.sendPending).toBe(false);
		});
	});

	it("clears sendPending and busy when a failed send settles while hidden in KeepRecentAlive", async () => {
		const failedResponse = deferred<{ data: undefined; error: { code: string } }>();
		postMock.mockReturnValueOnce(failedResponse.promise);
		const { latest, show } = keptChats((sessionId, commands) => (
			<div data-testid={`chat-${sessionId}`}>{commands.sendPending ? "sending" : "idle"}</div>
		));

		let sendPromise!: Promise<unknown>;
		act(() => {
			sendPromise = latest.commands!.send("will fail").catch(() => {});
		});
		await waitFor(() => expect(latest.commands?.sendPending).toBe(true));

		show("ao-2");
		await act(async () => {
			failedResponse.resolve({ data: undefined, error: { code: "CHAT_SEND_FAILED" } });
			await sendPromise;
		});
		show("ao-1");
		await waitFor(() => {
			expect(latest.commands?.sendPending).toBe(false);
			expect(latest.commands?.busy).toBe(false);
		});
	});

	it("preserves command callback and retryControl identities across streaming rerenders", () => {
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
		});
		const wrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
		);
		const { result, rerender } = renderHook(
			({ activeTurnId }) => useConversationCommands("ao-stable", undefined, false, true, activeTurnId),
			{ initialProps: { activeTurnId: "turn-1" }, wrapper },
		);
		const first = result.current;
		rerender({ activeTurnId: "turn-1" });
		const second = result.current;

		expect(second.compact).toBe(first.compact);
		expect(second.chooseSettings).toBe(first.chooseSettings);
		expect(second.interrupt).toBe(first.interrupt);
		expect(second.resumeAgent).toBe(first.resumeAgent);
		expect(second.rollback).toBe(first.rollback);
		expect(second.retryControl).toBe(first.retryControl);
		expect(second.localEchos).toBe(first.localEchos);
	});
});
