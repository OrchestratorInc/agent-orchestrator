import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { cloudCpMock, deleteMock, getMock, postMock, putMock } = vi.hoisted(() => ({
	cloudCpMock: { client: {}, ready: false, baseUrl: "", userId: "test-user" },
	deleteMock: vi.fn(),
	getMock: vi.fn(),
	postMock: vi.fn(),
	putMock: vi.fn(),
}));
const { remoteGetMock, remotePostMock, remoteDeleteMock, remotePutMock, clientForSessionHostMock } = vi.hoisted(() => ({
	remoteGetMock: vi.fn(),
	remotePostMock: vi.fn(),
	remoteDeleteMock: vi.fn(),
	remotePutMock: vi.fn(),
	clientForSessionHostMock: vi.fn(),
}));

vi.mock("../lib/api-client", () => ({
	apiClient: { GET: getMock, POST: postMock, PUT: putMock, DELETE: deleteMock },
	apiErrorCode: (error: unknown) => (error as { code?: string } | undefined)?.code,
	apiErrorMessage: () => "request failed",
	hasTrustedApiBaseUrl: () => true,
}));
vi.mock("../lib/host-clients", () => ({ clientForSessionHost: clientForSessionHostMock }));

// Keep these hook tests focused on the local daemon path. The real Cloud
// readiness hooks subscribe to settings/auth queries and can trigger an
// unrelated refetch while the test is asserting the first response.
vi.mock("./useCloudCp", () => ({
	useCloudCp: () => cloudCpMock,
}));

import { CloudCpAuthError, CloudCpError } from "../lib/cloud-cp";

import {
	acceptSessionTransition,
	interfaceTransitionRefetchInterval,
	sessionInterfaceTransitionQueryKey,
	useSessionInterfaceTransition,
} from "./useSessionInterfaceTransition";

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

beforeEach(() => {
	deleteMock.mockReset();
	getMock.mockReset();
	postMock.mockReset();
	putMock.mockReset();
	remoteGetMock.mockReset();
	remotePostMock.mockReset();
	remoteDeleteMock.mockReset();
	remotePutMock.mockReset();
	clientForSessionHostMock.mockReset().mockImplementation((hostId?: string) => hostId
		? { GET: remoteGetMock, POST: remotePostMock, DELETE: remoteDeleteMock, PUT: remotePutMock }
		: { GET: getMock, POST: postMock, DELETE: deleteMock, PUT: putMock });
	cloudCpMock.client = {};
	cloudCpMock.ready = false;
	cloudCpMock.baseUrl = "";
});

