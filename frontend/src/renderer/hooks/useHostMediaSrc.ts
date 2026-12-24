import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { binaryRequest } from "../lib/cloud-attachments";
import { baseUrlForHost } from "../lib/host-clients";
import { cloudHostOrg, type HostId } from "../lib/hosts";
import { queryClient } from "../lib/query-client";

async function readCloudMedia(url: string, signal: AbortSignal): Promise<Blob> {
	const { origin, pathname, search } = new URL(url);
	const response = await binaryRequest({ baseUrl: origin, path: `${pathname}${search}`, method: "GET" }, { signal });
	if (response.status !== 200) throw new Error(`The file request failed (${response.status}).`);
	return new Blob([response.body as BlobPart], { type: response.headers["content-type"] ?? "" });
}

/** What a media element loads for a daemon file URL. An element cannot send the Cloud sign-in, so a Cloud file is read first. */
export function useHostMediaSrc(hostId: HostId | undefined, url: string | undefined): { src?: string; failed: boolean; retry: () => void } {
	const base = hostId && cloudHostOrg(hostId) ? baseUrlForHost(hostId) : undefined;
	const cloudUrl = base && url?.startsWith(`${base}/`) ? url : undefined;
	const { data: blob, isError, refetch } = useQuery({
		queryKey: ["cloud-media", cloudUrl],
		enabled: cloudUrl !== undefined,
		queryFn: ({ signal }) => readCloudMedia(cloudUrl!, signal),
		staleTime: Infinity,
		gcTime: 60_000,
		retry: false,
	}, queryClient);
	const [object, setObject] = useState<{ blob: Blob; src: string }>();
	useEffect(() => {
		if (!blob) return;
		const src = URL.createObjectURL(blob);
		setObject({ blob, src });
		return () => URL.revokeObjectURL(src);
	}, [blob]);
	if (!cloudUrl) return { src: url, failed: false, retry: () => {} };
	return { src: blob && object?.blob === blob ? object.src : undefined, failed: isError, retry: () => void refetch() };
}
