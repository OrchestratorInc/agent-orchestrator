import { MutationCache, QueryCache, QueryClient } from "@tanstack/react-query";
import { patchMutationObserverForActivity } from "./mutation-observer-activity-fix";
import { captureRendererException } from "./telemetry";
import { SAFE_QUERY_KEY } from "../../shared/sentry-config";

// The key's first part names the query ("session", "github-status"); a
// failure TanStack Query raises itself, such as a missing queryFn, has no
// other sign of which query failed.
function queryKeyRoot(queryKey: readonly unknown[]): { query_key: string } | object {
	const root = queryKey[0];
	return typeof root === "string" && SAFE_QUERY_KEY.test(root) ? { query_key: root } : {};
}

patchMutationObserverForActivity();

export const queryClient = new QueryClient({
	queryCache: new QueryCache({ onError: (error, query) => { void captureRendererException(error, { operation: "query", ...queryKeyRoot(query.queryKey) }); } }),
	mutationCache: new MutationCache({ onError: (error) => { void captureRendererException(error, { operation: "mutation" }); } }),
	defaultOptions: {
		queries: {
			staleTime: 10_000,
			refetchOnWindowFocus: false,
			// AO talks to a localhost daemon, so its queries must run regardless of
			// the browser's online flag. React Query's default (networkMode
			// "online") pauses every query when navigator.onLine is false, which on
			// a flaky internet connection strands even local reads (e.g. settings,
			// which gates the cloud sign-in UI) in a perpetual loading state.
			networkMode: "always",
		},
		mutations: {
			networkMode: "always",
		},
	},
});
