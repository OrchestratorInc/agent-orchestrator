import { useQuery } from "@tanstack/react-query";
import { chromeFromCatalog, deviceChromeRoutes, type DeviceChrome } from "../lib/device-chrome";

/** How long the stream waits for the frame before starting inside the drawn one. */
const CATALOG_TIMEOUT_MS = 3_000;

/**
 * Xcode's frames for a session's simulator: undefined while asked for, null
 * when there are none (not a simulator, no art for its model, the hub did not
 * answer), in which case the drawn frame is used. Not asked for while the
 * device sleeps: the daemon turns away a sleeping lease's hub requests, and
 * that refusal must not be kept as "no art" once it wakes.
 */
export function useDeviceChrome(hubUrl: string, sessionId: string, deviceId: string, enabled: boolean, asleep = false): DeviceChrome[] | null | undefined {
	const query = useQuery({
		enabled: enabled && !asleep,
		gcTime: Infinity,
		queryKey: ["device-chrome", sessionId, deviceId],
		queryFn: async ({ signal }) => {
			try {
				const res = await fetch(deviceChromeRoutes(hubUrl).catalog, { signal: AbortSignal.any([signal, AbortSignal.timeout(CATALOG_TIMEOUT_MS)]) });
				return res.ok ? (chromeFromCatalog(await res.json(), deviceId) ?? null) : null;
			} catch (error) {
				// Cancelled by the query itself (unmounted): not an answer to keep.
				if (signal.aborted) throw error;
				return null;
			}
		},
		retry: false,
		staleTime: Infinity,
	});
	if (!enabled) return null;
	return query.data;
}
