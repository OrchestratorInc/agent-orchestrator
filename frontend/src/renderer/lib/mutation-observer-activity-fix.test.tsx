import { QueryClient, QueryClientProvider, useMutation } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { KeepRecentAlive } from "../components/KeepRecentAlive";

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function MutationProbe({
	run,
	onMutateSuccess,
	label,
}: {
	run: () => Promise<string>;
	onMutateSuccess?: (value: string) => void;
	label: string;
}) {
	const mutation = useMutation({
		mutationFn: run,
	});
	return (
		<div>
			<button
				type="button"
				onClick={() => mutation.mutate(undefined, onMutateSuccess ? { onSuccess: onMutateSuccess } : undefined)}
			>
				{`Run ${label}`}
			</button>
			<button type="button" onClick={() => mutation.reset()}>
				{`Reset ${label}`}
			</button>
			<output data-testid={`status-${label}`}>
				{mutation.isPending ? "pending" : mutation.isSuccess ? `success:${mutation.data}` : mutation.isError ? `error:${String((mutation.error as Error).message)}` : "idle"}
			</output>
		</div>
	);
}

function createClient() {
	return new QueryClient({
		defaultOptions: {
			queries: { retry: false },
			mutations: { retry: false },
		},
	});
}

describe("patchMutationObserverForActivity", () => {
	it("updates isPending and data when a mutation succeeds while hidden in KeepRecentAlive", async () => {
		const pending = deferred<string>();
		const client = createClient();

		const { rerender } = render(
			<QueryClientProvider client={client}>
				<KeepRecentAlive activeKey="session-a">
					<MutationProbe label="a" run={() => pending.promise} />
				</KeepRecentAlive>
			</QueryClientProvider>,
		);

		fireEvent.click(screen.getByRole("button", { name: "Run a" }));
		await waitFor(() => expect(screen.getByTestId("status-a")).toHaveTextContent("pending"));

		// Hide session-a inside <Activity mode="hidden"> while its mutation is in flight.
		rerender(
			<QueryClientProvider client={client}>
				<KeepRecentAlive activeKey="session-b">
					<div data-testid="session-b">other</div>
				</KeepRecentAlive>
			</QueryClientProvider>,
		);

		// Settle the mutation while session-a is hidden.
		await act(async () => {
			pending.resolve("ok");
			await pending.promise;
		});

		// Switch back to session-a: isPending must not remain frozen true.
		rerender(
			<QueryClientProvider client={client}>
				<KeepRecentAlive activeKey="session-a">
					<MutationProbe label="a" run={() => pending.promise} />
				</KeepRecentAlive>
			</QueryClientProvider>,
		);

		await waitFor(() => expect(screen.getByTestId("status-a")).toHaveTextContent("success:ok"));
	});

	it("updates isPending and error when a mutation rejects while hidden in KeepRecentAlive", async () => {
		const pending = deferred<string>();
		const client = createClient();

		const { rerender } = render(
			<QueryClientProvider client={client}>
				<KeepRecentAlive activeKey="session-a">
					<MutationProbe label="a" run={() => pending.promise} />
				</KeepRecentAlive>
			</QueryClientProvider>,
		);

		fireEvent.click(screen.getByRole("button", { name: "Run a" }));
		await waitFor(() => expect(screen.getByTestId("status-a")).toHaveTextContent("pending"));

		rerender(
			<QueryClientProvider client={client}>
				<KeepRecentAlive activeKey="session-b">
					<div>other</div>
				</KeepRecentAlive>
			</QueryClientProvider>,
		);

		await act(async () => {
			pending.reject(new Error("boom"));
			await pending.promise.catch(() => {});
		});

		rerender(
			<QueryClientProvider client={client}>
				<KeepRecentAlive activeKey="session-a">
					<MutationProbe label="a" run={() => pending.promise} />
				</KeepRecentAlive>
			</QueryClientProvider>,
		);

		await waitFor(() => expect(screen.getByTestId("status-a")).toHaveTextContent("error:boom"));
	});

	it("re-attaches to an in-flight mutation so it still updates when it settles after becoming visible again", async () => {
		const pending = deferred<string>();
		const onMutateSuccess = vi.fn();
		const client = createClient();

		const { rerender } = render(
			<QueryClientProvider client={client}>
				<KeepRecentAlive activeKey="session-a">
					<MutationProbe label="a" run={() => pending.promise} onMutateSuccess={onMutateSuccess} />
				</KeepRecentAlive>
			</QueryClientProvider>,
		);

		fireEvent.click(screen.getByRole("button", { name: "Run a" }));
		await waitFor(() => expect(screen.getByTestId("status-a")).toHaveTextContent("pending"));

		// Hide and immediately show again before the mutation finishes.
		rerender(
			<QueryClientProvider client={client}>
				<KeepRecentAlive activeKey="session-b">
					<div>other</div>
				</KeepRecentAlive>
			</QueryClientProvider>,
		);
		rerender(
			<QueryClientProvider client={client}>
				<KeepRecentAlive activeKey="session-a">
					<MutationProbe label="a" run={() => pending.promise} onMutateSuccess={onMutateSuccess} />
				</KeepRecentAlive>
			</QueryClientProvider>,
		);
		expect(screen.getByTestId("status-a")).toHaveTextContent("pending");

		// Now settle while visible again.
		await act(async () => {
			pending.resolve("done");
			await pending.promise;
		});

		await waitFor(() => expect(screen.getByTestId("status-a")).toHaveTextContent("success:done"));
		expect(onMutateSuccess).toHaveBeenCalledTimes(1);
		expect(onMutateSuccess.mock.calls[0]?.[0]).toBe("done");
	});

	it("does not resurrect a reset mutation after hiding and showing again", async () => {
		const client = createClient();

		const { rerender } = render(
			<QueryClientProvider client={client}>
				<KeepRecentAlive activeKey="session-a">
					<MutationProbe label="a" run={() => Promise.resolve("ok")} />
				</KeepRecentAlive>
			</QueryClientProvider>,
		);

		fireEvent.click(screen.getByRole("button", { name: "Run a" }));
		await waitFor(() => expect(screen.getByTestId("status-a")).toHaveTextContent("success:ok"));

		fireEvent.click(screen.getByRole("button", { name: "Reset a" }));
		await waitFor(() => expect(screen.getByTestId("status-a")).toHaveTextContent("idle"));

		rerender(
			<QueryClientProvider client={client}>
				<KeepRecentAlive activeKey="session-b">
					<div>other</div>
				</KeepRecentAlive>
			</QueryClientProvider>,
		);
		rerender(
			<QueryClientProvider client={client}>
				<KeepRecentAlive activeKey="session-a">
					<MutationProbe label="a" run={() => Promise.resolve("ok")} />
				</KeepRecentAlive>
			</QueryClientProvider>,
		);

		expect(screen.getByTestId("status-a")).toHaveTextContent("idle");
	});
});
