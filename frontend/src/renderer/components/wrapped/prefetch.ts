import { aoBridge } from "../../lib/bridge";

export function prefetchWrapped(): void {
	if (import.meta.env.DEV) {
		void import("./WrappedView");
		aoBridge.wrapped.prefetch();
	}
}
