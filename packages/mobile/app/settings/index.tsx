import { LoadingState } from "../../lib/LoadingState";
import * as Application from "expo-application";
import * as Clipboard from "expo-clipboard";
import * as Device from "expo-device";
import Constants from "expo-constants";
import { useFocusEffect, useIsFocused, useRouter } from "expo-router";
import * as Updates from "expo-updates";
import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import { Alert, Linking, Platform, StyleSheet, View } from "react-native";
import { cancelSignIn, getAccountState, signInToAccount, useAccountState, type Account } from "../../lib/account";
import { AccountAvatar, accountName } from "../../lib/AccountAvatar";
import { syncAccountHosts } from "../../lib/accountHosts";
import { CloudPushRemovalError, useCloud } from "../../lib/cloud/CloudProvider";
import { CLOUD_APPEARANCE, CLOUD_HOST_ID } from "../../lib/cloud/mapping";
import { freeHourOffer } from "../../lib/cloud/plan";
import { useCloudPlan } from "../../lib/cloud/planStore";
import { useCloudPlanWatch } from "../../lib/cloud/useCloudPlanWatch";
import { cloudSettingsStatus } from "../../lib/cloud/settingsStatus";
import { formatVersionLine, type BuildInfo } from "../../lib/appInfo";
import { bugReportClipboard, bugReportOpenUrl, bugReportUrl } from "../../lib/bugReport";
import { isConfigured, type ServerConfig } from "../../lib/config";
import { classifyConnectionFailure } from "../../lib/connectionError";
import { describeDesktopStatus } from "../../lib/desktopStatus";
import { discordFeatureRequestURL } from "../../lib/discord";
import { isEmulatedHost, setEmulatedMachines, useEmulatedMachines } from "../../lib/emulatedMachines";
import { takeEnvironmentNotice } from "../../lib/environmentNotice";
import { environmentStatus } from "../../lib/environmentView";
import { useExperimentsState } from "../../lib/experiments/store";
import { haptics } from "../../lib/haptics";
import { activeHost, loadHosts, type Host as PairedHost } from "../../lib/hosts";
import { checkStore, openOrStartUpdate } from "../../lib/inAppUpdates";
import { MachineRow, machineStatusTone } from "../../lib/MachineRow";
import { canRepairWithQr } from "../../lib/machineRecovery";
import { machineRouteParams } from "../../lib/machineRoute";
import { openGitHub } from "../../lib/openGitHub";
import { markOrchestratorIntroSeen } from "../../lib/orchestrator/intro";
import { setOrchestratorV2, useOrchestratorV2 } from "../../lib/orchestrator/v2Setting";
import { expoPushToken, getPushStatus, openNotificationSettings, registerForPush, unregisterFromPush } from "../../lib/push";
import { describePushToggle, describeRegisterFailure, hasServer, notificationsRowKind, type PushStatus } from "../../lib/pushStatus";
import {
	SettingsAccountRow,
	SettingsButtonRow,
	SettingsForm,
	SettingsLinkRow,
	SettingsPickerRow,
	SettingsSection,
	SettingsToggleRow,
	SettingsValueRow,
	type SettingsOption,
	type SettingsTone,
} from "../../lib/SettingsForm";
import { StackRootBack } from "../../lib/StackRootBack";
import { tunnelMayHaveRotated } from "../../lib/staleTunnel";
import { useApp } from "../../lib/store";
import {
	describeSoftwareUpdateRow,
	describeStoreRow,
	floorSignal,
	floorTarget,
	storeRowResult,
	tierOf,
	type StoreCheck,
	type StoreRowResult,
} from "../../lib/storeUpdate";
import { promptStoreUpdate } from "../../lib/storeUpdatePrompt";
import { useTheme, useThemeState } from "../../lib/ThemeProvider";
import { preferenceLabel, type ThemePreference } from "../../lib/themePreference";
import { ToastHost, type ToastController } from "../../lib/Toast";
import { checkAndDownload, describeUpdateRow, type UpdateOutcome } from "../../lib/updates";
import { applyUpdate } from "../../lib/updateScreenState";
import { reloadIntoUpdate } from "../../lib/updateResumeStore";
import { useToast } from "../../lib/useToast";
import { VERSION_FLOOR } from "../../lib/versionFloor";
import { getThemeDefinition } from "../../../shared/theme/palettes";

