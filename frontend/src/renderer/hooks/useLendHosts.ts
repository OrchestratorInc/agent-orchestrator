import { useCallback, useEffect, useState } from "react";
import type { RemoteHostView } from "../../main/remotes-ipc";
import { aoBridge } from "../lib/bridge";
import { listRemoteHosts } from "../lib/remote-host-list";

export function useLendHosts(enabled = true): { hosts: RemoteHostView[]; reload: () => void } {
	const [hosts, setHosts] = useState<RemoteHostView[]>([]);
	const [version, setVersion] = useState(0);
	const reload = useCallback(() => setVersion((current) => current + 1), []);
	useEffect(() => (enabled ? aoBridge.remotes.onLendChanged(reload) : undefined), [enabled, reload]);
	useEffect(() => {
		if (!enabled) return;
		let live = true;
		listRemoteHosts().then((next) => { if (live) setHosts(next); }, () => undefined);
		return () => { live = false; };
	}, [enabled, version]);
	return { hosts, reload };
}
