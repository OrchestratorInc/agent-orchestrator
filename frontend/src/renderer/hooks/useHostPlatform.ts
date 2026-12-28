import { useQuery } from "@tanstack/react-query";
import type { HostId } from "../lib/hosts";
import { useHostConnection } from "./useHostConnection";

/** The connected host's operating system as Go names it ("darwin", "linux", "windows"); undefined until it says. */
export function useHostPlatform(hostId?: HostId): string | undefined {
	const { baseUrl } = useHostConnection(hostId);
	return useQuery({
		queryKey: ["remote-host-platform", hostId],
		enabled: Boolean(hostId && baseUrl),
		staleTime: Infinity,
		retry: false,
		queryFn: async () => {
			const response = await fetch(`${baseUrl}/healthz`);
			if (!response.ok) throw new Error(`The host's health check failed (${response.status}).`);
			const body: unknown = await response.json();
			return typeof body === "object" && body !== null && "platform" in body && typeof body.platform === "string" ? body.platform : null;
		},
	}).data ?? undefined;
}
