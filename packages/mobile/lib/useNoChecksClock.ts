import { useEffect, useState } from "react";
import { noChecksSettlesAt, type PRFacts } from "../../shared/pr/pr-readiness";

/**
 * The time the PR page reads a PR at, moved on once when a PR nothing checks
 * has been still long enough to merge without checks, so its merge opens
 * without a refresh. Desktop's usePRNoChecksClock.
 */
export function useNoChecksClock(pr: PRFacts | undefined): number {
	const settlesAt = pr ? noChecksSettlesAt(pr) : undefined;
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const current = Date.now();
		setNow(current);
		if (settlesAt === undefined || settlesAt <= current) return;
		const timer = setTimeout(() => setNow(Date.now()), settlesAt - current);
		return () => clearTimeout(timer);
	}, [settlesAt]);
	return now;
}