describe("session-scoped interface transition mutations", () => {
	it("keeps same-ID transitions on their owning host", async () => {
		const pendingA = deferred<{ data: { ok: boolean }; error: undefined }>();
		const postA = vi.fn().mockReturnValue(pendingA.promise);
		const postB = vi.fn().mockResolvedValue({ data: { ok: true }, error: undefined });
		const status = vi.fn().mockResolvedValue({ data: { supported: true, targetMode: "tui" }, error: undefined });
		clientForSessionHostMock.mockImplementation((hostId?: string) => hostId === "box-a"
			? { GET: status, POST: postA }
			: hostId === "box-b"
				? { GET: status, POST: postB }
				: { GET: getMock, POST: postMock });
		getMock.mockResolvedValue({ data: { supported: true, targetMode: "tui" }, error: undefined });
		postMock.mockResolvedValue({ data: { ok: true }, error: undefined });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		const HookWrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
		const { result, rerender } = renderHook(
			({ hostId }) => useSessionInterfaceTransition("same", hostId),
			{ initialProps: { hostId: "box-a" as string | undefined }, wrapper: HookWrapper },
		);
		let startA!: Promise<unknown>;
		act(() => { startA = result.current.start({ targetMode: "tui", policy: "drain" }); });
		await waitFor(() => expect(result.current.starting).toBe(true));
		rerender({ hostId: "box-b" });
		expect(result.current.starting).toBe(false);
		await act(async () => { await result.current.start({ targetMode: "tui", policy: "drain" }); });
		expect(postB).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/interface-transition", {
			params: { path: { sessionId: "same" } }, body: { targetMode: "tui", policy: "drain" },
		});
		rerender({ hostId: undefined });
		expect(result.current.starting).toBe(false);
		await act(async () => { await result.current.start({ targetMode: "tui", policy: "drain" }); });
		expect(postMock).toHaveBeenCalledOnce();
		pendingA.resolve({ data: { ok: true }, error: undefined });
		await act(async () => { await startA; });
		expect(postA).toHaveBeenCalledOnce();
		expect(queryClient.getQueryData(["session-interface-transition", "box-a", "same"])).toBeDefined();
		expect(queryClient.getQueryData(["session-interface-transition", "box-b", "same"])).toBeDefined();
	});
	it.each([
		["tui", "chat"],
		["chat", "tui"],
	] as const)("retains a completed Cloud %s to %s handoff until the session list catches up", async (sourceMode, targetMode) => {
		const transition = {
			id: "transition-1", sessionId: "session-a", sourceMode, targetMode,
			policy: "interrupt" as const, phase: "target_starting" as const,
			createdAt: "2026-09-01T00:00:00Z", updatedAt: "2026-09-01T00:00:01Z",
		};
		const getSession = vi.fn()
			.mockResolvedValueOnce({ session: { interfaceMode: sourceMode } })
			.mockResolvedValue({ session: { interfaceMode: targetMode } });
		const getInterfaceTransition = vi.fn()
			.mockResolvedValueOnce({ supported: true, targetMode, transition })
			.mockResolvedValue({ supported: true, targetMode: sourceMode });
		cloudCpMock.client = { getSession, getInterfaceTransition };
		cloudCpMock.ready = true;

		const { result } = renderHook(
			() => useSessionInterfaceTransition("session-a", { orgId: "org-a" }),
			{ wrapper },
		);
		await waitFor(() => expect(result.current.transition?.phase).toBe("target_starting"));
		await act(async () => { await result.current.refreshStatus(); });
		await waitFor(() => expect(result.current.transition?.phase).toBe("completed"));
		expect(result.current.transition?.targetMode).toBe(targetMode);
		await act(async () => { await result.current.refreshStatus(); });
		await waitFor(() => expect(result.current.transition?.phase).toBe("completed"));
	});

	it("clears a cancelled Cloud handoff when the source mode remains selected", async () => {
		const transition = {
			id: "transition-1", sessionId: "session-a", sourceMode: "tui" as const,
			targetMode: "chat" as const, policy: "drain" as const,
			phase: "draining" as const, createdAt: "2026-09-01T00:00:00Z",
			updatedAt: "2026-09-01T00:00:01Z",
		};
		const getSession = vi.fn().mockResolvedValue({ session: { interfaceMode: "tui" } });
		const getInterfaceTransition = vi.fn()
			.mockResolvedValueOnce({ supported: true, targetMode: "chat", transition })
			.mockResolvedValue({ supported: true, targetMode: "chat" });
		cloudCpMock.client = { getSession, getInterfaceTransition };
		cloudCpMock.ready = true;

		const { result } = renderHook(
			() => useSessionInterfaceTransition("session-a", { orgId: "org-a" }),
			{ wrapper },
		);
		await waitFor(() => expect(result.current.transition?.phase).toBe("draining"));
		await act(async () => { await result.current.refreshStatus(); });
		await waitFor(() => expect(result.current.transition).toBeUndefined());
	});

	it("does not infer success from unchanged chat mode when a Cloud account move disappears", async () => {
		const transition = {
			id: "move", sessionId: "s", sourceMode: "chat", targetMode: "chat", phase: "draining",
			sourceAccountId: "original", targetAccountId: "requested",
		};
		const getInterfaceTransition = vi.fn().mockResolvedValueOnce({ supported: true, transition }).mockResolvedValue({ supported: true });
		cloudCpMock.client = { getSession: async () => ({ session: { interfaceMode: "chat" } }), getInterfaceTransition };
		cloudCpMock.ready = true;
		const { result } = renderHook(() => useSessionInterfaceTransition("s", { orgId: "org" }), { wrapper });
		await waitFor(() => expect(result.current.transition?.phase).toBe("draining"));
		await act(async () => { await result.current.refreshStatus(); });
		await waitFor(() => expect(result.current.transition).toBeUndefined());
		expect(result.current.status?.endedAccountMove).toEqual(transition);
	});

	it("keeps a Cloud handoff active across its status refetch", async () => {
		const transition = {
			id: "transition-1",
			sessionId: "session-a",
			sourceMode: "tui" as const,
			targetMode: "chat" as const,
			policy: "drain" as const,
			phase: "source_stopping" as const,
			createdAt: "2026-09-01T00:00:00Z",
			updatedAt: "2026-09-01T00:00:01Z",
		};
		const getSession = vi.fn().mockResolvedValue({
			session: { interfaceMode: "tui" },
		});
		const getInterfaceTransition = vi.fn().mockResolvedValue({
			supported: true,
			targetMode: "chat",
			transition,
		});
		cloudCpMock.client = { getSession, getInterfaceTransition };
		cloudCpMock.ready = true;

		const { result } = renderHook(
			() => useSessionInterfaceTransition("session-a", { orgId: "org-a" }),
			{ wrapper },
		);

		await waitFor(() => expect(result.current.transition?.id).toBe("transition-1"));
		expect(result.current.transition?.phase).toBe("source_stopping");
		expect(getMock).not.toHaveBeenCalled();
	});

	it("cancels a Cloud handoff through the control-plane client", async () => {
		const cancelInterfaceTransition = vi.fn().mockResolvedValue({ ok: true });
		cloudCpMock.client = {
			getSession: vi.fn().mockResolvedValue({ session: { interfaceMode: "tui" } }),
			getInterfaceTransition: vi.fn().mockResolvedValue({
				supported: true,
				targetMode: "chat",
				transition: {
					id: "transition-1",
					sessionId: "session-a",
					sourceMode: "tui",
					targetMode: "chat",
					policy: "drain",
					phase: "draining",
					createdAt: "2026-09-01T00:00:00Z",
					updatedAt: "2026-09-01T00:00:01Z",
				},
			}),
			cancelInterfaceTransition,
		};
		cloudCpMock.ready = true;

		const { result } = renderHook(
			() => useSessionInterfaceTransition("session-a", { orgId: "org-a" }),
			{ wrapper },
		);
		await waitFor(() => expect(result.current.transition?.id).toBe("transition-1"));

		await act(async () => {
			await result.current.cancel();
		});
		expect(cancelInterfaceTransition).toHaveBeenCalledWith("org-a", "session-a");
		expect(result.current.cancelError).toBeUndefined();
	});

	it("surfaces a Cloud cancellation failure instead of silently succeeding", async () => {
		const cancelInterfaceTransition = vi.fn().mockRejectedValue(new Error("cancellation denied"));
		cloudCpMock.client = {
			getSession: vi.fn().mockResolvedValue({ session: { interfaceMode: "tui" } }),
			getInterfaceTransition: vi.fn().mockResolvedValue({
				supported: true,
				targetMode: "chat",
				transition: {
					id: "transition-1",
					sessionId: "session-a",
					sourceMode: "tui",
					targetMode: "chat",
					policy: "drain",
					phase: "draining",
					createdAt: "2026-09-01T00:00:00Z",
					updatedAt: "2026-09-01T00:00:01Z",
				},
			}),
			cancelInterfaceTransition,
		};
		cloudCpMock.ready = true;

		const { result } = renderHook(
			() => useSessionInterfaceTransition("session-a", { orgId: "org-a" }),
			{ wrapper },
		);
		await waitFor(() => expect(result.current.transition?.id).toBe("transition-1"));
		await act(async () => {
			await expect(result.current.cancel()).rejects.toThrow("cancellation denied");
		});
		await waitFor(() => expect(result.current.cancelError).toBe("request failed"));
		expect(cancelInterfaceTransition).toHaveBeenCalledWith("org-a", "session-a");
	});

	it("acknowledges a Cloud failure notice through the control-plane client", async () => {
		const acknowledgeInterfaceTransitionNotice = vi.fn().mockResolvedValue({ ok: true });
		cloudCpMock.client = {
			getSession: vi.fn().mockResolvedValue({ session: { interfaceMode: "chat" } }),
			getInterfaceTransition: vi.fn().mockResolvedValue({
				supported: true,
				targetMode: "tui",
				transition: {
					id: "transition-1",
					sessionId: "session-a",
					sourceMode: "tui",
					targetMode: "chat",
					policy: "drain",
					phase: "failed",
					createdAt: "2026-09-01T00:00:00Z",
					updatedAt: "2026-09-01T00:00:01Z",
				},
			}),
			acknowledgeInterfaceTransitionNotice,
		};
		cloudCpMock.ready = true;

		const { result } = renderHook(
			() => useSessionInterfaceTransition("session-a", { orgId: "org-a" }),
			{ wrapper },
		);
		await waitFor(() => expect(result.current.transition?.id).toBe("transition-1"));

		await act(async () => {
			await result.current.acknowledgeNotice("transition-1");
		});
		expect(acknowledgeInterfaceTransitionNotice).toHaveBeenCalledWith(
			"org-a",
			"session-a",
			"transition-1",
		);
		expect(result.current.acknowledgeNoticeError).toBeUndefined();
	});

	it("keeps a deferred start attached to its initiating session after navigation", async () => {
		const response = deferred<{
			data: { ok: boolean };
			error: undefined;
		}>();
		getMock.mockResolvedValue({
			data: { supported: true, targetMode: "tui" },
			error: undefined,
		});
		postMock.mockReturnValue(response.promise);
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
		});
		const invalidate = vi.spyOn(queryClient, "invalidateQueries").mockResolvedValue(undefined);
		const HookWrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
		);
		const { result, rerender } = renderHook(
			({ sessionId }) => useSessionInterfaceTransition(sessionId),
			{ initialProps: { sessionId: "session-a" }, wrapper: HookWrapper },
		);

		let startRequest!: Promise<unknown>;
		act(() => {
			startRequest = result.current.start({ targetMode: "tui", policy: "drain" });
		});
		await waitFor(() => expect(result.current.starting).toBe(true));

		rerender({ sessionId: "session-b" });
		expect(result.current.starting).toBe(false);
		expect(result.current.startError).toBeUndefined();

		response.resolve({ data: { ok: true }, error: undefined });
		await act(async () => {
			await startRequest;
		});
		expect(postMock).toHaveBeenCalledWith(
			"/api/v1/sessions/{sessionId}/interface-transition",
			{
				params: { path: { sessionId: "session-a" } },
				body: { targetMode: "tui", policy: "drain" },
			},
		);
		expect(invalidate).toHaveBeenCalledWith({
			queryKey: ["session-interface-transition", "session-a"],
		});
		expect(invalidate).not.toHaveBeenCalledWith({
			queryKey: ["session-interface-transition", "session-b"],
		});
	});

	it("keeps start pending until the accepted transition refetch is visible", async () => {
		const invalidation = deferred<void>();
		getMock.mockResolvedValue({
			data: { supported: true, targetMode: "tui" },
			error: undefined,
		});
		postMock.mockResolvedValue({ data: { ok: true }, error: undefined });
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
		});
		const invalidate = vi
			.spyOn(queryClient, "invalidateQueries")
			.mockReturnValue(invalidation.promise);
		const HookWrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
		);
		const { result } = renderHook(() => useSessionInterfaceTransition("session-a"), {
			wrapper: HookWrapper,
		});

		let startRequest!: Promise<unknown>;
		act(() => {
			startRequest = result.current.start({ targetMode: "tui", policy: "drain" });
		});
		await waitFor(() => {
			expect(invalidate).toHaveBeenCalledWith({
				queryKey: ["session-interface-transition", "session-a"],
			});
		});
		expect(result.current.starting).toBe(true);

		invalidation.resolve();
		await act(async () => {
			await startRequest;
		});
		await waitFor(() => expect(result.current.starting).toBe(false));
	});

	it.each([
		["does not refetch an inactive query", false],
		["fails to refetch the active query", true],
	] as const)(
		"keeps the accepted transition cached when invalidation %s",
		async (_scenario, invalidationFails) => {
			const accepted = {
				id: "accepted-transition",
				sessionId: "session-a",
				sourceMode: "chat" as const,
				targetMode: "tui" as const,
				policy: "drain" as const,
				phase: "draining" as const,
				createdAt: "2026-08-28T10:00:00Z",
				updatedAt: "2026-08-28T10:00:01Z",
			};
			getMock.mockResolvedValue({
				data: { supported: true, targetMode: "tui" },
				error: undefined,
			});
			postMock.mockResolvedValue({
				data: { ok: true, sessionId: "session-a", transition: accepted },
				error: undefined,
			});
			const queryClient = new QueryClient({
				defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
			});
			vi.spyOn(queryClient, "invalidateQueries").mockImplementation(() =>
				invalidationFails
					? Promise.reject(new Error("refetch failed"))
					: Promise.resolve(),
			);
			const HookWrapper = ({ children }: { children: ReactNode }) => (
				<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
			);
			const { result } = renderHook(
				() => useSessionInterfaceTransition("session-a"),
				{ wrapper: HookWrapper },
			);

			await waitFor(() => expect(result.current.status?.supported).toBe(true));
			let startRequest!: Promise<unknown>;
			act(() => {
				startRequest = result.current.start({ targetMode: "tui", policy: "drain" });
			});
			await act(async () => {
				await startRequest.catch(() => undefined);
			});

			expect(result.current.starting).toBe(false);
			expect(result.current.startError).toBeUndefined();
			await waitFor(() =>
				expect(result.current.transition?.id).toBe("accepted-transition"),
			);
		},
	);

	it("keeps each session busy while overlapping starts are pending", async () => {
		const responseA = deferred<{
			data: { ok: boolean };
			error: undefined;
		}>();
		const responseB = deferred<{
			data: { ok: boolean };
			error: undefined;
		}>();
		getMock.mockResolvedValue({
			data: { supported: true, targetMode: "tui" },
			error: undefined,
		});
		postMock.mockImplementation(
			(_path: string, request: { params: { path: { sessionId: string } } }) =>
				request.params.path.sessionId === "session-a"
					? responseA.promise
					: responseB.promise,
		);
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
		});
		const HookWrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
		);
		const { result, rerender } = renderHook(
			({ sessionId }) => useSessionInterfaceTransition(sessionId),
			{ initialProps: { sessionId: "session-a" }, wrapper: HookWrapper },
		);

		let startA!: Promise<unknown>;
		act(() => {
			startA = result.current.start({ targetMode: "tui", policy: "drain" });
		});
		await waitFor(() => expect(result.current.starting).toBe(true));

		rerender({ sessionId: "session-b" });
		let startB!: Promise<unknown>;
		act(() => {
			startB = result.current.start({ targetMode: "tui", policy: "drain" });
		});
		await waitFor(() => expect(result.current.starting).toBe(true));

		rerender({ sessionId: "session-a" });
		expect(result.current.starting).toBe(true);

		responseA.resolve({ data: { ok: true }, error: undefined });
		responseB.resolve({ data: { ok: true }, error: undefined });
		await act(async () => {
			await Promise.all([startA, startB]);
		});
	});

	it("keeps a deferred cancellation attached to its initiating session after navigation", async () => {
		const response = deferred<{
			data: undefined;
			error: undefined;
		}>();
		getMock.mockResolvedValue({
			data: { supported: true, targetMode: "tui" },
			error: undefined,
		});
		deleteMock.mockReturnValue(response.promise);
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
		});
		const invalidate = vi.spyOn(queryClient, "invalidateQueries").mockResolvedValue(undefined);
		const HookWrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
		);
		const { result, rerender } = renderHook(
			({ sessionId }) => useSessionInterfaceTransition(sessionId),
			{ initialProps: { sessionId: "session-a" }, wrapper: HookWrapper },
		);

		let cancelRequest!: Promise<unknown>;
		act(() => {
			cancelRequest = result.current.cancel();
		});
		await waitFor(() => expect(result.current.cancelling).toBe(true));

		rerender({ sessionId: "session-b" });
		expect(result.current.cancelling).toBe(false);
		expect(result.current.cancelError).toBeUndefined();

		response.resolve({ data: undefined, error: undefined });
		await act(async () => {
			await cancelRequest;
		});
		expect(deleteMock).toHaveBeenCalledWith(
			"/api/v1/sessions/{sessionId}/interface-transition",
			{ params: { path: { sessionId: "session-a" } } },
		);
		expect(invalidate).toHaveBeenCalledWith({
			queryKey: ["session-interface-transition", "session-a"],
		});
		expect(invalidate).not.toHaveBeenCalledWith({
			queryKey: ["session-interface-transition", "session-b"],
		});
	});

	it("keeps a deferred notice acknowledgement attached to its initiating session", async () => {
		const transitionA = {
			id: "transition-a",
			sessionId: "session-a",
			sourceMode: "chat" as const,
			targetMode: "tui" as const,
			policy: "drain" as const,
			phase: "recovery_required" as const,
			createdAt: "2026-08-12T10:00:00Z",
			updatedAt: "2026-08-12T10:01:00Z",
		};
		const transitionB = {
			...transitionA,
			id: "transition-b",
			sessionId: "session-b",
		};
		const acknowledgedA = {
			...transitionA,
			noticeAcknowledgedAt: "2026-08-13T08:00:00Z",
		};
		const response = deferred<{
			data: { ok: boolean; sessionId: string; transition: typeof acknowledgedA };
			error: undefined;
		}>();
		getMock.mockImplementation(
			(_path: string, request: { params: { path: { sessionId: string } } }) =>
				Promise.resolve({
					data: {
						supported: true,
						targetMode: "tui",
						transition:
							request.params.path.sessionId === "session-a" ? transitionA : transitionB,
					},
					error: undefined,
				}),
		);
		putMock.mockReturnValue(response.promise);
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
		});
		const invalidate = vi.spyOn(queryClient, "invalidateQueries").mockResolvedValue(undefined);
		const HookWrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
		);
		const { result, rerender } = renderHook(
			({ sessionId }) => useSessionInterfaceTransition(sessionId),
			{ initialProps: { sessionId: "session-a" }, wrapper: HookWrapper },
		);
		await waitFor(() => expect(result.current.transition?.id).toBe("transition-a"));

		let acknowledgeRequest!: Promise<unknown>;
		act(() => {
			acknowledgeRequest = result.current.acknowledgeNotice("transition-a");
		});
		await waitFor(() => expect(result.current.acknowledgingNotice).toBe(true));

		rerender({ sessionId: "session-b" });
		await waitFor(() => expect(result.current.transition?.id).toBe("transition-b"));
		expect(result.current.acknowledgingNotice).toBe(false);
		expect(result.current.acknowledgeNoticeError).toBeUndefined();

		response.resolve({
			data: { ok: true, sessionId: "session-a", transition: acknowledgedA },
			error: undefined,
		});
		await act(async () => {
			await acknowledgeRequest;
		});
		expect(putMock).toHaveBeenCalledWith(
			"/api/v1/sessions/{sessionId}/interface-transition/{transitionId}/notice-acknowledgement",
			{
				params: {
					path: { sessionId: "session-a", transitionId: "transition-a" },
				},
			},
		);
		expect(
			queryClient.getQueryData<{ transition?: typeof acknowledgedA }>([
				"session-interface-transition",
				"session-a",
			])?.transition?.noticeAcknowledgedAt,
		).toBe("2026-08-13T08:00:00Z");
		expect(result.current.transition?.id).toBe("transition-b");
		expect(result.current.transition?.noticeAcknowledgedAt).toBeUndefined();
		expect(invalidate).toHaveBeenCalledWith({
			queryKey: ["session-interface-transition", "session-a"],
		});
		expect(invalidate).not.toHaveBeenCalledWith({
			queryKey: ["session-interface-transition", "session-b"],
		});
	});

	it.each(["start", "cancel", "acknowledge"] as const)(
		"does not expose session A's deferred %s failure while session B is selected",
		async (operation) => {
			const response = deferred<{
				data: undefined;
				error: { code: string };
			}>();
			getMock.mockResolvedValue({
				data: { supported: true, targetMode: "tui" },
				error: undefined,
			});
			if (operation === "start") postMock.mockReturnValue(response.promise);
			if (operation === "cancel") deleteMock.mockReturnValue(response.promise);
			if (operation === "acknowledge") putMock.mockReturnValue(response.promise);
			const queryClient = new QueryClient({
				defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
			});
			const HookWrapper = ({ children }: { children: ReactNode }) => (
				<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
			);
			const { result, rerender } = renderHook(
				({ sessionId }) => useSessionInterfaceTransition(sessionId),
				{ initialProps: { sessionId: "session-a" }, wrapper: HookWrapper },
			);

			let request!: Promise<unknown>;
			act(() => {
				const mutation =
					operation === "start"
						? result.current.start({ targetMode: "tui", policy: "drain" })
						: operation === "cancel"
							? result.current.cancel()
							: result.current.acknowledgeNotice("transition-a");
				request = mutation.catch((error) => error);
			});
			await waitFor(() => {
				const pending =
					operation === "start"
						? result.current.starting
						: operation === "cancel"
							? result.current.cancelling
							: result.current.acknowledgingNotice;
				expect(pending).toBe(true);
			});

			rerender({ sessionId: "session-b" });
			response.resolve({ data: undefined, error: { code: "TRANSITION_FAILED" } });
			await act(async () => {
				await request;
			});
			const destinationError =
				operation === "start"
					? result.current.startError
					: operation === "cancel"
						? result.current.cancelError
						: result.current.acknowledgeNoticeError;
			expect(destinationError).toBeUndefined();

			rerender({ sessionId: "session-a" });
			await waitFor(() => {
				const initiatingError =
					operation === "start"
						? result.current.startError
						: operation === "cancel"
							? result.current.cancelError
							: result.current.acknowledgeNoticeError;
				expect(initiatingError).toBe("request failed");
			});
		},
	);

	it("clears a local start refusal once another client opens a newer transition", async () => {
		getMock.mockResolvedValue({
			data: { supported: false, targetMode: "tui", reasonCode: "NATIVE_SESSION_MISSING" },
			error: undefined,
		});
		postMock.mockResolvedValue({ data: undefined, error: { code: "NATIVE_SESSION_MISSING" } });
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
		});
		const HookWrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
		);
		const { result } = renderHook(() => useSessionInterfaceTransition("session-a"), {
			wrapper: HookWrapper,
		});

		await act(async () => {
			await result.current.start({ targetMode: "tui", policy: "drain" }).catch(() => {});
		});
		await waitFor(() => expect(result.current.startError).toBe("request failed"));

		// Another client starts and progresses the switch; this client's poll picks
		// up the durable row, whose createdAt is newer than the refused attempt.
		getMock.mockResolvedValue({
			data: {
				supported: true,
				targetMode: "tui",
				transition: {
					id: "transition-remote",
					sessionId: "session-a",
					phase: "draining",
					policy: "drain",
					sourceMode: "chat",
					targetMode: "tui",
					createdAt: "2099-01-01T00:00:00Z",
					updatedAt: "2099-01-01T00:00:00Z",
				},
			},
			error: undefined,
		});
		await act(async () => {
			await queryClient.invalidateQueries({
				queryKey: ["session-interface-transition", "session-a"],
			});
		});

		await waitFor(() => expect(result.current.transition?.id).toBe("transition-remote"));
		expect(result.current.startError).toBeUndefined();
		// The stale mutation state is dropped, so the refusal cannot reappear.
		expect(
			queryClient
				.getMutationCache()
				.findAll({ mutationKey: ["start-session-interface-transition"] }),
		).toHaveLength(0);
	});
});

