import { useCallback, useEffect, useRef, useState } from "react";

const STOP_RETRY_AFTER_MS = 10_000;

export function useStopTurn(activeKey: string | undefined) {
	const requestedRef = useRef<{ key: string } | undefined>(undefined);
	const [requested, setRequested] = useState<{ key: string }>();
	const release = useCallback((request: { key: string }) => {
		if (requestedRef.current !== request) return;
		requestedRef.current = undefined;
		setRequested(undefined);
	}, []);
	useEffect(() => {
		if (!requested) return;
		const timer = setTimeout(() => release(requested), STOP_RETRY_AFTER_MS);
		return () => clearTimeout(timer);
	}, [release, requested]);
	const stopTurn = useCallback((stop: () => Promise<boolean>) => {
		const request = activeKey ? { key: activeKey } : undefined;
		if (request) {
			if (requestedRef.current?.key === activeKey) return;
			requestedRef.current = request;
			setRequested(request);
		}
		void stop().then((stopped) => stopped, () => false).then((stopped) => {
			if (request && !stopped) release(request);
		});
	}, [activeKey, release]);
	return { stopTurn, stoppingTurn: activeKey !== undefined && requested?.key === activeKey };
}
