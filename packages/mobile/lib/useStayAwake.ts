import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { AoError } from "../../shared/telemetry/ao-error";
import type { ServerConfig } from "./config";
import { haptics } from "./haptics";
import { getStayAwake, setStayAwake, stayAwakeError, type StayAwake } from "./stayAwake";
import { useForeground } from "./useForeground";

export function useStayAwake(cfg: ServerConfig | null, notify: (text: string) => void) {
	const [state, setState] = useState<StayAwake | null>(null);
	const foreground = useForeground();
	const connected = cfg !== null;
	const hostId = cfg?.hostId;
	const cfgRef = useRef(cfg);
	cfgRef.current = cfg;
	const latest = useRef(0);
	const saved = useRef<StayAwake | null>(null);
	const saves = useRef(Promise.resolve());
	const mounted = useRef(true);
	useEffect(() => {
		mounted.current = true;
		return () => { mounted.current = false; };
	}, []);

	useFocusEffect(useCallback(() => {
		const target = cfgRef.current;
		if (!connected || !foreground || !target) return;
		let live = true;
		const run = latest.current;
		saves.current.then(() => getStayAwake(target)).then((next) => {
			if (!live || run !== latest.current) return;
			saved.current = next;
			setState(next);
		}).catch(() => {});
		return () => { live = false; };
	// eslint-disable-next-line react-hooks/exhaustive-deps -- hostId: another machine is another switch
	}, [connected, foreground, hostId]));

	const toggle = useCallback((on: boolean) => {
		if (!cfgRef.current) return;
		haptics.select();
		const run = ++latest.current;
		setState((current) => current && { on, needsLidOpen: false });
		saves.current = saves.current.then(async () => {
			if (run !== latest.current) return;
			const target = cfgRef.current;
			try {
				if (!target) throw new AoError("STAY_AWAKE_NO_CONNECTION", "No connection to this machine");
				saved.current = await setStayAwake(target, on);
			} catch (error) {
				if (mounted.current) {
					haptics.error();
					notify(stayAwakeError(error));
				}
			}
			if (mounted.current && run === latest.current) setState(saved.current);
		});
	}, [notify]);

	return { state, toggle };
}