describe("interface switch readiness", () => {
	describe.each(["local", "cloud"])("%s terminal status", (environment) => {
		it.each([
			["cancelled", 0], ["completed", 0],
			["cancelled", 70], ["completed", 70],
		] as const)("finishes settling %s after a %i ms refresh without a parent redraw", async (phase, delay) => {
			const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const invalidate = vi.spyOn(client, "invalidateQueries").mockImplementation(() =>
				delay ? new Promise<void>((resolve) => setTimeout(resolve, delay)) : Promise.resolve());
			const status = { supported: true, transition: { id: "move", phase, sourceMode: "chat", targetMode: "chat", targetAccountId: "b" } };
			const active = { ...status, transition: { ...status.transition, phase: "draining" } };
			cloudCpMock.ready = environment === "cloud";
			cloudCpMock.client = {
				getSession: async () => ({ session: { interfaceMode: "chat" } }),
				getInterfaceTransition: vi.fn().mockResolvedValueOnce(active).mockResolvedValue(status),
			};
			getMock.mockResolvedValueOnce({ data: active }).mockResolvedValue({ data: status });
			const { result } = renderHook(() => useSessionInterfaceTransition("s", cloudCpMock.ready ? { orgId: "org" } : null), {
				wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
			});
			await waitFor(() => expect(result.current.transition?.phase).toBe("draining"));
			await result.current.refreshStatus();
			await waitFor(() => expect(result.current.transition?.phase).toBe(phase));
			expect(invalidate).toHaveBeenCalledTimes(2);
			await waitFor(() => expect(result.current.settling).toBe(false));
			expect(invalidate).toHaveBeenCalledTimes(2);
		});
	});

	it("clears settling after navigating away and back during refresh", async () => {
		const refresh = deferred<void>();
		const settled = {
			id: "settled-session-a",
			sessionId: "session-a",
			sourceMode: "tui" as const,
			targetMode: "chat" as const,
			policy: "drain" as const,
			phase: "completed" as const,
			createdAt: "2026-08-28T10:00:00Z",
			updatedAt: "2026-08-28T10:00:01Z",
		};
		getMock.mockImplementation(
			(_path: string, request: { params: { path: { sessionId: string } } }) =>
				Promise.resolve({
					data:
						request.params.path.sessionId === "session-a"
							? { supported: true, targetMode: "tui", transition: settled }
							: { supported: true, targetMode: "chat" },
					error: undefined,
				}),
		);
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
		});
		vi.spyOn(queryClient, "invalidateQueries").mockReturnValue(refresh.promise);
		const HookWrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
		);
		const { result, rerender } = renderHook(
			({ sessionId }) => useSessionInterfaceTransition(sessionId),
			{ initialProps: { sessionId: "session-a" }, wrapper: HookWrapper },
		);

		await waitFor(() => expect(result.current.settling).toBe(true));
		rerender({ sessionId: "session-b" });
		await waitFor(() => expect(result.current.transition).toBeUndefined());
		rerender({ sessionId: "session-a" });
		await waitFor(() =>
			expect(result.current.transition?.id).toBe("settled-session-a"),
		);
		expect(result.current.settling).toBe(true);

		await act(async () => {
			refresh.resolve();
			await refresh.promise;
		});
		await waitFor(() => expect(result.current.settling).toBe(false));
	});

	it("does not let an older refresh clear a restarted session settlement", async () => {
		const firstARefresh = deferred<void>();
		const bRefresh = deferred<void>();
		const secondARefresh = deferred<void>();
		getMock.mockImplementation(
			(_path: string, request: { params: { path: { sessionId: string } } }) => {
				const sessionId = request.params.path.sessionId;
				return Promise.resolve({
					data: {
						supported: true,
						targetMode: "chat",
						transition: {
							id: `settled-${sessionId}`,
							sessionId,
							sourceMode: "tui",
							targetMode: "chat",
							policy: "drain",
							phase: "completed",
							createdAt: "2026-08-28T10:00:00Z",
							updatedAt: "2026-08-28T10:00:01Z",
						},
					},
					error: undefined,
				});
			},
		);
		const queryClient = new QueryClient({
			defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
		});
		const invalidate = vi
			.spyOn(queryClient, "invalidateQueries")
			.mockReturnValueOnce(firstARefresh.promise)
			.mockReturnValueOnce(firstARefresh.promise)
			.mockReturnValueOnce(bRefresh.promise)
			.mockReturnValueOnce(bRefresh.promise)
			.mockReturnValueOnce(secondARefresh.promise)
			.mockReturnValueOnce(secondARefresh.promise);
		const HookWrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
		);
		const { result, rerender } = renderHook(
			({ sessionId }) => useSessionInterfaceTransition(sessionId),
			{ initialProps: { sessionId: "session-a" }, wrapper: HookWrapper },
		);

		await waitFor(() => expect(invalidate).toHaveBeenCalledTimes(2));
		rerender({ sessionId: "session-b" });
		await waitFor(() => expect(invalidate).toHaveBeenCalledTimes(4));
		rerender({ sessionId: "session-a" });
		await waitFor(() => expect(invalidate).toHaveBeenCalledTimes(6));
		expect(result.current.settling).toBe(true);

		await act(async () => {
			firstARefresh.resolve();
			await firstARefresh.promise;
		});
		expect(result.current.settling).toBe(true);

		await act(async () => {
			secondARefresh.resolve();
			await secondARefresh.promise;
		});
		await waitFor(() => expect(result.current.settling).toBe(false));
		bRefresh.resolve();
	});

	it.each(["NATIVE_SESSION_MISSING", "NATIVE_SESSION_UNVERIFIED", "WORKSPACE_UNAVAILABLE"])(
		"rechecks transient switch readiness (%s) until the switch becomes supported",
		async (reasonCode) => {
			getMock
				.mockResolvedValueOnce({
					data: {
						supported: false,
						targetMode: "chat",
						reasonCode,
						reason: "no native conversation found for codex",
					},
					error: undefined,
				})
				.mockResolvedValue({
					data: { supported: true, targetMode: "chat" },
					error: undefined,
				});

			const { result } = renderHook(() => useSessionInterfaceTransition("session-1"), {
				wrapper,
			});

			await waitFor(() => expect(result.current.status?.supported).toBe(false));
			await waitFor(() => expect(result.current.status?.supported).toBe(true), {
				timeout: 2_500,
			});
			expect(getMock).toHaveBeenCalledTimes(2);
		},
	);

	it("does not poll a permanently unsupported interface handoff", async () => {
		getMock.mockResolvedValue({
			data: {
				supported: false,
				targetMode: "chat",
				reasonCode: "INTERFACE_HANDOFF_UNSUPPORTED",
				reason: "cursor has not declared compatible TUI and Chat identities",
			},
			error: undefined,
		});

		const { result } = renderHook(() => useSessionInterfaceTransition("session-1"), {
			wrapper,
		});

		await waitFor(() => expect(result.current.status?.supported).toBe(false));
		await new Promise((resolve) => setTimeout(resolve, 1_100));
		expect(getMock).toHaveBeenCalledTimes(1);
	});

	it("stops progress polling while shutdown is unconfirmed and permits a fresh status read", async () => {
		const transition = {
			id: "blocked-transition", sessionId: "session-1", sourceMode: "tui", targetMode: "chat",
			policy: "drain", phase: "target_starting", errorCode: "TARGET_STOP_UNCONFIRMED",
			createdAt: "2026-09-13T10:00:00Z", updatedAt: "2026-09-13T10:00:00Z",
		};
		getMock.mockResolvedValue({ data: { supported: true, transition }, error: undefined });
		const { result } = renderHook(() => useSessionInterfaceTransition("session-1"), { wrapper });
		await waitFor(() => expect(result.current.transition?.errorCode).toBe("TARGET_STOP_UNCONFIRMED"));
		await new Promise((resolve) => setTimeout(resolve, 600));
		expect(getMock).toHaveBeenCalledTimes(1);
		getMock.mockResolvedValue({
			data: { supported: true, transition: { ...transition, phase: "recovery_required", errorCode: "DAEMON_RESTARTED" } },
			error: undefined,
		});
		await act(async () => { await result.current.refreshStatus(); });
		await waitFor(() => expect(result.current.transition?.phase).toBe("recovery_required"));
	});

	it("forces a durable status read when a start response is ambiguous", async () => {
		const transition = {
			id: "transition-after-response-loss",
			sessionId: "session-1",
			sourceMode: "chat" as const,
			targetMode: "tui" as const,
			policy: "interrupt" as const,
			phase: "requested" as const,
			createdAt: "2026-08-26T10:00:00Z",
			updatedAt: "2026-08-26T10:00:00Z",
		};
		getMock
			.mockResolvedValueOnce({
				data: { supported: true, targetMode: "tui" },
				error: undefined,
			})
			.mockResolvedValueOnce({
				data: { supported: true, targetMode: "tui", transition },
				error: undefined,
			});

		const { result } = renderHook(() => useSessionInterfaceTransition("session-1"), {
			wrapper,
		});
		await waitFor(() => expect(result.current.status?.supported).toBe(true));
		let status: Awaited<ReturnType<typeof result.current.refreshStatus>> | undefined;
		await act(async () => {
			status = await result.current.refreshStatus();
		});

		expect(status?.transition?.id).toBe(transition.id);
		expect(getMock).toHaveBeenCalledTimes(2);
	});

	it("acknowledges the exact transition and replaces the cached notice with the durable response", async () => {
		const transition = {
			id: "transition-1",
			sessionId: "session-1",
			sourceMode: "chat" as const,
			targetMode: "tui" as const,
			policy: "drain" as const,
			phase: "recovery_required" as const,
			createdAt: "2026-08-12T10:00:00Z",
			updatedAt: "2026-08-12T10:01:00Z",
		};
		const acknowledged = { ...transition, noticeAcknowledgedAt: "2026-08-13T08:00:00Z" };
		getMock
			.mockResolvedValueOnce({
				data: { supported: true, targetMode: "chat", transition },
				error: undefined,
			})
			.mockResolvedValue({
				data: { supported: true, targetMode: "chat", transition: acknowledged },
				error: undefined,
			});
		putMock.mockResolvedValue({
			data: { ok: true, sessionId: "session-1", transition: acknowledged },
			error: undefined,
		});

		const { result } = renderHook(() => useSessionInterfaceTransition("session-1"), {
			wrapper,
		});
		await waitFor(() => expect(result.current.transition?.id).toBe("transition-1"));
		await act(async () => {
			await result.current.acknowledgeNotice("transition-1");
		});

		expect(putMock).toHaveBeenCalledWith(
			"/api/v1/sessions/{sessionId}/interface-transition/{transitionId}/notice-acknowledgement",
			{
				params: {
					path: { sessionId: "session-1", transitionId: "transition-1" },
				},
			},
		);
		await waitFor(() =>
			expect(result.current.transition?.noticeAcknowledgedAt).toBe("2026-08-13T08:00:00Z"),
		);
	});
});

