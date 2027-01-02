import { useIsFocused, useRouter } from "expo-router";
import { useCallback, useState } from "react";
import { View } from "react-native";
import {
	COMPUTER_REQUESTS_ABSENT_POLL_MS, computerRequestsAbsent, nextComputerRequest, type ComputerRequest,
} from "../../../shared/cloud/computer-requests";
import { visibleText } from "../../../shared/cloud/visible-text";
import { InlineBanner } from "../InlineBanner";
import { useForeground } from "../useForeground";
import { useCloud } from "./CloudProvider";
import { useComputerRequestReads } from "./computerRequestStream";
import { CloudError } from "./errors";

// Shared by every page, so opening one doesn't ask an older Cloud again.
let absentUntil = 0;

/** Every task waiting for this person's answer, else one allowed and not run yet: any session's, or `sessionId`'s. */
export function ComputerRequestBanner({ sessionId }: { sessionId?: string }) {
	const { client, status, account } = useCloud();
	const router = useRouter();
	const focused = useIsFocused();
	const foreground = useForeground();
	const watching = focused && foreground && status === "ready";
	const accountId = account?.id;
	const [listed, setListed] = useState<{ accountId?: string; requests: ComputerRequest[] }>();

	useComputerRequestReads(watching, useCallback(async (signal, told) => {
		if (!told && Date.now() < absentUntil) return "absent";
		try {
			const { requests } = await client.listComputerRequests(signal);
			if (!signal.aborted) setListed({ accountId, requests: requests ?? [] });
			return "read";
		} catch (error) {
			if (!(error instanceof CloudError) || !computerRequestsAbsent(error.status)) return "failed";
			absentUntil = Date.now() + COMPUTER_REQUESTS_ABSENT_POLL_MS;
			return "absent";
		}
	}, [accountId, client]));

	if (status !== "ready" || !listed || listed.accountId !== accountId) return null;
	const requests = sessionId ? listed.requests.filter((item) => item.sessionId === sessionId) : listed.requests;
	const waiting = requests.filter((request) => request.state === "waiting");
	const allowed = waiting.length ? undefined : nextComputerRequest(requests);
	const shown = allowed ? [allowed] : waiting;
	if (!shown.length) return null;
	return (
		<View>
			{shown.map((request) => {
				const [session, computer] = [visibleText(request.sessionName), visibleText(request.computer)];
				return (
					<InlineBanner
						key={request.id}
						tone="warning"
						icon="desktop"
						title={allowed ? `Allowed once on ${computer}` : `${session} wants to do a task on ${computer}`}
						body={allowed ? `For ${session}. You can still take it back.` : undefined}
						action={allowed ? "View" : "Review"}
						onPress={() => router.push({ pathname: "/sheets/computer-request", params: { id: request.id } })}
						accessibilityRole="alert"
					/>
				);
			})}
		</View>
	);
}
