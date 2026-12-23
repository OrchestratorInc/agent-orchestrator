import { useEffect, useState } from "react";
import { getDeviceSupport, getSessionDevice, type SessionDeviceLease } from "./api";
import type { ServerConfig } from "./config";
import { deviceSupportOn, rememberLease, rememberedLease, startSessionDevicePoll } from "./sessionDevicePoll";
import { useForeground } from "./useForeground";

/**
 * Whether a session holds a device, polled so an agent's `ao device open`
 * shows up: only while device support is on and the app is in front (see
 * startSessionDevicePoll). Reopening a session shows the device it last held
 * at once, while the first read confirms it. Not `enabled` (the screen is
 * covered) pauses the poll and keeps the lease shown.
 */
export function useSessionDevice(config: ServerConfig | null | undefined, sessionId: string, enabled = true): SessionDeviceLease | null {
	const key = config && sessionId ? `${config.hostId ?? `${config.host}:${config.httpPort}`}\n${sessionId}` : "";
	const [lease, setLease] = useState<SessionDeviceLease | null>(() => (key ? rememberedLease<SessionDeviceLease>(key) : null));
	const foreground = useForeground();
	// Only another session reloads the remembered lease; pausing keeps the current one.
	useEffect(() => {
		setLease(key ? rememberedLease<SessionDeviceLease>(key) : null);
	}, [key]);
	useEffect(() => {
		if (!config || !key || !foreground || !enabled) return;
		const controller = new AbortController();
		const stop = startSessionDevicePoll(
			{
				supportOn: () => getDeviceSupport(config, { signal: controller.signal }).then(deviceSupportOn),
				lease: () => getSessionDevice(config, sessionId, { signal: controller.signal }),
			},
			(next) => {
				rememberLease(key, next);
				setLease(next);
			},
		);
		return () => { controller.abort(); stop(); };
	}, [config, enabled, foreground, key, sessionId]);
	return lease;
}
