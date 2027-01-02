import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { fetchDevices, mobileDevicesQueryKey } from "../components/settings/MobileDevicesSection";
import { fetchPairingCode, mobilePairingCodeQueryKey, PAIRING_CODE_REFRESH_MS } from "../lib/mobile-pairing-code";

export function usePairingCode(active: boolean, status: { enabled: boolean; password: string } | undefined) {
	const queryClient = useQueryClient();
	const devices = useQuery({ queryKey: mobileDevicesQueryKey, queryFn: fetchDevices, enabled: active && status?.enabled === true, refetchInterval: 3_000 });
	// The QR carries this one-time code, not the password. Settings prefetches it for the first paint.
	const pairing = useQuery({
		queryKey: mobilePairingCodeQueryKey,
		queryFn: fetchPairingCode,
		enabled: active && status?.enabled === true,
		refetchInterval: PAIRING_CODE_REFRESH_MS,
		refetchIntervalInBackground: true,
		staleTime: PAIRING_CODE_REFRESH_MS,
	});
	// A hidden window or a sleeping Mac can outlive a code, so its expiry is checked every 30 seconds.
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!active) return;
		const timer = setInterval(() => setNow(Date.now()), 30_000);
		return () => {
			clearInterval(timer);
			queryClient.removeQueries({ queryKey: mobilePairingCodeQueryKey });
		};
	}, [active, queryClient]);
	const codeExpired = pairing.data !== undefined && now >= pairing.data.expiresAt;
	useEffect(() => {
		if (codeExpired) void queryClient.invalidateQueries({ queryKey: mobilePairingCodeQueryKey });
	}, [codeExpired, queryClient]);
	const pairingCode = pairing.data && !codeExpired ? pairing.data.code : "";
	// A code is spent when a device pairs, and a new password drops unused
	// codes: either change fetches the next one.
	const codeSpentBy = devices.data === undefined || !status ? null : `${status.password}|${devices.data.map((device) => device.id).sort().join(",")}`;
	const lastCodeSpentBy = useRef<string | null>(null);
	useEffect(() => {
		if (codeSpentBy === null) return;
		if (lastCodeSpentBy.current !== null && lastCodeSpentBy.current !== codeSpentBy) {
			// Reset, not invalidated: the spent code must not stay on screen while, or if, its replacement fails.
			void queryClient.resetQueries({ queryKey: mobilePairingCodeQueryKey });
		}
		lastCodeSpentBy.current = codeSpentBy;
	}, [codeSpentBy, queryClient]);
	return { pairing, pairingCode };
}
