import { Mutation, MutationObserver } from "@tanstack/react-query";

let patched = false;

/**
 * Work around a TanStack Query v5 + React 19 `<Activity>` bug:
 *
 * When `<Activity mode="hidden">` (used by `KeepRecentAlive`) hides a view
 * while a `useMutation` request is in flight, `useSyncExternalStore` unsubscribes
 * and `MutationObserver.onUnsubscribe()` detaches the observer from its active
 * `Mutation`. If the mutation settles while hidden, `#currentResult` stays
 * frozen at `{ status: "pending", isPending: true }`. Unlike `QueryObserver`,
 * `MutationObserver` does not implement `onSubscribe()`, so re-showing the
 * `<Activity>` leaves `isPending` stuck `true` forever until reload.
 */
export function patchMutationObserverForActivity(): void {
	if (patched) return;
	patched = true;

	type AnyMutation = Mutation<unknown, unknown, unknown, unknown>;
	type AnyMutationObserver = MutationObserver<unknown, unknown, unknown, unknown>;
	type MutationObserverInternal = AnyMutationObserver & {
		listeners: Set<unknown>;
		onSubscribe(): void;
		onMutationUpdate(action?: unknown): void;
	};

	const observerProto = MutationObserver.prototype as unknown as MutationObserverInternal;
	// No-op if a newer @tanstack/query-core already implements MutationObserver.onSubscribe.
	if (Object.prototype.hasOwnProperty.call(observerProto, "onSubscribe")) return;

	const trackedMutations = new WeakMap<AnyMutationObserver, AnyMutation>();

	const originalAddObserver = Mutation.prototype.addObserver;
	Mutation.prototype.addObserver = function addObserverWithTracking(observer) {
		trackedMutations.set(observer as AnyMutationObserver, this as AnyMutation);
		return originalAddObserver.call(this, observer);
	};

	const originalReset = MutationObserver.prototype.reset;
	MutationObserver.prototype.reset = function resetWithTracking() {
		trackedMutations.delete(this as AnyMutationObserver);
		return originalReset.call(this);
	};

	observerProto.onSubscribe = function onSubscribeForActivity() {
		if (this.listeners.size !== 1) return;
		const mutation = trackedMutations.get(this);
		if (!mutation) return;
		mutation.addObserver(this);
		const current = this.getCurrentResult();
		const next = mutation.state;
		if (
			current.status !== next.status ||
			current.data !== next.data ||
			current.error !== next.error ||
			current.context !== next.context ||
			current.variables !== next.variables ||
			current.isPaused !== next.isPaused ||
			current.submittedAt !== next.submittedAt ||
			current.failureCount !== next.failureCount ||
			current.failureReason !== next.failureReason
		) {
			// Pass no action so #updateResult() refreshes the snapshot and notifies
			// React listeners without re-running mutate-level onSuccess/onError callbacks.
			this.onMutationUpdate(undefined);
		}
	};
}
