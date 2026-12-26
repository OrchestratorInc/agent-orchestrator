import AsyncStorage from "@react-native-async-storage/async-storage";
import { useEffect, useSyncExternalStore } from "react";
import type { MachineSymbol } from "./machineAppearance";
import type { MachineReach } from "./machineConnection";
import type { HostSnapshot } from "./otherHosts";

// Development builds only: fake machines added to the fleet the UI reads, so
// the machine chips and Settings' machine list can be checked with a crowd of
// machines without pairing any. Nothing is paired, saved as a machine or sent
// anywhere; a release build never shows the switch or the machines.

const STORAGE_KEY = "ao.dev.emulateMachines";
// Read this way so a test environment without the global still loads the module.
const DEV = typeof __DEV__ !== "undefined" && __DEV__;
const ID_PREFIX = "emulated-";

// Two of them are retrying, as an offline machine does every few seconds.
const FAKES: { name: string; symbol: MachineSymbol; retrying: boolean }[] = [
	{ name: "Studio Workstation", symbol: "mac-studio", retrying: false },
	{ name: "build-server-01", symbol: "server", retrying: true },
	{ name: "Gaming PC", symbol: "desktop", retrying: false },
	{ name: "cloud-vm-eu", symbol: "cloud", retrying: false },
	{ name: "Mini Lab", symbol: "mac-mini", retrying: true },
];

// Always offline: a fake that read as open could become the board's live
// machine or a New task target, with no config behind it, and one never
// reached yet would hold the board on its spinner.
const EMULATED_SNAPSHOTS: readonly HostSnapshot[] = FAKES.map((fake, index) => ({
	hostId: `${ID_PREFIX}${index + 1}`,
	name: fake.name,
	appearance: { symbol: fake.symbol },
	endpoints: [],
	config: null,
	reach: { phase: "offline", attempting: fake.retrying } satisfies MachineReach,
	connection: "closed",
	loading: false,
	error: null,
	errorStatus: null,
	projects: [],
	projectsKnown: false,
	sessions: [],
	archive: null,
	orchestrators: [],
	orchestratorId: null,
	stats: {},
	notificationsUnread: 0,
	lastSyncAt: 0,
}));

const NONE: readonly HostSnapshot[] = [];
let shown = EMULATED_SNAPSHOTS;

export function emulatedHostSnapshots(): readonly HostSnapshot[] {
	return shown;
}

/** The fake machines' snapshots, none while the switch is off: the same array until one is forgotten, so adding them never busts a memo. */
export function useEmulatedHostSnapshots(): readonly HostSnapshot[] {
	const enabled = useEmulatedMachines();
	const snapshots = useSyncExternalStore(subscribe, emulatedHostSnapshots, () => NONE);
	return enabled ? snapshots : NONE;
}

/** Hides one until the switch is turned on again, so forgetting can be tried without a real machine. */
export function forgetEmulatedMachine(hostId: string): void {
	shown = shown.filter((host) => host.hostId !== hostId);
	publish(enabled);
}

export function isEmulatedHost(hostId: string): boolean {
	return hostId.startsWith(ID_PREFIX);
}

let enabled = false;
let loaded = false;
const listeners = new Set<() => void>();

function publish(next: boolean) {
	enabled = next;
	for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
	listeners.add(listener);
	return () => { listeners.delete(listener); };
}

/** Kept across reloads, so a dev session doesn't have to switch it back on each time. */
export function setEmulatedMachines(next: boolean): void {
	if (!DEV) return;
	if (next) shown = EMULATED_SNAPSHOTS;
	publish(next);
	void AsyncStorage.setItem(STORAGE_KEY, next ? "1" : "0").catch(() => {});
}

/** Whether the fake machines are shown. Always false in a release build. */
export function useEmulatedMachines(): boolean {
	const value = useSyncExternalStore(subscribe, () => enabled, () => false);
	useEffect(() => {
		if (!DEV || loaded) return;
		loaded = true;
		void AsyncStorage.getItem(STORAGE_KEY).then((stored) => { if (stored === "1") publish(true); }).catch(() => {});
	}, []);
	return DEV && value;
}
