import { useEffect, useState } from "react";
import { loadingDelayMs } from "../lib/loading-delay";

/**
 * True once `loading` has lasted long enough to be worth showing. Something
 * already loading when it mounts shows at once: nobody just clicked it.
 */
export function useDelayedLoading(loading: boolean): boolean {
	const [elapsed, setElapsed] = useState(loading);
	useEffect(() => {
		if (!loading) {
			setElapsed(false);
			return;
		}
		const timer = setTimeout(() => setElapsed(true), loadingDelayMs());
		return () => clearTimeout(timer);
	}, [loading]);
	return loading && (elapsed || loadingDelayMs() === 0);
}
