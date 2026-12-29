import { Stack, useFocusEffect, useLocalSearchParams, useNavigation, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert, StyleSheet, View } from "react-native";
import { backOr } from "../../../../lib/backNavigation";
import { forgetEnvironmentMachine } from "../../../../lib/environmentActions";
import { useExperiment } from "../../../../lib/experiments/store";
import { postEnvironmentNotice } from "../../../../lib/environmentNotice";
import { environmentStatus, FORGET_MACHINE_MESSAGE } from "../../../../lib/environmentView";
import { haptics } from "../../../../lib/haptics";
import { activeHost, followHostId, loadHosts, type Host } from "../../../../lib/hosts";
import { MachineDetail } from "../../../../lib/MachineDetail";
import { useOrchestratorMode } from "../../../../lib/orchestratorMode";
import { hostIdFromMachineRoute, machineRouteId, machineRouteParams } from "../../../../lib/machineRoute";
import { Spinner } from "../../../../lib/Spinner";
import { useApp } from "../../../../lib/store";
import { useTheme } from "../../../../lib/ThemeProvider";
import { ToastHost } from "../../../../lib/Toast";
import { EmptyState } from "../../../../lib/ui";
import { useMachineConnectionTest } from "../../../../lib/useMachineConnectionTest";
import { useToast } from "../../../../lib/useToast";

export { RouteErrorBoundary as ErrorBoundary } from "../../../../lib/RouteErrorBoundary";

/**
 * One paired machine: its status and routes, and everything done with it.
 * Settings only lists the machines; each row opens this page.
 */
