import { MutationCache, QueryCache, QueryClient } from "@tanstack/react-query";
import { patchMutationObserverForActivity } from "./mutation-observer-activity-fix";
import { captureRendererException } from "./telemetry";
import { queryKeyHash } from "../../shared/sentry-config";

patchMutationObserverForActivity();

export const queryClient = new QueryClient({
	queryCache: new QueryCache({ onError: (error, { queryKey: [root] }) => { void captureRendererException(error, { operation: "query", ...(typeof root === "string" ? { query_key_hash: queryKeyHash(root) } : {}) }); } }),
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
