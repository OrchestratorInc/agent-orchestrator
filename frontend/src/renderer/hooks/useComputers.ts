import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import type { CloudCpComputer } from "../lib/cloud-cp";
import { COMPUTERS_FEATURE } from "../lib/cloud-offering";
import { useCloudCp } from "./useCloudCp";
import { useCloudOffering } from "./useCloudOffering";
import { useCloudOrg } from "./useCloudOrg";

export const cloudComputersQueryKey = ["cloud-computers"] as const;

/** Polled only while the list is on screen and the window is visible. */
export const COMPUTERS_POLL_MS = 15_000;

function useDocumentVisible(): boolean {
	const [visible, setVisible] = useState(() => typeof document === "undefined" || document.visibilityState === "visible");
	useEffect(() => {
		const update = () => setVisible(document.visibilityState === "visible");
		document.addEventListener("visibilitychange", update);
		return () => document.removeEventListener("visibilitychange", update);
	}, []);
	return visible;
}

export function useComputersScope(enabled = true) {
	const { client, ready, baseUrl } = useCloudCp(enabled);
	const { org } = useCloudOrg(enabled);
	const offering = useCloudOffering(enabled);
	const orgId = org?.id ?? "";
	const offered = offering.features?.includes(COMPUTERS_FEATURE) === true;
	return { client, baseUrl, orgId, enabled: enabled && ready && offered && orgId !== "" };
}

export function useComputers(enabled = true) {
	const scope = useComputersScope(enabled);
	const visible = useDocumentVisible();
	return useQuery<CloudCpComputer[]>({
		queryKey: [...cloudComputersQueryKey, scope.baseUrl, scope.orgId],
		enabled: scope.enabled,
		staleTime: 10_000,
		retry: 1,
		refetchInterval: visible ? COMPUTERS_POLL_MS : false,
		queryFn: async ({ signal }): Promise<CloudCpComputer[]> => (await scope.client.listComputers(scope.orgId, { signal })).computers,
	});
}
