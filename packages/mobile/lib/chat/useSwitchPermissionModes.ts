import { useEffect, useState } from "react";
import { getChatPermissionModes } from "../api";
import type { ServerConfig } from "../config";
import type { ApprovalMode } from "./types";

/** How often, and how many times, to ask again for an agent the machine has not checked yet. */
const RETRY_MS = 3_000;
const RETRIES = 10;

/**
 * The permission modes the agent picked for a switch runs in (desktop's
 * useChatPermissionModes): the permission picker lists that agent's modes
 * while the switch is pending, and leaves out none but marks the ones it
 * cannot run. Undefined until read, or with no switch pending. An agent whose
 * readiness check had not finished (just after the machine started) is asked
 * for again for about half a minute.
 */
export function useSwitchPermissionModes(cfg: ServerConfig | null | undefined, harness: string | undefined): ApprovalMode[] | undefined {
	const [read, setRead] = useState<{ harness: string; modes: ApprovalMode[] }>();
	useEffect(() => {
		if (!cfg || !harness) return;
		let cancelled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const ask = (left: number) => {
			void getChatPermissionModes(cfg, [harness]).then((modes) => {
				if (cancelled) return;
				const listed = modes.get(harness);
				if (listed) setRead({ harness, modes: listed });
				else if (left > 0) timer = setTimeout(() => ask(left - 1), RETRY_MS);
			}, () => {
				if (!cancelled && left > 0) timer = setTimeout(() => ask(left - 1), RETRY_MS);
			});
		};
		ask(RETRIES);
		return () => { cancelled = true; clearTimeout(timer); };
	}, [cfg, harness]);
	return read && read.harness === harness ? read.modes : undefined;
}
