import { createHashHistory, createRouter, ErrorComponent, useRouterState } from "@tanstack/react-router";
import type { ErrorComponentProps } from "@tanstack/react-router";
import type { QueryClient } from "@tanstack/react-query";
import { DaemonStartupLoader } from "./components/DaemonStartupLoader";
import { setPendingInputReveal } from "./lib/navigate-to-session";
import { dismissHoverCards } from "./components/ui/hover-card";
import { routeTree } from "./routeTree.gen";
import { reportRouteError, isRouteCancellation } from "./components/RouteErrorCapture";
import { trackRecentPlaces } from "./lib/recent-places";
import { useUiStore } from "./stores/ui-store";

export function AppPendingFallback() {
	const isInitialLoad = useRouterState({ select: (state) => state.resolvedLocation === undefined });
	const firstRunLaunch = useUiStore((state) => state.firstRunLaunch);
	if (!isInitialLoad) return null;
	// A first run opens on the onboarding, not the startup screen: until the
	// shell mounts it, paint only its background (the same class, so a
	// translucent window gets the same tint).
	if (firstRunLaunch) return <div aria-hidden="true" className="first-run-onboarding fixed inset-0 bg-background" />;
	return <DaemonStartupLoader />;
}

// A query cancelled by navigation/teardown loses its race against unmount and
// lands in the router boundary; rendering the stock crash screen for it would
// blank the whole window over a benign cancellation. Render nothing instead —
// the boundary's resetKey clears the error state on the next navigation.
export function RouteErrorFallback({ error }: ErrorComponentProps) {
	if (isRouteCancellation(error)) {
		return null;
	}
	return <ErrorComponent error={error} />;
}

// Hash history is required for Electron's file:// renderer origin — browser
// history would break on hard reload since there is no server to serve paths.
export function createAppRouter(queryClient: QueryClient) {
	const router = createRouter({
		history: createHashHistory(),
		routeTree,
		context: { queryClient },
		defaultOnCatch: reportRouteError,
		defaultPreload: "intent",
		// Parent route loaders probe the daemon before ShellLayout can mount.
		// Render the same viewport-wide startup screen during that gap so the
		// native window never exposes an empty frame before its shell appears.
		// Once a location has resolved, later route loads must not bring startup
		// branding back over an already-running app.
		defaultPendingComponent: AppPendingFallback,
		defaultPendingMs: 0,
		// A cancelled query losing the teardown race must not blank the window.
		defaultErrorComponent: RouteErrorFallback,
		// The router's default keeps a shown pending component up for at least
		// 500ms. With pendingMs 0 it always shows, so every launch and reload
		// held the startup screen for half a second after the data had arrived.
		defaultPendingMinMs: 0,
		// Always re-run loaders when a route is preloaded or visited so React
		// Query's cache is the single source of truth for staleness.
		defaultPreloadStaleTime: 0,
		scrollRestoration: true,
	});
	trackRecentPlaces(router.history);
	router.history.subscribe(({ action, location }) => {
		setPendingInputReveal(action.type === "PUSH" ? location.state.inputNotification?.nonce : undefined);
	});
	// A hover card describes something on the page being left. A chat kept alive
	// for switching back stays mounted, so its cards would otherwise stay up.
	router.subscribe("onBeforeNavigate", ({ pathChanged }) => {
		if (pathChanged) dismissHoverCards();
	});
	return router;
}
