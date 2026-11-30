import { useEffect, useRef, useState } from "react";
import type { ServerConfig } from "../config";
import { createReadMemo } from "../reuseOnReturn";
import { getForkOptions, type ForkOptions } from "./api";

/**
 * Whether the chat can be forked, read again when its turns move on. A
 * connection that only came back (an app switch) keeps what was read a moment
 * ago instead of reading it again (see reuseOnReturn.ts).
 */
export function useForkOptions(config: ServerConfig | null, sessionId: string, turnCount: number, latestState: string | undefined): ForkOptions | null {
	const [options, setOptions] = useState<ForkOptions | null>(null);
	const [read] = useState(() => createReadMemo());
	// Keyed on the connection, not the config object, which can be rebuilt on
	// a render without anything changing; refetching then would never settle.
	const configRef = useRef(config);
	configRef.current = config;
	const connection = config ? `${config.secure ? "https" : "http"}://${config.host}:${config.httpPort}` : "";
	useEffect(() => {
		const cfg = configRef.current;
		if (!cfg) return;
		const key = `${cfg.hostId || connection}|${sessionId}|${turnCount}|${latestState ?? ""}`;
		if (read.fresh(key)) return;
		let live = true;
		getForkOptions(cfg, sessionId)
			.then((found) => { if (!live) return; read.mark(key); setOptions(found); })
			.catch(() => { if (live) setOptions(null); });
		return () => { live = false; };
	}, [connection, latestState, read, sessionId, turnCount]);
	return options;
}
