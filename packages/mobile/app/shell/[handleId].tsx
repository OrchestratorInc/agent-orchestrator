import { LoadingState } from "../../lib/LoadingState";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useRef } from "react";
import { View } from "react-native";
import { hostRouteMatches, machineState } from "../../lib/hostRoute";
import { MachineOfflineState } from "../../lib/MachineOfflineState";
import { MachineRejectedState } from "../../lib/MachineRejectedState";
import TerminalSessionScreen from "../../lib/session/TerminalSessionScreen";
import { HostScope, useAppSelector } from "../../lib/store";
import { useTheme } from "../../lib/ThemeProvider";
import { Button, EmptyState } from "../../lib/ui";
import { useGlassBarInset } from "../../lib/useHeaderOverlap";

/**
 * A Chat session's terminal escape hatch attaches the shell handle through the
 * same authenticated mux and xterm renderer as every other AO terminal. The
 * handle, not the Chat session id, identifies this PTY.
 */
export default function ShellRoute() {
	const { hostId } = useLocalSearchParams<{ hostId?: string }>();
	return hostId ? <HostScope key={hostId} hostId={hostId}><ShellRouteContent /></HostScope> : <ShellRouteContent />;
}

function ShellRouteContent() {
	const { hostId: routeHostId } = useLocalSearchParams<{ hostId?: string }>();
	const config = useAppSelector((state) => state.config);
	const currentHostId = useAppSelector((state) => state.currentHostId);
	const loading = useAppSelector((state) => state.loading);
	const machine = useAppSelector((state) => state.machine);
	const appMachine = useAppSelector(machineState);
	const router = useRouter();
	// Once the shell has opened, it stays through an app switch: the terminal
	// reconnects by itself, as a terminal session's does. Unmounted, it was
	// rebuilt and its screen replayed on every return.
	const openedFor = useRef<string | null>(null);
	if (config && machine) openedFor.current = machine;
	const opened = Boolean(machine) && openedFor.current === machine;
	// Not for a connection an app switch closed: that one reconnects. A machine
	// that refused this phone says so rather than spinning (see machineState).
	const state = !config && !opened ? appMachine : "ok";
	const t = useTheme();
	const glassInset = useGlassBarInset();
	if (!hostRouteMatches(routeHostId, currentHostId)) {
		return (
			<View style={{ flex: 1, justifyContent: "center", backgroundColor: t.bgBase }}>
				{loading && !config ? <LoadingState label="Opening shell" /> : (
					<EmptyState
						icon="terminal"
						title="Shell belongs to another machine"
						message="Open it from that machine's session."
						// Back down to the board under this page, not a second board on top of it.
						action={<Button title="Open board" icon="workers" onPress={() => router.dismissTo("/")} />}
					/>
				)}
			</View>
		);
	}
	if (state === "rejected") {
		return <View style={{ flex: 1, justifyContent: "center", backgroundColor: t.bgBase }}><MachineRejectedState /></View>;
	}
	if (state === "offline") {
		return <View style={{ flex: 1, justifyContent: "center", backgroundColor: t.bgBase }}><MachineOfflineState message="This shell opens once the app reconnects." /></View>;
	}
	return <View style={{ flex: 1, paddingTop: glassInset, backgroundColor: t.bgBase }}><TerminalSessionScreen /></View>;
}

export { RouteErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";
