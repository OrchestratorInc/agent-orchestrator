import { aoBridge } from "../../lib/bridge";

export function prefetchWrapped(): void {
	void import("./WrappedView");
	aoBridge.wrapped.prefetch();
}
