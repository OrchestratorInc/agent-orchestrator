import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { aoBridge } from "../lib/bridge";
import { resetWindowFocusForTests, subscribeWindowFocus, windowFocused } from "../lib/window-focus";
import { useRefetchOnWindowFocus } from "./useRefetchOnWindowFocus";

describe("useRefetchOnWindowFocus", () => {
	let fromMain: ((focused: boolean) => void) | undefined;
	let queryClient: QueryClient;
	let now = 1_000_000;

	function wrapper({ children }: { children: ReactNode }) {
		return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
	}

	// Long enough for a read the hook started to reach its queryFn.
	const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

	function renderReader(enabled: boolean, olderThanMs?: number) {
		const read = vi.fn(async () => "value");
		const view = renderHook(
			({ on }: { on: boolean }) => {
				const query = useQuery({ queryKey: ["focus-read", "a"], queryFn: read, staleTime: Infinity });
				useRefetchOnWindowFocus(["focus-read", "a"], on, olderThanMs);
				return query;
			},
			{ wrapper, initialProps: { on: enabled } },
		);
		return { read, view };
	}

	beforeEach(() => {
		now = 1_000_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		vi.spyOn(aoBridge.window, "onFocused").mockImplementation((listener) => {
			fromMain = listener;
			return () => {
				fromMain = undefined;
			};
		});
		vi.spyOn(aoBridge.window, "isFocused").mockResolvedValue(true);
	});

	afterEach(() => {
		queryClient.clear();
		resetWindowFocusForTests();
		vi.restoreAllMocks();
	});

	it("reads again when someone comes back to the window and what it shows is older than the limit", async () => {
		const { read, view } = renderReader(true);
		await waitFor(() => expect(view.result.current.data).toBe("value"));
		expect(read).toHaveBeenCalledOnce();

		fromMain?.(false);
		now += 10_000;
		fromMain?.(true);
		await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
		// Losing the focus reads nothing, however old what it shows is.
		now += 10_000;
		fromMain?.(false);
		await settle();
		expect(read).toHaveBeenCalledTimes(2);
	});

	it("does not read again what it read moments ago", async () => {
		const { read, view } = renderReader(true);
		await waitFor(() => expect(view.result.current.data).toBe("value"));
		fromMain?.(false);
		now += 9_999;
		fromMain?.(true);
		await settle();
		expect(read).toHaveBeenCalledOnce();
	});

	it("reads at once with no age limit", async () => {
		const { read, view } = renderReader(true, 0);
		await waitFor(() => expect(view.result.current.data).toBe("value"));
		fromMain?.(false);
		fromMain?.(true);
		await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
	});

	it("reads nothing while it is off", async () => {
		const { read, view } = renderReader(false, 0);
		await waitFor(() => expect(view.result.current.data).toBe("value"));
		fromMain?.(false);
		fromMain?.(true);
		await settle();
		expect(read).toHaveBeenCalledOnce();

		view.rerender({ on: true });
		fromMain?.(false);
		fromMain?.(true);
		await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
	});

	it("leaves a read under way alone", async () => {
		const read = vi.fn(async () => "value");
		const view = renderHook(() => {
			const query = useQuery({ queryKey: ["focus-read", "b"], queryFn: read, staleTime: Infinity });
			useRefetchOnWindowFocus(["focus-read", "b"], true, 0);
			return query;
		}, { wrapper });
		await waitFor(() => expect(view.result.current.data).toBe("value"));
		// A read of what it already shows is under way when someone comes back.
		let finish: (value: string) => void = () => undefined;
		read.mockImplementationOnce(() => new Promise<string>((resolve) => {
			finish = resolve;
		}));
		void queryClient.refetchQueries({ queryKey: ["focus-read", "b"], exact: true });
		await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
		fromMain?.(false);
		fromMain?.(true);
		await settle();
		expect(read).toHaveBeenCalledTimes(2);
		finish("newer");
		await waitFor(() => expect(view.result.current.data).toBe("newer"));
	});
});

describe("window focus", () => {
	let fromMain: ((focused: boolean) => void) | undefined;
	let onFocused: Mock<typeof aoBridge.window.onFocused>;
	let stopped: Mock<() => void>;

	beforeEach(() => {
		stopped = vi.fn<() => void>();
		onFocused = vi.fn<typeof aoBridge.window.onFocused>((listener) => {
			fromMain = listener;
			return () => {
				fromMain = undefined;
				stopped();
			};
		});
		vi.spyOn(aoBridge.window, "onFocused").mockImplementation(onFocused);
		vi.spyOn(aoBridge.window, "isFocused").mockResolvedValue(true);
	});

	afterEach(() => {
		resetWindowFocusForTests();
		vi.restoreAllMocks();
	});

	it("asks the main process once for every listener and tells each one when the focus changes", () => {
		const first = vi.fn();
		const second = vi.fn();
		const stopFirst = subscribeWindowFocus(first);
		const stopSecond = subscribeWindowFocus(second);
		expect(onFocused).toHaveBeenCalledOnce();
		expect(windowFocused()).toBe(true);

		fromMain?.(false);
		expect(windowFocused()).toBe(false);
		expect(first).toHaveBeenCalledOnce();
		expect(second).toHaveBeenCalledOnce();
		// The same state again is no change.
		fromMain?.(false);
		expect(first).toHaveBeenCalledOnce();

		stopFirst();
		fromMain?.(true);
		expect(first).toHaveBeenCalledOnce();
		expect(second).toHaveBeenCalledTimes(2);
		expect(stopped).not.toHaveBeenCalled();
		stopSecond();
		expect(stopped).toHaveBeenCalledOnce();
	});

	it("starts from what the main process says the focus is", async () => {
		vi.spyOn(aoBridge.window, "isFocused").mockResolvedValue(false);
		const listener = vi.fn();
		const stop = subscribeWindowFocus(listener);
		await vi.waitFor(() => expect(windowFocused()).toBe(false));
		expect(listener).toHaveBeenCalledOnce();
		stop();
	});
});