describe("interface transition poll budget", () => {
	const draining = { supported: true, transition: { id: "t1", phase: "draining" } };
	const waiting = { supported: false, reasonCode: "NATIVE_SESSION_UNVERIFIED" };

	// A stand-in for react-query's Query: the scheduler only reads its state.
	function fakeQuery(data?: object) {
		const query = {
			state: {
				data: data as never,
				dataUpdateCount: data ? 1 : 0,
				dataUpdatedAt: data ? 1 : 0,
				error: null as unknown,
				errorUpdateCount: 0,
			},
		};
		const next = () => interfaceTransitionRefetchInterval(query);
		next();
		return {
			query,
			next,
			answer(nextData = query.state.data as object) {
				query.state = {
					...query.state,
					data: nextData as never,
					dataUpdateCount: query.state.dataUpdateCount + 1,
					dataUpdatedAt: query.state.dataUpdatedAt + 1,
					error: null,
				};
				return next();
			},
			fail(error: unknown = new Error("offline")) {
				query.state = { ...query.state, error, errorUpdateCount: query.state.errorUpdateCount + 1 };
				return next();
			},
		};
	}

	it("stops a readiness recheck after ten answers", () => {
		const poll = fakeQuery(waiting);
		const delays = [poll.next()];
		while (delays.at(-1) !== false && delays.length < 50) delays.push(poll.answer());
		expect(delays).toEqual([...Array(10).fill(1_000), false]);
	});

	it("backs off 1/2/4/8s on failures and stops after five when nothing is live", () => {
		const idle = fakeQuery(waiting);
		expect([1, 2, 3, 4, 5].map(() => idle.fail())).toEqual([1_000, 2_000, 4_000, 8_000, false]);
	});

	it("keeps retrying a live handoff on the capped backoff", () => {
		const live = fakeQuery(draining);
		expect(live.next()).toBe(250);
		const delays = Array.from({ length: 20 }, () => live.fail());
		expect(delays.slice(0, 5)).toEqual([1_000, 2_000, 4_000, 8_000, 8_000]);
		expect(delays.at(-1)).toBe(8_000);
	});

	it.each([draining, waiting])("stops on Cloud authentication refusal and recovers after a successful read (%#)", (status) => {
		const poll = fakeQuery(status);
		expect(poll.fail(new CloudCpAuthError("Sign in again", { status: 401 }))).toBe(false);
		expect(poll.next()).toBe(false);
		expect(poll.answer()).toBe(status === draining ? 250 : 1_000);
	});

	it("stops when the first scheduler check sees a cached authentication error", () => {
		expect(interfaceTransitionRefetchInterval({ state: {
			data: draining as never, dataUpdateCount: 1, dataUpdatedAt: 1,
			error: new CloudCpAuthError("Sign in again", { status: 401 }), errorUpdateCount: 1,
		} })).toBe(false);
	});

	it("keeps retrying ordinary Cloud failures during a live handoff", () => {
		const poll = fakeQuery(draining);
		const error = new CloudCpError("Unavailable", { status: 503 });
		expect(Array.from({ length: 6 }, () => poll.fail(error))).toEqual([1_000, 2_000, 4_000, 8_000, 8_000, 8_000]);
	});

	it("stops polling once the daemon says the session is gone", () => {
		const live = fakeQuery(draining);
		expect(live.fail({ code: "SESSION_NOT_FOUND" })).toBe(false);
	});

	it("stops when the handoff succeeds on try N", () => {
		const live = fakeQuery(draining);
		live.fail();
		live.fail();
		expect(live.answer()).toBe(250);
		expect(live.answer({ supported: true, transition: { id: "t1", phase: "completed" } })).toBe(false);
	});

	it("resets both budgets when a new transition starts", () => {
		const poll = fakeQuery(waiting);
		for (let i = 0; i < 10; i += 1) poll.answer();
		expect(poll.next()).toBe(false);
		for (let i = 0; i < 4; i += 1) poll.fail();
		// An accepted start lands new data: the failure count clears and the
		// live phase polls at full speed.
		expect(poll.answer(draining)).toBe(250);
		expect(poll.fail()).toBe(1_000);
		// The handoff falls back to a readiness wait: a fresh ten answers.
		const delays = [poll.answer(waiting)];
		while (delays.at(-1) !== false && delays.length < 50) delays.push(poll.answer());
		expect(delays).toEqual([...Array(10).fill(1_000), false]);
	});
});

