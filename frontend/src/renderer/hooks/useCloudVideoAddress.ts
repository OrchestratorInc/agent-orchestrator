import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import { SESSION_VIDEO_URL_FEATURE } from "../lib/cloud-offering";
import { fileMediaKind } from "../lib/file-media";
import { useCloudCp } from "./useCloudCp";
import { useCloudOffering } from "./useCloudOffering";

const RENEW_MARGIN_MS = 5 * 60_000;
const KEEP_MS = 2 * 60 * 60_000;

/** Where a Cloud video plays from, in place of its artifact link. */
export type VideoAddress = {
	/** Unset while it is being asked for. */
	src?: string;
	/** When a video that is not playing should take a new src. */
	renewAt: number;
	/** Takes a new src, which loads the video again. */
	renew: () => void;
	/** A new address for a player that loads it itself: src stays. */
	getAddress: () => Promise<string | undefined>;
};

type Answer = { src?: string; expiresAt: number };

/**
 * One Cloud video's signed address. Undefined for any other file, and where the
 * control plane has none to give: the video then plays from its artifact link.
 */
export function useCloudVideoAddress(file: { orgId?: string; sessionId: string; path?: string; version?: string }, enabled: boolean): VideoAddress | undefined {
	const { orgId = "", sessionId, path = "", version = "" } = file;
	const wanted = enabled && orgId !== "" && fileMediaKind(path) === "video";
	const { client, ready, baseUrl } = useCloudCp(wanted);
	const offering = useCloudOffering(wanted, orgId);
	const queryClient = useQueryClient();
	const offered = wanted && ready && offering.features.includes(SESSION_VIDEO_URL_FEATURE);
	const options = useMemo(() => ({
		queryKey: ["cloud-video-address", baseUrl, orgId, sessionId, path, version],
		queryFn: async (): Promise<Answer> => {
			const { url, expiresAt } = await client.getSessionArtifactVideoUrl(orgId, sessionId, path);
			return { src: /^https?:/.test(url) ? url : undefined, expiresAt: Date.parse(expiresAt) };
		},
		gcTime: KEEP_MS,
	}), [baseUrl, client, orgId, path, sessionId, version]);
	const key = options.queryKey.join("\n");
	// Kept while it plays: a new src would load the video again.
	const [held, setHeld] = useState<{ key: string; answer: Answer }>();
	let answer = held?.key === key ? held.answer : undefined;
	const query = useQuery({
		...options,
		enabled: offered && !answer,
		retry: 1,
		refetchOnWindowFocus: false,
		staleTime: ({ state }) => Math.max(0, (state.data?.expiresAt ?? 0) - RENEW_MARGIN_MS - Date.now()),
	});
	if (offered && !answer) {
		if (query.isError) answer = { expiresAt: 0 };
		else if (query.data && !query.isFetching) answer = query.data;
		if (answer) setHeld({ key, answer });
	}
	const ask = useCallback(() => queryClient.fetchQuery({ ...options, staleTime: 0 }), [options, queryClient]);
	const renew = useCallback(() => {
		void ask().then((next) => setHeld({ key, answer: next }), () => undefined);
	}, [ask, key]);
	const getAddress = useCallback(async () => {
		const next = await ask();
		setHeld((current) => (current?.key === key ? { key, answer: { ...current.answer, expiresAt: next.expiresAt } } : current));
		return next.src;
	}, [ask, key]);
	const src = answer?.src;
	const renewAt = (answer?.expiresAt ?? 0) - RENEW_MARGIN_MS;
	const waiting = wanted && ready && offering.isLoading;
	const none = waiting ? false : !offered || (answer !== undefined && src === undefined);
	return useMemo(() => (none ? undefined : { src, renewAt, renew, getAddress }), [getAddress, none, renew, renewAt, src]);
}
