import { useEffect, useState } from "react";
import { ApiError, getComputerUseTimeline } from "./api";
import type { ConversationTurn } from "./chat/types";
import { machineIdentity, type ServerConfig } from "./config";
import { shouldKeepPolling } from "./connectionError";
import { startSerialPoll } from "./session/serialPoll";

/** Computer use has no device lease. Show its shortcut only for steps from
 * the running turn. Earlier steps remain accessible through the menu. */
export function useComputerUseActivity(config: ServerConfig | null | undefined, id: string, visible: boolean, runningTurn: ConversationTurn | undefined) {
	const start = Date.parse(runningTurn?.startedAt || runningTurn?.requestedAt || "");
	const key = config && id && runningTurn && Number.isFinite(start) ? `${machineIdentity(config)}\n${id}\n${runningTurn.id}` : "";
	const [found, setFound] = useState("");
	useEffect(() => {
		if (!visible || !config || !key || found === key) return;
		const controller = new AbortController();
		const read = async () => {
			try {
				const entries = await getComputerUseTimeline(config, id, controller.signal);
				if (!controller.signal.aborted && entries.some((entry) => Date.parse(entry.at) >= start)) setFound(key);
			} catch (cause) {
				// Older daemons keep the timeline loopback-only.
				if (cause instanceof ApiError && (cause.status === 404 || !shouldKeepPolling(cause.status))) stop();
			}
		};
		const stop = startSerialPoll(read, 8_000);
		return () => { controller.abort(); stop(); };
	}, [config, found, id, key, start, visible]);
	return Boolean(key && found === key);
}
