import { createFileRoute } from "@tanstack/react-router";
import { lazy, Suspense } from "react";

// Lazy, so the page's 3D scenes load only when someone opens it.
const WrappedView = lazy(() => import("../components/wrapped/WrappedView"));

export const Route = createFileRoute("/_shell/wrapped")({ component: WrappedRoute });

function WrappedRoute() {
	return (
		<Suspense fallback={null}>
			<WrappedView />
		</Suspense>
	);
}
