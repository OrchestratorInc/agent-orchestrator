import { createFileRoute, redirect } from "@tanstack/react-router";
import { lazy, Suspense } from "react";
import { IS_DEV } from "../lib/is-dev";

// Tested here, not through IS_DEV: only a literal flag at the import keeps the page out of production bundles.
const WrappedView = import.meta.env.DEV ? lazy(() => import("../components/wrapped/WrappedView")) : () => null;

export const Route = createFileRoute("/_shell/wrapped")({
	beforeLoad: () => {
		if (!IS_DEV) throw redirect({ to: "/" });
	},
	component: WrappedRoute,
});

function WrappedRoute() {
	return (
		<Suspense fallback={null}>
			<WrappedView />
		</Suspense>
	);
}
