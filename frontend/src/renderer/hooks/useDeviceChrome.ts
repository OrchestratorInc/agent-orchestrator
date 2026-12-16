import { useQuery } from "@tanstack/react-query";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import { chromeFromCatalog, deviceChromeRoutes, type DeviceChrome } from "../lib/device-chrome";

/** How long the stream waits for the frame before starting inside the drawn one. */
const CATALOG_TIMEOUT_MS = 3_000;
/** A lookup that failed is asked again after this long, doubling each time it fails again, up to the cap. */
const CATALOG_RETRY_MS = 10_000;
const CATALOG_RETRY_MAX_MS = 300_000;

/**
 * Xcode's frames for a session's simulator: undefined while asked for, null
 * when there are none (not a simulator, no art for its model) or the hub has
 * not answered, in which case the drawn frame is used. Only a catalog without
 * the device is kept as "no art": a failed or slow lookup is asked again later,
 * and the frame takes over once it answers. Not asked for while the device
 * sleeps: the daemon turns away a sleeping lease's hub requests.
 */
export function useDeviceChrome(hubUrl: string, sessionId: string, deviceId: string, enabled: boolean, asleep = false): DeviceChrome[] | null | undefined {
	const query = useQuery({
		enabled: enabled && !asleep,
		gcTime: Infinity,
		queryKey: ["device-chrome", sessionId, deviceId],
		queryFn: async ({ signal }) => {
			const res = await fetch(deviceChromeRoutes(hubUrl).catalog, { signal: AbortSignal.any([signal, AbortSignal.timeout(CATALOG_TIMEOUT_MS)]) });
			if (!res.ok) throw new AoError("DEVICE_CATALOG_UNAVAILABLE", `device catalog: HTTP ${res.status}`);
			return chromeFromCatalog(await res.json(), deviceId) ?? null;
		},
		// Not retried at once: the stream waits for the first answer.
		retry: false,
		refetchInterval: (q) => (q.state.status === "error" ? Math.min(CATALOG_RETRY_MS * 2 ** Math.max(q.state.errorUpdateCount - 1, 0), CATALOG_RETRY_MAX_MS) : false),
		staleTime: Infinity,
	});
	if (!enabled) return null;
	// Once a lookup has failed, the drawn frame stays until one answers, also while a
	// retry is under way (which TanStack shows as pending again); null ("no art") is an answer.
	return query.data === undefined && query.errorUpdateCount > 0 ? null : query.data;
}
