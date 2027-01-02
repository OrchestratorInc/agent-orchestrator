import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { AoError } from "../../shared/telemetry/ao-error";
import type { ServerConfig } from "./config";
import { haptics } from "./haptics";
import { getStayAwake, setStayAwake, stayAwakeError, type StayAwake } from "./stayAwake";
import { useForeground } from "./useForeground";

const queues = new Map<string, { latest: number; saves: Promise<void> }>();

function queueFor(hostId = "") {
	let queue = queues.get(hostId);
	if (!queue) queues.set(hostId, queue = { latest: 0, saves: Promise.resolve() });
	return queue;
}

export function useStayAwake(cfg: ServerConfig | null, notify: (text: string) => void) {
	const [state, setState] = useState<StayAwake | null>(null);
	const foreground = useForeground();
	const connected = cfg !== null;
	const hostId = cfg?.hostId;
	const queue = queueFor(hostId);
	const cfgRef = useRef(cfg);
	cfgRef.current = cfg;
	const saved = useRef<StayAwake | null>(null);
	const mounted = useRef(true);
	useEffect(() => {
		mounted.current = true;
		return () => { mounted.current = false; };
	}, []);

	useFocusEffect(useCallback(() => {
		const target = cfgRef.current;
		if (!connected || !foreground || !target) return;
		let live = true;
		const run = queue.latest;
		queue.saves.then(() => getStayAwake(target)).then((next) => {
			if (!live || run !== queue.latest) return;
			saved.current = next;
			setState(next);
		}).catch(() => {});
		return () => { live = false; };
	}, [connected, foreground, queue]));

	const toggle = useCallback((on: boolean) => {
		if (!cfgRef.current) return;
		haptics.select();
		const run = ++queue.latest;
		setState((current) => current && { on, needsLidOpen: false });
		queue.saves = queue.saves.then(async () => {
			if (run !== queue.latest) return;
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
			if (mounted.current && run === queue.latest) setState(saved.current);
		});
	}, [notify, queue]);

	return { state, toggle };
}
