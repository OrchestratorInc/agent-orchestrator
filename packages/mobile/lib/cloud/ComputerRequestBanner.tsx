import { useIsFocused, useRouter } from "expo-router";
import { useEffect, useState } from "react";
import {
	COMPUTER_REQUESTS_ABSENT_POLL_MS, COMPUTER_REQUESTS_POLL_MS, computerRequestsAbsent, nextComputerRequest, type ComputerRequest,
} from "../../../shared/cloud/computer-requests";
import { InlineBanner } from "../InlineBanner";
import { useForeground } from "../useForeground";
import { useCloud } from "./CloudProvider";
import { CloudError } from "./errors";

const NONE: ReadonlySet<string> = new Set();
// Shared by every page, so opening one doesn't ask an older Cloud again.
let absentUntil = 0;

/** The next task waiting for this person's answer, or allowed and not run yet: any session's, or `sessionId`'s. */
export function ComputerRequestBanner({ sessionId }: { sessionId?: string }) {
	const { client, status, account } = useCloud();
	const router = useRouter();
	const focused = useIsFocused();
	const foreground = useForeground();
	const watching = focused && foreground && status === "ready";
	const accountId = account?.id;
	const [listed, setListed] = useState<{ accountId?: string; requests: ComputerRequest[] }>();

	useEffect(() => {
		if (!watching) return;
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout>;
		const poll = async () => {
			if (Date.now() >= absentUntil) {
				try {
					const { requests } = await client.listComputerRequests(controller.signal);
					if (!controller.signal.aborted) setListed({ accountId, requests: requests ?? [] });
				} catch (error) {
					if (error instanceof CloudError && computerRequestsAbsent(error.status)) absentUntil = Date.now() + COMPUTER_REQUESTS_ABSENT_POLL_MS;
				}
			}
			if (!controller.signal.aborted) timer = setTimeout(() => void poll(), COMPUTER_REQUESTS_POLL_MS);
		};
		void poll();
		return () => {
			controller.abort();
			clearTimeout(timer);
		};
	}, [accountId, client, watching]);

	if (status !== "ready" || !listed || listed.accountId !== accountId) return null;
	const request = nextComputerRequest(sessionId ? listed.requests.filter((item) => item.sessionId === sessionId) : listed.requests, NONE);
	if (!request) return null;
	const waiting = request.state === "waiting";
	return (
		<InlineBanner
			tone="warning"
			icon="desktop"
			title={waiting ? `${request.sessionName} wants to do a task on ${request.computer}` : `Allowed once on ${request.computer}`}
			body={waiting ? undefined : `For ${request.sessionName}. You can still take it back.`}
			action={waiting ? "Review" : "View"}
			onPress={() => router.push({ pathname: "/sheets/computer-request", params: { id: request.id } })}
			accessibilityRole="alert"
		/>
	);
}
