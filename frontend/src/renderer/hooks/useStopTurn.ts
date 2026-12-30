import { useCallback, useEffect, useRef, useState } from "react";

const STOP_RETRY_AFTER_MS = 10_000;

export function useStopTurn(activeKey: string | undefined) {
	const requestedRef = useRef<string | undefined>(undefined);
	const [requestedKey, setRequestedKey] = useState<string>();
	const release = useCallback((key: string) => {
		if (requestedRef.current !== key) return;
		requestedRef.current = undefined;
		setRequestedKey(undefined);
	}, []);
	useEffect(() => {
		if (!requestedKey) return;
		const timer = setTimeout(() => release(requestedKey), STOP_RETRY_AFTER_MS);
		return () => clearTimeout(timer);
	}, [release, requestedKey]);
	const stopTurn = useCallback((stop: () => Promise<boolean>) => {
		if (activeKey) {
			if (requestedRef.current === activeKey) return;
			requestedRef.current = activeKey;
			setRequestedKey(activeKey);
		}
		void stop().then((stopped) => stopped, () => false).then((stopped) => {
			if (activeKey && !stopped) release(activeKey);
		});
	}, [activeKey, release]);
	return { stopTurn, stoppingTurn: activeKey !== undefined && requestedKey === activeKey };
}
