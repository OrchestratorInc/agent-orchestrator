import { useEffect, useState } from "react";
import { loadingDelayMs } from "../lib/loading-delay";

export function useDelayedLoading(loading: boolean, hasRestingLabel: boolean): boolean {
	const [elapsed, setElapsed] = useState(loading && !hasRestingLabel);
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
