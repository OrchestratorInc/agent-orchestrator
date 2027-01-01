import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { aoBridge } from "../lib/bridge";
import { computerUseRemoteQueryKey, fetchComputerUseRemote, REMOTE_ACTIVITY_POLL_MS } from "../lib/computer-use-remote";
import { useUiStore } from "../stores/ui-store";
import { useLendHosts } from "./useLendHosts";

const NOTIFICATION_PREFIX = "computer-use-remote:";
const IDLE_POLL_MS = 60_000;

/**
 * Tells the person at this computer when another computer's agent starts
 * using it: one OS notification per run of calls (the daemon starts a new run
 * after two quiet minutes), shown even while Orchestrator has focus. Clicking it opens Settings > Computer use agents,
 * where that computer's row turns it off. Polls fast only while other
 * computers may use this one.
 */
export function useRemoteComputerUseAlerts(): void {
	const { t } = useTranslation();
	const openGlobalSettings = useUiStore((state) => state.openGlobalSettings);
	const { hosts } = useLendHosts();
	const lending = hosts.some((host) => host.lend?.screen);
	const remote = useQuery({
		queryKey: computerUseRemoteQueryKey,
		queryFn: fetchComputerUseRemote,
		refetchInterval: (query) => (lending || query.state.data?.devices?.some((device) => device.on) ? REMOTE_ACTIVITY_POLL_MS : IDLE_POLL_MS),
		// The OS notification matters most while Orchestrator's window is hidden.
		refetchIntervalInBackground: true,
		retry: false,
	});
	const announced = useRef(new Set<string>());
	const showing = useRef(new Set<string>());
	const activity = remote.data?.activity;

	useEffect(() => {
		for (const run of activity ?? []) {
			const id = `${NOTIFICATION_PREFIX}${run.caller}:${run.started}`;
			if (announced.current.has(id) || showing.current.has(id)) continue;
			showing.current.add(id);
			const name = run.name || hosts.find((host) => run.caller === `lend:${host.hostId}`)?.label || t("settings.computerUse.anotherComputer");
			// A run counts as announced only once its notification was shown, so
			// one that failed is tried again on the next poll.
			aoBridge.notifications.show({
				id,
				title: t("settings.computerUse.remoteActive", { name }),
				body: t("settings.computerUse.remoteActiveBody", { name }),
				type: "computer_use_remote",
			}).then(() => {
				announced.current.add(id);
				if (announced.current.size > 64) announced.current.delete(announced.current.values().next().value!);
			}, () => undefined).finally(() => showing.current.delete(id));
		}
	}, [activity, hosts, t]);

	// While other computers may use this one, keep polling at pace with the
	// window hidden: that is when the person at this computer most needs the alert.
	const sharing = lending || Boolean(remote.data?.devices?.some((device) => device.on));
	useEffect(() => {
		if (!sharing) return;
		void aoBridge.notifications.keepAlertingInBackground(true);
		return () => void aoBridge.notifications.keepAlertingInBackground(false);
	}, [sharing]);

	useEffect(() => aoBridge.notifications.onClick((id) => {
		if (id.startsWith(NOTIFICATION_PREFIX)) openGlobalSettings("computerUse");
	}), [openGlobalSettings]);
}
