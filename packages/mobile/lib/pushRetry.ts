// A notification choice a machine or Orchestrator Cloud did not take is tried
// again, since the phone has no other way to stop pushes it no longer wants.

/** How long to wait before each retry; the last repeats for as long as it keeps failing. */
export const PUSH_RETRY_MS: readonly number[] = [5_000, 15_000, 60_000];

/**
 * Runs `attempt` again after each delay in turn while `retryable` says its
 * result may pass on its own, then after the last delay for as long as it
 * keeps failing. `cancelled` (a newer choice, the machine gone, sign-out)
 * ends it.
 */
export async function retryWhile<T>(
	attempt: () => Promise<T>,
	retryable: (result: T) => boolean,
	{ cancelled, delays = PUSH_RETRY_MS, wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)) }: {
		cancelled: () => boolean;
		delays?: readonly number[];
		wait?: (ms: number) => Promise<void>;
	},
): Promise<T> {
	let result = await attempt();
	for (let retry = 0; retryable(result) && !cancelled(); retry++) {
		await wait(delays[Math.min(retry, delays.length - 1)] ?? 0);
		if (cancelled()) break;
		result = await attempt();
	}
	return result;
}