export default function MachineDetailScreen() {
	const { id: segment, key } = useLocalSearchParams<{ id: string; key?: string }>();
	// A machine with no id yet is addressed by a stand-in (lib/machineRoute).
	const id = hostIdFromMachineRoute(segment);
	const router = useRouter();
	const navigation = useNavigation();
	const t = useTheme();
	const { hostStates, configForHost, switchHost, reloadConfig, reloadHostMetadata, phoneOffline } = useApp();
	const toast = useToast();
	const connectionTest = useMachineConnectionTest(toast.show);
	const [host, setHost] = useState<Host | null | undefined>(undefined);
	const [defaultHostId, setDefaultHostId] = useState<string | null>(null);
	const [switching, setSwitching] = useState(false);
	const [forgetting, setForgetting] = useState(false);
	const v2Enabled = useExperiment("orchestrator-v2");
	const v2 = useOrchestratorMode(id) === "v2" && v2Enabled;

	// The machines as the app knows them, keyed by id only, so a fleet poll
	// doesn't read storage again but a machine adopting an id does.
	const machineIds = hostStates.map((item) => item.hostId).join("\n");
	// The machine as last read. Read without an id, its unidentified key tells
	// it from another machine saved without one since.
	const heldRef = useRef<Host | null>(null);
	// Reads can overlap (a return to the page and a machine adopting its id):
	// only the latest started may set the page.
	const reloadRun = useRef(0);

	// Read again on every return, so a save from the editor shows at once, and
	// whenever the machines change. A machine with no id adopts one on its first
	// connect, maybe while this page is open: the page follows it to that id, or
	// Forget and Edit would act on an id no machine has any more.
	const reload = useCallback(async () => {
		const run = ++reloadRun.current;
		try {
			const [saved, selected] = await Promise.all([loadHosts(), activeHost()]);
			// An older list could name the machine by the id it had before.
			if (run !== reloadRun.current) return;
			const current = id === null ? null : followHostId(heldRef.current ?? { id, unidentifiedKey: key }, saved);
			if (current !== null && current !== id) router.setParams({ id: machineRouteId(current) });
			const found = saved.find((candidate) => candidate.id === current) ?? null;
			if (found) heldRef.current = found;
			setHost(found);
			setDefaultHostId(selected?.id ?? null);
		} catch {
			if (run === reloadRun.current) setHost((current) => current ?? null);
		}
	// eslint-disable-next-line react-hooks/exhaustive-deps -- machineIds is the trigger to read again
	}, [id, key, machineIds, router]);
	useFocusEffect(useCallback(() => { void reload(); }, [reload]));

	// A forget can't be called back, so the page stays until it lands: no swipe
	// back from it, nor from Settings around it.
	useEffect(() => {
		if (!forgetting) return;
		const held = [navigation, navigation.getParent()];
		for (const screen of held) screen?.setOptions({ gestureEnabled: false });
		return () => { for (const screen of held) screen?.setOptions({ gestureEnabled: true }); };
	}, [forgetting, navigation]);

	// The machine's id as last read: the route's may name it before it adopted one.
	const hostId = host?.id;
	const hostKey = host?.unidentifiedKey;
	const edit = useCallback(() => {
		if (hostId !== undefined) router.push({ pathname: "/settings/machine/[id]/edit", params: machineRouteParams({ id: hostId, unidentifiedKey: hostKey }) });
	}, [hostId, hostKey, router]);

	// Titled for the machine. Memoized on the name, so a fleet poll that
	// re-renders the page doesn't set the header's options again.
	const machineName = host?.name;
	const titleScreen = useMemo(
		() => machineName === undefined ? null : <Stack.Screen options={{ title: machineName }} />,
		[machineName],
	);

	if (host === undefined) {
		return <View style={[styles.screen, styles.center, { backgroundColor: t.bgBase }]}><Spinner size="large" accessibilityLabel="Loading machine" /></View>;
	}
	if (host === null) {
		return (
			<View style={[styles.screen, { backgroundColor: t.bgBase }]}>
				<EmptyState icon="disconnected" title="Machine not found" message="This machine is no longer paired with this phone." />
			</View>
		);
	}
	const machine = host;
	const snapshot = hostStates.find((item) => item.hostId === machine.id);
	const isDefault = machine.id === defaultHostId;

	async function makeDefault() {
		if (isDefault || switching || forgetting) return;
		haptics.select();
		setSwitching(true);
		try {
			await switchHost(machine.id);
			setDefaultHostId(machine.id);
		} catch {
			haptics.error();
			Alert.alert("Could not change default machine", "Try again.");
		} finally {
			setSwitching(false);
		}
	}

	function requestForget() {
		if (switching || forgetting) return;
		haptics.warning();
		Alert.alert(`Forget ${machine.name}?`, FORGET_MACHINE_MESSAGE, [
			{ text: "Cancel", style: "cancel" },
			{ text: "Forget", style: "destructive", onPress: () => void forget() },
		]);
	}

	async function forget() {
		setForgetting(true);
		try {
			const result = await forgetEnvironmentMachine(machine, defaultHostId);
			haptics.success();
			postEnvironmentNotice(result.notice);
			// Refresh fleet metadata for the other machines too, but never hold the
			// page behind another machine's connection.
			void reloadHostMetadata().catch(() => {});
			if (result.wasDefault) void reloadConfig().catch(() => {});
			// Left while it ran (Android's back still works): navigating now would
			// act on whatever is on top. The notice waits for the list instead.
			if (!navigation.isFocused()) return;
			// Back to Settings, which says what happened: the list under this page
			// (a page opened by a link has it too).
			backOr(router, "/settings");
		} catch (error) {
			haptics.error();
			Alert.alert("Couldn't forget machine", error instanceof Error ? error.message : "Try again.");
		} finally {
			setForgetting(false);
		}
	}

	return (
		<View style={[styles.screen, { backgroundColor: t.bgBase }]}>
			{titleScreen}
			<MachineDetail
				host={machine}
				activeConfig={snapshot?.config ?? configForHost(machine.id) ?? undefined}
				isDefault={isDefault}
				status={environmentStatus(snapshot)}
				switching={switching}
				forgetting={forgetting}
				testing={connectionTest.testing}
				canTest={!phoneOffline}
				onTest={() => void connectionTest.test({ hostId: machine.id, name: machine.name, isDefault })}
				onMakeDefault={() => void makeDefault()}
				onReconnect={() => router.push({ pathname: "/pair", params: { repairHostId: machine.id } })}
				onForget={requestForget}
				onEdit={edit}
				onOrchestratorNotifications={v2 ? () => router.push({ pathname: "/settings/machine/[id]/orchestrators", params: machineRouteParams({ id: machine.id, unidentifiedKey: machine.unidentifiedKey }) }) : undefined}
				onDeviceTestRequests={machine.id ? () => router.push({ pathname: "/settings/machine/[id]/device-test-requests", params: machineRouteParams({ id: machine.id, unidentifiedKey: machine.unidentifiedKey }) }) : undefined}
				notify={toast.show}
			/>
			<ToastHost toast={toast} />
		</View>
	);
}

const styles = StyleSheet.create({
	screen: { flex: 1 },
	center: { alignItems: "center", justifyContent: "center" },
});