/** Orchestrator Cloud as what push registers with, for an account with no machine paired. */
const CLOUD_PUSH_TARGET = { host: CLOUD_HOST_ID };

/** The account's photo, the size of a two-line row's leading image. */
const ACCOUNT_AVATAR_SIZE = 36;

// Light / Dark / System, in the desktop app's order and wording.
const APPEARANCE_OPTIONS: readonly SettingsOption<ThemePreference>[] = (["light", "dark", "system"] as const).map((value) => ({ value, label: preferenceLabel(value) }));

export { RouteErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";

export default function SettingsScreen() {
	const notificationsRow = useNotificationsRow();
	const emulatingMachines = useEmulatedMachines();
	const t = useTheme();
	const router = useRouter();
	const { config, configured, selectedHostName, reach, connection, error, errorStatus, activeEndpoints, linkHealth, hostStates, reloadConfig } = useApp();
	const [pairedHosts, setPairedHosts] = useState<PairedHost[]>([]);
	const [selectedHostId, setSelectedHostId] = useState<string | null>(null);
	const toast = useToast();
	const { show: showToast } = toast;
	const [loaded, setLoaded] = useState(false);
	const accountState = useAccountState();
	// Each sign-in's machine sync belongs to that sign-in: a sign-out, or a
	// later sign-in, leaves an earlier one's result behind.
	const signInRun = useRef(0);
	const signedOut = accountState.kind === "signed-out";
	useEffect(() => { if (signedOut) signInRun.current++; }, [signedOut]);
	const [signingOut, setSigningOut] = useState(false);
	const cloud = useCloud();
	const cloudPlan = useCloudPlan(cloud.client, cloud.status === "ready" ? cloud.org?.id : undefined);
	const cloudFreeHour = freeHourOffer(cloudPlan?.summary);
	// Read again while it is offered here, so an hour used elsewhere stops showing.
	const pageFocused = useIsFocused();
	useCloudPlanWatch(cloud.client, cloud.status === "ready" ? cloud.org?.id : undefined, pageFocused && Boolean(cloudFreeHour));
	// Signed in (a token refresh under way changes nothing here), and the person
	// shown: also the one whose session expired, or who is signing in again.
	const account = accountState.kind === "signed-in" || accountState.kind === "refreshing" ? accountState.account : null;
	const person: Account | undefined = account ?? ("account" in accountState ? accountState.account : undefined);
	// Signing in, and on Android maybe back in the app while the browser still has it.
	const signingIn = accountState.kind === "signing-in" && !accountState.waitingForBrowser;
	const waitingForBrowser = accountState.kind === "signing-in" && !!accountState.waitingForBrowser;
	const failed = accountState.kind === "sign-in-failed";
	const expired = accountState.kind === "expired" || (signingIn && !!person);
	// What the person's own row says and does while the account needs them:
	// one row, never a second one repeating it.
	const attention = !person ? null
		: waitingForBrowser ? { status: { label: "Waiting for the browser", tone: "default" as const }, action: "Continue", onPress: () => signIn({ resume: true }) }
		: failed ? { status: { label: "Sign-in didn't finish", tone: "bad" as const }, action: "Try again", onPress: () => signIn() }
		: expired ? { status: { label: "Session expired", tone: "bad" as const }, action: "Sign in", onPress: () => signIn() }
		: null;

	useFocusEffect(useCallback(() => {
		let current = true;
		void Promise.all([loadHosts(), activeHost()]).then(([hosts, active]) => {
			if (!current) return;
			setPairedHosts(hosts);
			setSelectedHostId(active?.id ?? null);
			setLoaded(true);
		});
		return () => { current = false; };
	}, []));

	// A machine forgotten on its own page leaves word of it for the list it
	// returns to.
	useFocusEffect(useCallback(() => {
		const notice = takeEnvironmentNotice();
		if (notice) showToast(notice);
	}, [showToast]));

	// The person's action is the sign-in alone. Bringing the account's machines
	// over and reconnecting run behind it: an unreachable machine takes many
	// seconds to give up on, and the store's periodic account sync tries again.
	function signIn(options?: { resume?: boolean }) {
		const run = ++signInRun.current;
		void signInToAccount(options).then((value) => {
			if (!value) return;
			// Sign-out stays open meanwhile: a sync ending after it, or after
			// another sign-in began, is dropped.
			const stillSignedIn = () => {
				const now = getAccountState();
				return run === signInRun.current && (now.kind === "signed-in" || now.kind === "refreshing") && now.account.id === value.id;
			};
			void syncAccountHosts(value).then(async () => {
				if (!stillSignedIn()) return;
				const hosts = await loadHosts();
				if (!stillSignedIn()) return;
				setPairedHosts(hosts);
				await reloadConfig();
			}).catch(() => {});
		}).catch((error: unknown) => {
			Alert.alert("Could not sign in", error instanceof Error ? error.message : "Try again.");
		});
	}

	function signOut(options?: { keepPush?: boolean }) {
		setSigningOut(true);
		// Through Orchestrator Cloud: it stops pushing to this phone before the
		// account's token goes, then forgets the account's machines.
		void cloud.signOut(options).then(async () => {
			setPairedHosts(await loadHosts());
			void reloadConfig().catch(() => {});
		}).catch((error: unknown) => {
			// Signing out anyway leaves the account's notifications coming until
			// the phone signs in again, so it is the person's call.
			if (error instanceof CloudPushRemovalError && error.expired) {
				Alert.alert("Sign in to turn off notifications", "Your session expired, so Orchestrator Cloud can't be told to stop this account's notifications on this phone.", [
					{ text: "Cancel", style: "cancel" },
					{ text: "Sign in again", onPress: () => signIn() },
					{ text: "Sign out anyway", style: "destructive", onPress: () => signOut({ keepPush: true }) },
				]);
				return;
			}
			if (error instanceof CloudPushRemovalError) {
				Alert.alert("Couldn't turn off Cloud notifications", "This phone may keep getting this account's notifications until you sign in again.", [
					{ text: "Cancel", style: "cancel" },
					{ text: "Try again", onPress: () => signOut() },
					{ text: "Sign out anyway", style: "destructive", onPress: () => signOut({ keepPush: true }) },
				]);
				return;
			}
			Alert.alert("Could not sign out", "Try again.");
		}).finally(() => setSigningOut(false));
	}

	if (!loaded) {
		return (
			<View style={[styles.center, { backgroundColor: t.bgBase }]}>
				<StackRootBack />
				<LoadingState label="Loading settings" />
			</View>
		);
	}

	const paired = pairedHosts.length > 0 || configured || selectedHostName !== null;
	const selectedHost = pairedHosts.find((host) => host.id === selectedHostId);
	// A dev build's fake machines, listed after the real ones; see lib/emulatedMachines.
	const emulatedHosts = hostStates.filter((host) => isEmulatedHost(host.hostId));
	const machineCount = pairedHosts.length + emulatedHosts.length;
	// Only a poll that actually failed has a classified failure. A machine
	// known to be offline without one (its race found nothing) is unreachable;
	// one not reached yet has no failure at all.
	const classified = error ? classifyConnectionFailure(errorStatus ?? undefined) : null;
	const failure =
		classified === "unreachable" && tunnelMayHaveRotated(activeEndpoints, { kind: config?.endpointKind, host: config?.host }, connection === "open")
			? "tunnel-rotated"
			: classified ?? (reach.phase === "offline" ? "unreachable" : null);
	const machineStatus = describeDesktopStatus({ configured: paired, phase: reach.phase, failure, link: linkHealth });
	function connectionStatus(hostId: string): { label: string; tone: SettingsTone } {
		// The default machine's status is the board poll's, which can say why it
		// fails; the others' is their own poll's.
		if (hostId === selectedHostId) return { label: machineStatus.label, tone: machineStatusTone(machineStatus.tone) };
		const status = environmentStatus(hostStates.find((snapshot) => snapshot.hostId === hostId));
		return { label: status.label, tone: status.kind === "connected" ? "good" : status.kind === "offline" ? "bad" : "default" };
	}
	return (
		<View style={[styles.screen, { backgroundColor: t.bgBase }]} collapsable={false}>
			<StackRootBack />
			<SettingsForm testID="settings-form">
				{/* First: signed out, it is how this phone gets its machines; signed
				    in, who it is, as the desktop's account row shows them. */}
				<SettingsSection title="Account">
					{person ? (
						// WorkOS ended the session: the person and their machines stay, and
						// their row says so and is the way back (one row, not two).
						<SettingsAccountRow
							name={accountName(person)}
							email={person.name ? person.email : undefined}
							avatar={<AccountAvatar account={person} size={ACCOUNT_AVATAR_SIZE} />}
							status={attention?.status}
							action={attention?.action}
							onPress={attention?.onPress}
							loading={signingOut || (expired && signingIn)}
							testID="settings-account"
						/>
					) : !waitingForBrowser && !failed ? (
						<SettingsButtonRow icon="account" label="Sign in to Orchestrator" loading={accountState.kind === "loading" || signingIn} onPress={() => signIn()} testID="settings-sign-in" />
					) : null}
					{/* A first sign-in (no person to show yet) still open in the browser, or
					    one that didn't finish: the rows that continue or retry it. */}
					{!person && waitingForBrowser ? (
						<SettingsButtonRow icon="openExternal" label="Continue signing in" onPress={() => signIn({ resume: true })} testID="settings-continue-sign-in" />
					) : null}
					{!person && failed ? (
						<SettingsButtonRow icon="account" label="Sign-in didn't finish" value="Try again" tone="bad" onPress={() => signIn()} testID="settings-sign-in-retry" />
					) : null}
					{/* Back in the app with the sign-in still open in the browser (an email
					    code to read): it finishes when the browser returns, or is cancelled. */}
					{waitingForBrowser ? (
						<SettingsButtonRow icon="cancel" label="Cancel sign-in" onPress={() => { void cancelSignIn(); }} testID="settings-cancel-sign-in" />
					) : null}
					{person ? (
						<SettingsButtonRow icon="signOut" label="Sign out" destructive disabled={signingIn || waitingForBrowser || signingOut} onPress={() => confirmSignOut(() => signOut())} testID="settings-sign-out" />
					) : null}
				</SettingsSection>

				{/* Each machine once, as the row that opens its page: testing it,
				    making it the default, reconnecting, editing and forgetting are
				    all there. */}
				<SettingsSection title="Machines">
					{pairedHosts.map((host) => (
						<MachineRow
							key={host.id}
							host={host}
							status={connectionStatus(host.id)}
							isDefault={machineCount > 1 && host.id === selectedHostId}
							onPress={() => router.push({ pathname: "/settings/machine/[id]", params: machineRouteParams(host) })}
						/>
					))}
					{/* Nothing behind them to open: a fake has no page. */}
					{emulatedHosts.map((host) => (
						<MachineRow
							key={host.hostId}
							host={{ id: host.hostId, name: host.name, appearance: host.appearance }}
							status={connectionStatus(host.hostId)}
							isDefault={false}
							onPress={() => showToast(`${host.name} is a fake machine for this development build.`)}
						/>
					))}
					{/* A phone paired before machines were saved has only the selected
					    config, which stands in as the one row, with no page to open. */}
					{pairedHosts.length === 0 && paired ? (
						<SettingsValueRow
							icon="laptop"
							label={selectedHostName ?? "This machine"}
							value={machineStatus.label}
							tone={machineStatusTone(machineStatus.tone)}
							testID="settings-machine-current"
						/>
					) : null}
					{/* Orchestrator Cloud, while signed in: the account's own machine,
					    after the paired ones and before the actions. Its page holds
					    the organization, coding agents and GitHub access. */}
					{account && cloud.status !== "signed-out" ? (
						<MachineRow
							host={{ id: CLOUD_HOST_ID, name: "Orchestrator Cloud", appearance: CLOUD_APPEARANCE }}
							status={cloudSettingsStatus(cloud, cloudFreeHour)}
							isDefault={false}
							onPress={() => router.push("/settings/cloud")}
						/>
					) : null}
					{/* The fix for a default machine whose saved address or password
					    stopped working, named when another machine could be meant. */}
					{selectedHost && canRepairWithQr(failure) ? (
						<SettingsButtonRow
							icon="scan"
							label="Scan new code"
							value={pairedHosts.length > 1 ? selectedHost.name : undefined}
							onPress={() => router.push({ pathname: "/pair", params: { repairHostId: selectedHost.id } })}
							testID="settings-scan-new-code"
						/>
					) : null}
					<SettingsButtonRow icon="addMachine" label="Add a machine" onPress={() => router.navigate("/pair")} testID="settings-add-machine" />
				</SettingsSection>

				<SettingsSection title="Preferences">
					<AppearanceRow />
					<ColorThemeRow />
					<OrchestratorV2Row toast={toast.show} />
					<DictationRow />
					{notificationsRow}
					<ExperimentalRow />
				</SettingsSection>

				<SettingsSection title="Updates">
					<SoftwareUpdateRow />
				</SettingsSection>

				<SettingsSection title="Support" footer={`Orchestrator ${formatVersionLine(buildInfo())}`}>
					<ReportProblemRow toast={toast.show} />
					<FeatureRequestRow />
				</SettingsSection>

				{/* Last, and never in a release build. */}
				{__DEV__ ? (
					<SettingsSection title="Developer" footer="Development builds only. Adds fake machines to the machine chips and the Machines list above, to check how the app looks with many machines. Nothing is paired, saved or sent anywhere.">
						<SettingsToggleRow
							icon="emulateMachines"
							label="Emulate more machines"
							value={emulatingMachines}
							onValueChange={(next) => {
								haptics.select();
								setEmulatedMachines(next);
							}}
							testID="settings-emulate-machines"
						/>
					</SettingsSection>
				) : null}
			</SettingsForm>
			<ToastHost toast={toast} />
		</View>
	);
}

/**
 * Signing out forgets every machine the account synced to this phone, so it
 * asks first, the way the system confirms any destructive step.
 */
function confirmSignOut(signOut: () => void) {
	Alert.alert(
		"Sign out?",
		"Machines synced from your account will be removed from this phone.",
		[
			{ text: "Cancel", style: "cancel" },
			{ text: "Sign out", style: "destructive", onPress: signOut },
		],
		{ cancelable: true },
	);
}

/**
 * Light, dark or follow the system: iOS's menu picker, and Material's
 * segmented buttons on Android, its single-select case.
 */
function AppearanceRow() {
	const { preference, setPreference } = useThemeState();
	return (
		<SettingsPickerRow
			icon="appearance"
			label="Appearance"
			options={APPEARANCE_OPTIONS}
			selectedValue={preference}
			onValueChange={(next) => {
				haptics.select();
				setPreference(next);
			}}
			appearance="segmented"
			testID="settings-appearance"
		/>
	);
}

/** The named colour theme; the picker is its own page, the list is too long for a menu. */
function ColorThemeRow() {
	const router = useRouter();
	const { style } = useThemeState();
	return (
		<SettingsLinkRow
			icon="theme"
			label="Theme"
			value={getThemeDefinition(style).label}
			onPress={() => router.push("/settings/theme")}
			testID="settings-theme"
		/>
	);
}

/** Turning it on asks first, in the same sheet as the one-time offer; the switch stays off until then. */
function OrchestratorV2Row({ toast }: { toast: ToastController["show"] }) {
	const router = useRouter();
	const on = useOrchestratorV2();
	return (
		<SettingsToggleRow
			icon="chat"
			label="Orchestrator V2"
			value={on}
			onValueChange={(next) => {
				haptics.select();
				if (next) {
					markOrchestratorIntroSeen();
					router.push("/sheets/orchestrator-intro?from=settings");
				} else {
					setOrchestratorV2(false).catch(() => toast("Couldn’t turn off Orchestrator V2. Try again."));
				}
			}}
			testID="settings-orchestrator-v2"
		/>
	);
}

function DictationRow() {
	const router = useRouter();
	return (
		<SettingsLinkRow
			icon="notPublished"
			label="Dictation"
			onPress={() => router.push("/settings/dictation")}
			testID="settings-dictation"
		/>
	);
}

/**
 * The row that opens Settings › Experimental. Everyone sees it; nothing
 * experimental runs until they turn the master switch on there.
 */
function ExperimentalRow() {
	const router = useRouter();
	const { enabled } = useExperimentsState();
	return (
		<SettingsLinkRow
			icon="experimental"
			label="Experimental"
			value={enabled ? "On" : "Off"}
			onPress={() => router.push("/settings/experimental")}
			testID="settings-experimental"
		/>
	);
}

/**
 * The Notifications row, or nothing when it would not show. The screen places
 * the result rather than a component that may draw nothing, so the section
 * counts only rows that are there: one that rendered empty still took a place,
 * and the row above it lost its rounded bottom corners.
 */
function useNotificationsRow(): ReactElement | null {
	const router = useRouter();
	const { config, connection } = useApp();
	const accountState = useAccountState();
	const cloud = useCloud();
	const signedInToCloud = (accountState.kind === "signed-in" || accountState.kind === "refreshing") && cloud.status !== "signed-out";
	// Signed in with no machine paired: Orchestrator Cloud is all this phone hears from.
	const cloudOnly = signedInToCloud && !hasServer(config);
	const [snapshot, setSnapshot] = useState<{ config: ServerConfig | null; status: PushStatus } | null>(null);
	const status = snapshot?.config === config ? snapshot.status : null;
	const refreshId = useRef(0);
	// The position the user just picked, shown while the change is applied.
	const [pending, setPending] = useState<boolean | null>(null);
	const refresh = useCallback(() => {
		const id = ++refreshId.current;
		getPushStatus(config).then((status) => {
			if (id === refreshId.current) setSnapshot({ config, status });
		}).catch(() => {});
	}, [config]);

	useFocusEffect(useCallback(() => refresh(), [refresh]));
	useEffect(() => refresh(), [connection, refresh]);
	// Signed in to Cloud alone, the switch is about this phone's permission:
	// Cloud registers it on its own once notifications are allowed.
	const toggle = describePushToggle(status, cloudOnly ? CLOUD_PUSH_TARGET : config);

	async function onToggle(next: boolean) {
		if (toggle.blocked) {
			Alert.alert("Notifications are blocked", "Allow notifications for Orchestrator in your system settings, then come back.", [
				{ text: "Not now", style: "cancel" },
				{ text: "Open settings", onPress: openNotificationSettings },
			]);
			return;
		}
		setPending(next);
		let registered = false;
		try {
			if (!next) {
				await unregisterFromPush(config);
				haptics.tap();
			} else if (cloudOnly) {
				// Allowed is what counts: Cloud registers the phone, and tries again
				// if the token could not be minted this time.
				const minted = await expoPushToken({ ask: true });
				registered = "token" in minted || minted.reason === "token-failed";
				if (registered) {
					haptics.success();
					void cloud.refresh();
				} else haptics.error();
			} else if (config) {
				const result = await registerForPush(config, { ask: true });
				registered = result.ok;
				// Allowed just now: Cloud registers the phone too, machine or not.
				if (signedInToCloud) void cloud.refresh();
				if (result.ok) haptics.success();
				else {
					haptics.error();
					const { title, message } = describeRegisterFailure(result.reason, Platform.OS, result.status);
					Alert.alert(title, message);
				}
			}
			// Show the outcome now. A status read queues behind the connected
			// machines' push refresh, which can take seconds; it still runs below.
			if (status) setSnapshot({ config, status: { ...status, registered, granted: status.granted || registered } });
		} finally {
			setPending(null);
			refresh();
		}
	}

	// Notifications are on by default (PushManager registers as soon as the
	// system allows it).
	const row = notificationsRowKind({ toggle, pending, cloud: signedInToCloud, status });
	if (row === "hidden") return null;
	if (row === "link") {
		return <SettingsLinkRow icon="notifications" label="Notifications" onPress={() => router.push("/settings/notifications")} testID="settings-notifications" />;
	}

	return (
		<SettingsToggleRow
			icon="notifications"
			label="Notifications"
			value={pending ?? toggle.value}
			disabled={toggle.disabled || pending !== null}
			onValueChange={(next) => { void onToggle(next); }}
			testID="settings-notifications"
		/>
	);
}

function SoftwareUpdateRow() {
	const { isUpdatePending, isChecking, isDownloading } = Updates.useUpdates();
	const [otaManual, setOtaManual] = useState<UpdateOutcome | null>(null);
	const [manualBusy, setManualBusy] = useState(false);
	const [storeChecking, setStoreChecking] = useState(false);
	const [storeLast, setStoreLast] = useState<StoreRowResult | null>(null);
	const [storeCheck, setStoreCheck] = useState<StoreCheck | null>(null);

	const ota = describeUpdateRow({
		enabled: Updates.isEnabled,
		pending: isUpdatePending,
		phase: isDownloading ? "downloading" : isChecking || manualBusy ? "checking" : "idle",
		lastManual: otaManual,
	});
	const store = describeStoreRow({ enabled: !__DEV__, checking: storeChecking, last: storeLast });
	const row = describeSoftwareUpdateRow({ ota, store });

	// The same alert the launch check raises. Not now only closes it here: the
	// launch nudge's snooze counts prompts nobody asked for, and this one was.
	function presentStorePrompt(check: StoreCheck | null) {
		const confirmed = check?.updateAvailable === true;
		promptStoreUpdate({
			version: confirmed && Platform.OS === "ios" ? check?.storeVersion : floorTarget(VERSION_FLOOR),
			storeConfirmed: confirmed,
			onUpdate: () => { void openOrStartUpdate(check); },
		});
	}

	async function onPress() {
		if (row.action === "store") {
			presentStorePrompt(storeCheck);
			return;
		}
		if (row.action === "restart") {
			try { await applyUpdate({ reloadAsync: reloadIntoUpdate }); } catch (error) { console.warn("[updates] reload failed", error); }
			return;
		}
		if (row.action !== "check") return;

		setManualBusy(Updates.isEnabled);
		setStoreChecking(!__DEV__);
		setOtaManual(null);
		setStoreLast(null);
		try {
			const [otaResult, nativeResult] = await Promise.all([
				checkAndDownload(Updates),
				__DEV__ ? Promise.resolve<StoreCheck | null>(null) : checkStore(),
			]);
			setOtaManual(otaResult);
			if (!__DEV__) {
				setStoreCheck(nativeResult);
				const floor = floorSignal(Application.nativeApplicationVersion, VERSION_FLOOR);
				const nativeOutcome = storeRowResult(nativeResult, tierOf(nativeResult, Platform.OS, floor));
				setStoreLast(nativeOutcome);
				if (nativeOutcome.kind === "available") presentStorePrompt(nativeResult);
				else if (nativeOutcome.kind === "error" || otaResult.kind === "error") haptics.error();
				else haptics.success();
			} else if (otaResult.kind === "error") haptics.error();
			else haptics.success();
		} finally {
			setManualBusy(false);
			setStoreChecking(false);
		}
	}

	// With nothing to do ("Automatic", or a check already running) it reads as
	// a plain value rather than a dimmed button.
	if (row.action === null) {
		return <SettingsValueRow icon="update" label="Software update" value={row.busy ? undefined : row.value} tone={row.tone} loading={row.busy} testID="settings-software-update" />;
	}
	return (
		<SettingsButtonRow
			icon="update"
			label="Software update"
			value={row.value}
			tone={row.tone}
			onPress={() => { void onPress(); }}
			testID="settings-software-update"
		/>
	);
}

function buildInfo(): BuildInfo {
	return {
		version: Application.nativeApplicationVersion ?? Constants.expoConfig?.version,
		build: Application.nativeBuildVersion,
		updateId: Updates.updateId,
		channel: Updates.channel,
		runtimeVersion: Updates.runtimeVersion,
		embedded: Updates.isEnabled ? Updates.isEmbeddedLaunch : undefined,
	};
}

function ReportProblemRow({ toast }: { toast: ToastController["show"] }) {
	const { config, connection } = useApp();
	function report() {
		const environment = {
			build: buildInfo(),
			platform: Platform.OS,
			osVersion: Platform.Version,
			deviceModel: Device.modelName,
			paired: !!config && isConfigured(config),
			connection,
		};
		// Copied as well as prefilled: a signed-out browser, or a GitHub app that
		// intercepts the link anyway, can drop the form and leave the reporter
		// typing into an empty box with no idea what to include.
		void Clipboard.setStringAsync(bugReportClipboard(environment));
		// Said once, so the copy is discoverable if the form comes up empty,
		// without leaving it on the row for the rest of the visit.
		toast("Details copied. Paste them in if the report comes up empty.", { duration: "long" });
		void openGitHub(bugReportOpenUrl(bugReportUrl(environment), Platform.OS));
	}
	return <SettingsButtonRow icon="report" label="Report a problem" onPress={report} testID="settings-report-problem" />;
}

function FeatureRequestRow() {
	return (
		<SettingsButtonRow
			icon="feature"
			label="Request a feature"
			value="Discord"
			onPress={() => { void Linking.openURL(discordFeatureRequestURL()).catch(() => {}); }}
			testID="settings-request-feature"
		/>
	);
}

const styles = StyleSheet.create({
	screen: { flex: 1 },
	center: { flex: 1, alignItems: "center", justifyContent: "center" },
});
