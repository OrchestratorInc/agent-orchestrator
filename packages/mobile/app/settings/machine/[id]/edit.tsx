import { Stack, useLocalSearchParams, useNavigation, useRouter } from "expo-router";
import { usePreventRemove } from "expo-router/react-navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { Alert, Platform, StyleSheet, View } from "react-native";
import { backOr } from "../../../../lib/backNavigation";
import { saveEnvironmentMachine } from "../../../../lib/environmentActions";
import { activeHost, findHost, followHostId, loadHosts, type Host } from "../../../../lib/hosts";
import { MachineEditorForm } from "../../../../lib/MachineEditorForm";
import { leaveThroughHold } from "../../../../lib/navigationHold";
import { hostIdFromMachineRoute, machineRouteId } from "../../../../lib/machineRoute";
import { Spinner } from "../../../../lib/Spinner";
import { useApp } from "../../../../lib/store";
import { useTheme } from "../../../../lib/ThemeProvider";
import { HeaderPillButton, PillHeaderRight } from "../../../../lib/headerPill";
import { EmptyState } from "../../../../lib/ui";
import { useMachineEditor } from "../../../../lib/useMachineEditor";

export { RouteErrorBoundary as ErrorBoundary } from "../../../../lib/RouteErrorBoundary";

/** Edits a paired machine's name, icon, and the route the phone reaches it by. */
export default function MachineEditScreen() {
	const { id: segment, key } = useLocalSearchParams<{ id: string; key?: string }>();
	// A machine with no id yet is addressed by a stand-in (lib/machineRoute).
	const id = hostIdFromMachineRoute(segment);
	const t = useTheme();
	const [machine, setMachine] = useState<{ host: Host; isDefault: boolean } | null | undefined>(undefined);
	useEffect(() => {
		let current = true;
		if (id === null) { setMachine(null); return; }
		// Opened by its key, a machine with no id is found at the id it may have
		// adopted since.
		const found = id === "" && key
			? loadHosts().then((saved) => saved.find((host) => host.id === followHostId({ id, unidentifiedKey: key }, saved)) ?? null)
			: findHost(id);
		void Promise.all([found, activeHost()])
			.then(([host, selected]) => { if (current) setMachine(host ? { host, isDefault: selected?.id === host.id } : null); })
			.catch(() => { if (current) setMachine(null); });
		return () => { current = false; };
	}, [id, key]);

	return (
		<View style={[styles.screen, { backgroundColor: t.bgBase }]}>
			{machine === undefined ? (
				<View style={[styles.screen, styles.center]}><Spinner size="large" accessibilityLabel="Loading machine" /></View>
			) : machine === null ? (
				<EmptyState icon="disconnected" title="Machine not found" message="This machine is no longer paired with this phone." />
			) : (
				<MachineEditor host={machine.host} isDefault={machine.isDefault} />
			)}
		</View>
	);
}

function MachineEditor({ host, isDefault }: { host: Host; isDefault: boolean }) {
	const router = useRouter();
	const navigation = useNavigation();
	const { hostStates, configForHost, reloadConfig, reloadHostMetadata } = useApp();
	const snapshot = hostStates.find((item) => item.hostId === host.id);
	const editor = useMachineEditor(host, snapshot?.config ?? configForHost(host.id) ?? undefined, async (draft) => {
		const { routeChanged, appearanceError } = await saveEnvironmentMachine(host, draft, Platform.OS);
		await reloadHostMetadata();
		// The default machine reconnects over the route it was just given.
		if (routeChanged && isDefault) void reloadConfig().catch(() => {});
		// Only the icon failed: what did save is applied above, and the editor
		// stays open to say so and to try again.
		if (appearanceError) throw appearanceError;
	});
	const [saved, setSaved] = useState(false);

	// Save is the bar's trailing item: text on iOS, a check on its own pill on
	// Android. Memoized on what it shows, so typing does not register
	// the header again on every key; the item saves the latest draft.
	const save = async () => { if (await editor.save()) setSaved(true); };
	const saveRef = useRef(save);
	saveRef.current = save;
	const { saving, canSave } = editor;
	const headerItems = useMemo(() => (
		Platform.OS === "android" ? (
			// Over the clear pill bar, a pill of its own rather than a bare check.
			<PillHeaderRight>
				<HeaderPillButton icon="checkmark" label={saving ? "Saving changes" : "Save machine changes"} disabled={!canSave || saving} onPress={() => void saveRef.current()} testID="machine-save">
					{saving ? <Spinner accessibilityLabel="Saving changes" /> : undefined}
				</HeaderPillButton>
			</PillHeaderRight>
		) : (
			<Stack.Toolbar placement="right">
				{saving ? (
					<Stack.Toolbar.View hidesSharedBackground>
						<Spinner accessibilityLabel="Saving changes" />
					</Stack.Toolbar.View>
				) : (
					<Stack.Toolbar.Button accessibilityLabel="Save machine changes" disabled={!canSave} style={{ fontWeight: "600" }} onPress={() => void saveRef.current()}>Save</Stack.Toolbar.Button>
				)}
			</Stack.Toolbar>
		)
	), [canSave, saving]);

	// Unsaved edits hold the page: no swipe back from it, nor from Settings
	// around it (a native swipe can't be asked first), and the back button asks
	// first. A save in flight can't be called back, so it holds too.
	//
	// A landed save leaves through the hold, the way Discard does, instead of
	// letting go first. Letting go changes the page's header (the back button's
	// menu follows the hold) in the same commit that pops it, and on Android
	// react-native-screens then updates a header no longer in its stack and
	// throws, which blanks the app.
	const holding = editor.dirty || saving;
	useEffect(() => {
		if (!holding) return;
		const held = [navigation, navigation.getParent()];
		for (const screen of held) screen?.setOptions({ gestureEnabled: false });
		return () => { for (const screen of held) screen?.setOptions({ gestureEnabled: true }); };
	}, [holding, navigation]);
	//
	// React Navigation 8 holds a removal re-dispatched from here again, so
	// Discard re-opened this alert and Save looped; leaveThroughHold lets go
	// first and leaves two frames later. `leaving` drops the hook's own condition
	// with it, which React Navigation asks for (it warns otherwise).
	const [leaving, setLeaving] = useState(false);
	const letGo = usePreventRemove(holding && !leaving, ({ data }) => {
		const leave = () => {
			setLeaving(true);
			leaveThroughHold(letGo, () => navigation.dispatch(data.action));
		};
		if (saved) { leave(); return; }
		if (saving) return;
		Alert.alert("Discard changes?", "Your changes to this machine haven't been saved.", [
			{ text: "Keep editing", style: "cancel" },
			{ text: "Discard", style: "destructive", onPress: leave },
		]);
	});
	// Leave once the save has landed.
	useEffect(() => { if (saved) backOr(router, `/settings/machine/${machineRouteId(host.id)}`); }, [host.id, router, saved]);

	return (
		<>
			{headerItems}
			<MachineEditorForm host={host} editor={editor} />
		</>
	);
}

const styles = StyleSheet.create({
	screen: { flex: 1 },
	center: { alignItems: "center", justifyContent: "center" },
});
