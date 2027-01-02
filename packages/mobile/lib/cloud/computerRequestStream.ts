import { useEffect } from "react";
import { COMPUTER_REQUESTS_FALLBACK_POLL_MS, COMPUTER_REQUESTS_STREAM_SILENT_MS } from "../../../shared/cloud/computer-requests";
import { readSseFrameHead, takeSseFrames } from "../chat/sse";
import type { CloudClient } from "./client";
import { useCloud } from "./CloudProvider";
import { CloudError } from "./errors";
import { reconnectDelay } from "./eventStream";

/** absent: this AO Cloud doesn't offer local hands. `told` is whether its stream says it does. */
export type ReadComputerRequests = (signal: AbortSignal, told: boolean) => Promise<"read" | "absent" | "failed">;

const HEALTHY_OPEN_MS = 10_000;

/**
 * Reads at once, and again whenever the account's notification stream says its
 * waiting tasks may have changed, which it also does on every connection. Only
 * while no stream tells, or after a failed read, does it read on a timer.
 * Returns the stop.
 */
export function followComputerRequests({ client, orgId, read }: { client: Pick<CloudClient, "openComputerRequestStream">; orgId?: string; read: ReadComputerRequests }): () => void {
	let stopped = false;
	let told = false;
	let following = false;
	let reading = false;
	let again = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let wait: ReturnType<typeof setTimeout> | undefined;
	let connection: AbortController | undefined;
	const reads = new AbortController();

	const readLater = () => {
		clearTimeout(timer);
		timer = setTimeout(() => void check(), COMPUTER_REQUESTS_FALLBACK_POLL_MS);
	};
	const check = async () => {
		clearTimeout(timer);
		if (reading) {
			again = true;
			return;
		}
		reading = true;
		let outcome: Awaited<ReturnType<ReadComputerRequests>>;
		do {
			again = false;
			outcome = await read(reads.signal, told);
		} while (again && !stopped);
		reading = false;
		if (stopped || (outcome === "absent" && !told)) return;
		if (orgId && !following) {
			following = true;
			void follow(orgId, 0);
		}
		if (!told || outcome !== "read") readLater();
	};
	const follow = async (org: string, delay: number) => {
		const own = connection = new AbortController();
		const openedAt = Date.now();
		let silent: ReturnType<typeof setTimeout> | undefined;
		const heard = () => {
			clearTimeout(silent);
			silent = setTimeout(() => own.abort(), COMPUTER_REQUESTS_STREAM_SILENT_MS);
		};
		let refused: CloudError | undefined;
		try {
			const response = await client.openComputerRequestStream(org, own.signal);
			const reader = response.body!.getReader();
			const decoder = new TextDecoder();
			let buffer = "";
			heard();
			try {
				while (!own.signal.aborted) {
					const { done, value } = await reader.read();
					if (done) break;
					heard();
					const split = takeSseFrames(buffer + decoder.decode(value, { stream: true }));
					buffer = split.remainder;
					if (stopped || !split.frames.some((frame) => readSseFrameHead(frame).event === "computer_requests.changed")) continue;
					told = true;
					void check();
				}
			} finally {
				try { await reader.cancel(); } catch { /* aborting the request may close it first */ }
			}
		} catch (error) {
			if (error instanceof CloudError) refused = error;
		} finally {
			clearTimeout(silent);
		}
		if (stopped) return;
		if (told) {
			told = false;
			readLater();
		}
		if (refused?.status === 404 || refused?.status === 410) return;
		const next = reconnectDelay(delay, !refused && Date.now() - openedAt >= HEALTHY_OPEN_MS);
		wait = setTimeout(() => void follow(org, next), Math.max(next, refused?.retryAfterMs ?? 0));
	};

	void check();
	return () => {
		stopped = true;
		clearTimeout(timer);
		clearTimeout(wait);
		connection?.abort();
		reads.abort();
	};
}

/** Follows them for the signed-in account while `watching`. */
export function useComputerRequestReads(watching: boolean, read: ReadComputerRequests): void {
	const { client, org, account } = useCloud();
	const orgId = org?.id;
	const accountId = account?.id;
	useEffect(() => (watching && accountId ? followComputerRequests({ client, orgId, read }) : undefined), [accountId, client, orgId, read, watching]);
}
