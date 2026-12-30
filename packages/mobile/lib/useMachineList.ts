import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Alert } from "react-native";
import { forgetEmulatedMachine, isEmulatedHost } from "./emulatedMachines";
import { forgetEnvironmentMachine } from "./environmentActions";
import { environmentStatus, FORGET_MACHINE_MESSAGE } from "./environmentView";
import { haptics } from "./haptics";
import { activeHost, loadHosts, type Host } from "./hosts";
import { machineSymbolNames } from "./machineAppearance";
import { saveMachineOrder, useMachineOrder } from "./machineOrder";
import type { AppSymbolName } from "./symbols";
import { useApp } from "./store";
import { sortWorkerEnvironments } from "./worker-controls";

export type ListedMachine = {
	id: string;
	name: string;
	icon: AppSymbolName;
	status: string;
	offline: boolean;
	canForget: boolean;
};

export type MachineListProps = {
	machines: readonly ListedMachine[];
	onReorder: (ids: string[]) => void;
	/** Resolves to whether the machine was forgotten. */
	onForget: (machine: ListedMachine) => Promise<boolean>;
	header?: ReactNode;
};

export function useMachineList(notify: (text: string) => void): MachineListProps {
	const { hostStates, cloud, reloadConfig, reloadHostMetadata } = useApp();
	const [defaultId, setDefaultId] = useState<string | null>(null);
	const machineIds = hostStates.map((host) => host.hostId).join("\n");
	useEffect(() => {
		let current = true;
		void activeHost().then((host) => { if (current) setDefaultId(host?.id ?? null); }).catch(() => {});
		return () => { current = false; };
	}, [machineIds]);

	const key = JSON.stringify([...hostStates, ...(cloud ? [cloud] : [])].map((host) => {
		const cloudHost = !("reach" in host);
		const status = cloudHost ? { kind: "connected", label: "Signed in" } : environmentStatus(host);
		return {
			id: host.hostId,
			name: host.name,
			icon: machineSymbolNames[host.appearance.symbol],
			status: host.hostId === defaultId && hostStates.length > 1 ? `${status.label} · Default` : status.label,
			offline: status.kind === "offline",
			canForget: !cloudHost,
		} satisfies ListedMachine;
	}));
	// hostStates is a new array on every poll; a new list under a finger would restart the drag.
	const sorted = useMemo(() => sortWorkerEnvironments(JSON.parse(key) as ListedMachine[]), [key]);
	const machines = useMachineOrder(sorted);

	const forget = useCallback(async (machine: ListedMachine, saved: Promise<Host[]>): Promise<boolean> => {
		if (isEmulatedHost(machine.id)) {
			forgetEmulatedMachine(machine.id);
			return true;
		}
		try {
			const host = (await saved).find((candidate) => candidate.id === machine.id);
			if (!host) return false;
			const result = await forgetEnvironmentMachine(host, defaultId);
			haptics.success();
			notify(result.notice);
			void reloadHostMetadata().catch(() => {});
			if (result.wasDefault) void reloadConfig().catch(() => {});
			return true;
		} catch (error) {
			haptics.error();
			Alert.alert("Couldn't forget machine", error instanceof Error ? error.message : "Try again.");
			return false;
		}
	}, [defaultId, notify, reloadConfig, reloadHostMetadata]);

	const onForget = useCallback((machine: ListedMachine) => new Promise<boolean>((resolve) => {
		haptics.warning();
		// Read before asking: a machine saved without an id can adopt one while the question is up.
		const saved = loadHosts();
		saved.catch(() => {});
		Alert.alert(`Forget ${machine.name}?`, FORGET_MACHINE_MESSAGE, [
			{ text: "Cancel", style: "cancel", onPress: () => resolve(false) },
			{ text: "Forget", style: "destructive", onPress: () => void forget(machine, saved).then(resolve) },
		], { cancelable: true, onDismiss: () => resolve(false) });
	}), [forget]);

	return { machines, onReorder: saveMachineOrder, onForget };
}