describe("interface transition polling through react-query", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	async function elapse(ms: number) {
		await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
	}

	describe.each(["local", "cloud"])("%s account cancellation", (environment) => {
		const cloud = environment === "cloud";
		const move = { id: "move", phase: "draining", sourceMode: "chat", targetMode: "chat", sourceAccountId: "a", targetAccountId: "b" };
		function setup() {
			const read = vi.fn().mockResolvedValue({ supported: true, transition: move });
			const cancel = vi.fn();
			cloudCpMock.ready = cloud;
			cloudCpMock.client = {
				getSession: async () => ({ session: { interfaceMode: "chat" } }),
				getInterfaceTransition: read,
				cancelInterfaceTransition: cancel,
			};
			getMock.mockImplementation(async () => ({ data: await read() }));
			deleteMock.mockImplementation(async () => {
				try {
					return await cancel();
				} catch (error) {
					const { code, status } = error as CloudCpError;
					return { error: { code }, response: { status } };
				}
			});
			const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const invalidate = vi.spyOn(client, "invalidateQueries");
			const { result } = renderHook(() => useSessionInterfaceTransition("s", cloud ? { orgId: "org" } : null), {
				wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
			});
			return { read, cancel, result, invalidate };
		}

		it.each(["cancelled", "failed", "source_stopping"])("reconciles a stale cancel with %s before the next poll", async (phase) => {
			const { read, cancel, result } = setup();
			await elapse(1);
			expect(result.current.transition?.id).toBe(move.id);
			const gone = phase === "cancelled";
			read.mockResolvedValue({ supported: true, transition: cloud && gone ? undefined : { ...move, phase } });
			const code = gone ? "INTERFACE_TRANSITION_NOT_FOUND" : "INTERFACE_TRANSITION_NOT_CANCELLABLE";
			cancel.mockRejectedValue(new CloudCpError("Too late", { status: gone && !cloud ? 404 : 409, code }));
			await act(async () => { await expect(result.current.cancel()).rejects.toMatchObject({ code }); });
			await elapse(1);
			expect(read).toHaveBeenCalledTimes(2);
			expect(result.current.transition?.phase).toBe(cloud && gone ? undefined : phase);
			expect(result.current.cancelError).toBeUndefined();
			if (cloud && gone) expect(result.current.status?.endedAccountMove?.id).toBe(move.id);
		});

		it("keeps the active handoff on a failed conflict read and refreshes only its own workspace at completion", async () => {
			const { read, cancel, result, invalidate } = setup();
			await elapse(1);
			cancel.mockRejectedValue(new CloudCpError("Too late", { status: 409 }));
			read.mockRejectedValueOnce(new Error("offline"));
			await act(async () => { await expect(result.current.cancel()).rejects.toBeDefined(); });
			await elapse(1);
			expect(result.current.statusError).toBeDefined();
			expect(result.current.transition?.phase).toBe("draining");
			read.mockResolvedValue({ supported: true, transition: { ...move, phase: "completed" } });
			await act(async () => { await result.current.refreshStatus(); });
			await elapse(1);
			expect(result.current.transition?.phase).toBe("completed");
			expect(result.current.cancelError).toBeUndefined();
			expect(result.current.statusError).toBeUndefined();
			const keys = invalidate.mock.calls.map(([filter]) => filter?.queryKey?.[0]);
			expect(keys).toContain(cloud ? "cloud-sessions" : "workspaces");
			expect(keys).not.toContain(cloud ? "workspaces" : "cloud-sessions");
			await elapse(10_000);
			expect(read).toHaveBeenCalledTimes(3);
		});

		it.each([200, 409])("ignores an older cancellation (%s) once a new move is active", async (status) => {
			const { read, cancel, result } = setup();
			await elapse(1);
			const reply = Promise.withResolvers<unknown>();
			cancel.mockReturnValueOnce(reply.promise);
			let request!: Promise<unknown>;
			act(() => { request = result.current.cancel().catch((error) => error); });
			await elapse(1);
			expect(result.current.cancelling).toBe(true);
			read.mockResolvedValueOnce({ supported: true, transition: { ...move, id: "next", sourceAccountId: "b", targetAccountId: "a" } });
			await act(async () => { await result.current.refreshStatus(); });
			await elapse(1);
			expect(result.current.transition?.id).toBe("next");
			const nextPending = result.current.cancelling;
			await act(async () => {
				if (status === 409) reply.reject(new CloudCpError("Too late", { status }));
				else reply.resolve({ ok: true });
				await request;
			});
			await elapse(1);
			expect(read).toHaveBeenCalledTimes(2);
			expect(result.current.transition?.id).toBe("next");
			expect(result.current.cancelError).toBeUndefined();
			expect(nextPending).toBe(false);
		});
	});

	it("issues the mount read plus ten readiness rechecks, then stops", async () => {
		getMock.mockResolvedValue({
			data: { supported: false, targetMode: "chat", reasonCode: "NATIVE_SESSION_MISSING" },
			error: undefined,
		});
		renderHook(() => useSessionInterfaceTransition("session-1"), { wrapper });
		await elapse(30_000);
		expect(getMock).toHaveBeenCalledTimes(11);
	});

	it.each(["failed", "completed"])("follows Cloud recovery until the switch has %s", async (outcome) => {
		const transition = {
			id: "switch", sessionId: "s", sourceMode: "chat", targetMode: "tui",
			policy: "interrupt", phase: "recovery_required",
		};
		const getSession = vi.fn().mockResolvedValue({ session: { interfaceMode: "chat" } });
		const read = vi.fn().mockResolvedValue({ supported: true, targetMode: "tui", transition });
		cloudCpMock.ready = true;
		cloudCpMock.client = { getSession, getInterfaceTransition: read };
		const queryClient = new QueryClient();
		const HookWrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
		const { result, rerender } = renderHook(
			(mode: "chat" | "tui") => useSessionInterfaceTransition("s", { orgId: "org" }, mode),
			{ wrapper: HookWrapper, initialProps: "chat" as "chat" | "tui" },
		);
		await elapse(1);
		expect(result.current.transition?.phase).toBe("recovery_required");
		if (outcome === "completed") {
			// Cloud omits a completed switch from the response.
			getSession.mockResolvedValue({ session: { interfaceMode: "tui" } });
			read.mockResolvedValue({ supported: true, targetMode: "chat" });
		} else {
			read.mockResolvedValue({ supported: true, targetMode: "tui", transition: { ...transition, phase: "failed" } });
		}
		await elapse(5_000);
		expect(result.current.transition?.phase).toBe(outcome);
		if (outcome === "completed") {
			const completed = result.current.transition!;
			rerender("tui");
			await elapse(1);
			const key = sessionInterfaceTransitionQueryKey("s", { orgId: "org" }, cloudCpMock);
			expect(result.current.transition).toBeUndefined();
			// Another client finishes the reverse switch before the first POST returns.
			const reverse = { ...completed, id: "second", sourceMode: "tui", targetMode: "chat" } as const;
			act(() => {
				queryClient.setQueryData(key, { supported: true, targetMode: "tui", transition: reverse });
			});
			await elapse(1);
			expect(result.current.transition?.id).toBe(reverse.id);
			rerender("chat");
			await elapse(1);
			expect(result.current.transition).toBeUndefined();
			for (const ended of [reverse, completed]) {
				expect(acceptSessionTransition(queryClient, key, { ...ended, phase: "requested" })).toBe("preserve");
			}
		}
		await elapse(30_000);
		expect(read).toHaveBeenCalledTimes(2);
	});

	it("rechecks a recovered switch when the workspace misses the destination", async () => {
		const transition = {
			id: "switch", sessionId: "s", sourceMode: "chat", targetMode: "tui",
			policy: "interrupt", phase: "recovery_required",
		};
		const getSession = vi.fn().mockResolvedValue({ session: { interfaceMode: "chat" } });
		const read = vi.fn().mockResolvedValue({ supported: true, targetMode: "tui", transition });
		cloudCpMock.ready = true;
		cloudCpMock.client = { getSession, getInterfaceTransition: read };
		const queryClient = new QueryClient();
		const invalidate = vi.spyOn(queryClient, "invalidateQueries");
		const HookWrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
		const { result } = renderHook(() => useSessionInterfaceTransition("s", { orgId: "org" }, "chat"), { wrapper: HookWrapper });
		await elapse(1);
		getSession.mockResolvedValue({ session: { interfaceMode: "tui" } });
		read.mockResolvedValue({ supported: true, targetMode: "chat" });
		await elapse(5_000);
		expect(result.current.transition?.phase).toBe("completed");
		const completed = result.current.transition!;
		invalidate.mockClear();
		await elapse(5_000);
		expect(invalidate).toHaveBeenCalledWith({ queryKey: ["cloud-session", "", "org", "s"] }, { cancelRefetch: false });
		// Another client switched back before the workspace saw Terminal.
		getSession.mockResolvedValue({ session: { interfaceMode: "chat" } });
		read.mockResolvedValue({ supported: true, targetMode: "tui" });
		await elapse(5_000);
		expect(result.current.transition).toBeUndefined();
		const key = sessionInterfaceTransitionQueryKey("s", { orgId: "org" }, cloudCpMock);
		expect(acceptSessionTransition(queryClient, key, { ...completed, phase: "requested" })).toBe("preserve");
		await elapse(30_000);
		expect(read).toHaveBeenCalledTimes(4);
	});

	it("keeps polling when the two Cloud reads straddle recovery", async () => {
		const transition = {
			id: "switch", sessionId: "s", sourceMode: "chat", targetMode: "tui",
			policy: "interrupt", phase: "recovery_required",
		};
		const getSession = vi.fn().mockResolvedValue({ session: { interfaceMode: "chat" } });
		const read = vi.fn().mockResolvedValueOnce({ supported: true, targetMode: "tui", transition })
			.mockResolvedValue({ supported: true, targetMode: "chat" });
		cloudCpMock.ready = true;
		cloudCpMock.client = { getSession, getInterfaceTransition: read };
		const { result } = renderHook(() => useSessionInterfaceTransition("s", { orgId: "org" }, "chat"), { wrapper });
		await elapse(1);
		await elapse(5_000);
		expect(result.current.transition?.phase).toBe("recovery_required");
		getSession.mockResolvedValue({ session: { interfaceMode: "tui" } });
		await elapse(5_000);
		expect(result.current.transition?.phase).toBe("completed");
	});

	it.each(["getSession", "getInterfaceTransition"] as const)("stops a cached live Cloud handoff when %s refuses authentication", async (refusingRead) => {
		const transition = {
			id: "cloud-transition", sessionId: "session-1", sourceMode: "tui", targetMode: "chat",
			policy: "drain", phase: "draining", createdAt: "2026-11-11T00:00:00Z", updatedAt: "2026-11-11T00:00:00Z",
		};
		const getSession = vi.fn().mockResolvedValue({ session: { interfaceMode: "tui" } });
		const getInterfaceTransition = vi.fn().mockResolvedValue({ supported: true, targetMode: "chat", transition });
		const reads = { getSession, getInterfaceTransition };
		cloudCpMock.ready = true;
		cloudCpMock.client = reads;
		const { result } = renderHook(() => useSessionInterfaceTransition("session-1", { orgId: "org-1" }), { wrapper });
		await elapse(0);
		expect(result.current.transition?.phase).toBe("draining");
		reads[refusingRead].mockRejectedValue(new CloudCpAuthError("Sign in again", { status: 401 }));
		await elapse(251);
		expect(result.current.statusError).toBe("request failed");
		expect(result.current.transition?.phase).toBe("draining");
		expect(getSession).toHaveBeenCalledTimes(2);
		expect(getInterfaceTransition).toHaveBeenCalledTimes(2);
		await elapse(60_000);
		expect(getSession).toHaveBeenCalledTimes(2);
		expect(getInterfaceTransition).toHaveBeenCalledTimes(2);

		// A successful explicit refresh after sign-in can settle the handoff.
		getSession.mockResolvedValue({ session: { interfaceMode: "chat" } });
		getInterfaceTransition.mockResolvedValue({ supported: true, targetMode: "chat", transition: { ...transition, phase: "completed" } });
		await act(async () => { await result.current.refreshStatus(); });
		await elapse(1);
		expect(result.current.transition?.phase).toBe("completed");
		expect(result.current.statusError).toBeUndefined();
		await elapse(30_000);
		expect(getSession).toHaveBeenCalledTimes(3);
		expect(getInterfaceTransition).toHaveBeenCalledTimes(3);
	});

	it("backs off a failing poll and gives up after five failures", async () => {
		getMock.mockResolvedValue({ data: undefined, error: { code: "DAEMON_UNAVAILABLE" } });
		const { result } = renderHook(() => useSessionInterfaceTransition("session-1"), { wrapper });
		await elapse(0);
		expect(getMock).toHaveBeenCalledTimes(1);
		await elapse(1_000);
		expect(getMock).toHaveBeenCalledTimes(2);
		await elapse(1_999);
		expect(getMock).toHaveBeenCalledTimes(2);
		await elapse(1);
		expect(getMock).toHaveBeenCalledTimes(3);
		await elapse(4_000 + 8_000);
		expect(getMock).toHaveBeenCalledTimes(5);
		await elapse(60_000);
		expect(getMock).toHaveBeenCalledTimes(5);
		// Same end state as mobile: no spinner, the error is the switch's reason.
		expect(result.current.isLoading).toBe(false);
		expect(result.current.statusError).toBe("request failed");
	});
});
