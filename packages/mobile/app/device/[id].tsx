import { LoadingState } from "../../lib/LoadingState";
import { MachineOfflineState } from "../../lib/MachineOfflineState";
import { Feather } from "../../lib/icons";
import { useLocalSearchParams, useNavigation, useRouter } from "expo-router";
import { useIsFocused } from "expo-router/react-navigation";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { MenuView, type MenuAction, type MenuComponentRef, type NativeActionEvent } from "@expo/ui/community/menu";
import { Alert, Image, Platform, Pressable, StatusBar, StyleSheet, Text, View, type GestureResponderEvent, type LayoutChangeEvent } from "react-native";
import { ApiError, closeSessionDevice, getDeviceStatus, getSessionDevices, openSessionDevice, pressSessionDeviceButton, withOpenedLease, type DeviceStatus, type DeviceSummary, type SessionDeviceLease, type SessionDevices } from "../../lib/api";
import { authHeaders } from "../../lib/config";
import { daemonDetail, userFacingError } from "../../lib/connectionError";
import { clampPoint, creatableDevices, missingPlatforms, phoneConnecting, phoneProblem, deviceAvccURL, deviceInputURL, deviceMjpegURL, deviceSocketHeaders, deviceVideoURL, emptyFrameLayers, fetchDeviceFrame, frameFailed, frameLoaded, withFrame, encodeButton, encodeTouch, openDeviceInput, type DeviceButton, type TouchPhase } from "../../lib/deviceInput";
import { DeviceTouchRipple, type RipplePoint } from "../../lib/DeviceTouchRipple";
import { DeviceStreamView, streamTurns } from "../../modules/device-stream";
import { foldPose, rawPoint, screenTurn, type ScreenTurn } from "../../../shared/devices/device-screen";
import { useHubScreen } from "../../lib/useHubScreen";
import { fitBox, turnedBox } from "../../lib/turnedBox";
import { useDeviceQuality } from "../../lib/deviceQuality";
import { haptics } from "../../lib/haptics";
import { PlatformLogo } from "../../lib/PlatformLogo";
import { hostRouteMatches } from "../../lib/hostRoute";
import { startSerialPoll } from "../../lib/session/serialPoll";
import { SettingsButtonRow, SettingsForm, SettingsSection } from "../../lib/SettingsForm";
import { HostScope, useApp } from "../../lib/store";
import type { Theme } from "../../lib/theme";
import { useTheme, useThemeState, useThemedStyles } from "../../lib/ThemeProvider";
import { iconSize, space, type } from "../../lib/tokens";
import { Button, EmptyState, MASCOT_ASPECT } from "../../lib/ui";
import { useForeground } from "../../lib/useForeground";
import { useReleaseGuard, type ReleaseGuard } from "../../lib/useReleaseGuard";
import { useWakeOnShow } from "../../lib/useWakeOnShow";
import { UpdateMascot } from "../../lib/UpdateMascot";
import MASCOT from "../../assets/mascot-tight-on-dark.png";

// Screenshots stand in for the desktop's live stream: React Native's Image
// cannot render MJPEG, and a still every few hundred milliseconds is enough to
// follow an agent and tap along.
/** How long a simulator's H.264 stream may take to start before MJPEG takes over. */
const AVCC_START_MS = 10_000;
const FRAME_INTERVAL_MS = 350;
const LEASE_POLL_MS = 2_000;
const DEVICES_POLL_MS = 5_000;
/** The touch socket's first retry; each failed one waits twice as long, up to the cap. */
const SOCKET_RETRY_MS = 1_500;
const SOCKET_RETRY_MAX_MS = 30_000;
// Ruto inside the device frame while the screen shows nothing live.
const SCREEN_MASCOT = 112;
/** How often a device waiting for room on the machine asks again. */
const ROOM_RETRY_MS = 4_000;
/** Marks the picker's key of a device to be made, beside those of listed ones. */
const NEW_KEY = "new:";
/** Lost stream connections in a row, without a frame, before the screen says so. */
const STREAM_FAILURES_SHOWN = 3;

/** The session's simulator or emulator: watch it and tap it from the phone. */
export default function SessionDeviceScreen() {
	const { hostId } = useLocalSearchParams<{ hostId?: string }>();
	return hostId ? <HostScope key={hostId} hostId={hostId}><SessionDeviceContent /></HostScope> : <SessionDeviceContent />;
}

function SessionDeviceContent() {
	const { id: rawID, hostId: routeHostId } = useLocalSearchParams<{ id: string; hostId?: string }>();
	const sessionID = String(rawID ?? "");
	const navigation = useNavigation();
	const router = useRouter();
	// Read via useApp() so device requests queue ahead of selector-driven covered chats on resume.
	const { config, currentHostId, connection } = useApp();
	const hostMatches = hostRouteMatches(routeHostId, currentHostId);
	const styles = useThemedStyles(makeStyles);
	const [held, setHeld] = useState<SessionDevices | undefined>(undefined);
	const [error, setError] = useState<string>();
	const foreground = useForeground();
	// Bumped by a release or an open: the poll starts over, so a read already on its way
	// cannot bring the released (sleeping) lease back, which the screen would
	// then wake.
	const [pollEpoch, setPollEpoch] = useState(0);
	const pollReads = useRef<AbortController>(undefined);
	const restartPoll = () => {
		pollReads.current?.abort();
		setPollEpoch((epoch) => epoch + 1);
	};
	// Here rather than in the device view, which a platform switch remounts: a
	// start answered after its device was released must not bring it back.
	const releases = useReleaseGuard();

	// One read at a time (a slow relay never stacks them), and none in the background.
	useEffect(() => {
		if (!hostMatches || !config || !sessionID || !foreground) return;
		const controller = new AbortController();
		pollReads.current = controller;
		const stop = startSerialPoll(() => getSessionDevices(config, sessionID, { signal: controller.signal })
			.then((next) => {
				if (controller.signal.aborted) return;
				// A current daemon omits the list when there are no leases.
				setHeld((current) => !next.lease && current?.platformAware ? { ...next, platformAware: true } : next);
				setError(undefined);
			})
			.catch((cause) => { if (!controller.signal.aborted) setError(userFacingError(cause)); }), LEASE_POLL_MS);
		return () => { controller.abort(); stop(); };
	}, [config, foreground, hostMatches, pollEpoch, sessionID]);

	// Which of two devices is shown: the one switched to, until a device is
	// opened anew (here, on the desktop or by an agent), which is shown then.
	const newest = held?.lease ?? null;
	const newestKey = newest ? `${newest.device.platform}:${newest.openedAt ?? ""}` : "";
	const [picked, setPicked] = useState<{ platform: "ios" | "android"; newestKey: string }>();
	const lease = held === undefined ? undefined : (picked?.newestKey === newestKey ? held.leases.find((l) => l.device.platform === picked.platform) : undefined) ?? newest;

	useLayoutEffect(() => {
		navigation.setOptions({ title: lease?.device.name ?? "Device" });
	}, [lease?.device.name, navigation]);

	if (!hostMatches) return <View style={styles.center}><EmptyState icon="smartphone" title="This device belongs to another machine" message="Open it from that machine's session." action={<Button title="Open board" icon="activity" onPress={() => router.navigate("/")} />} /></View>;
	if (!config && connection === "closed") return <View style={styles.center}><MachineOfflineState message="The device shows once the app reconnects." /></View>;
	if (!config || lease === undefined) {
		return <View style={styles.center}>
			{error ? <EmptyState icon="alert-triangle" title="Couldn't load the device" message={error} /> : <LoadingState label="Loading device" />}
		</View>;
	}
	// Running now: shown from the open's own answer rather than the next read,
	// and a read already on its way cannot bring back what was there before it
	// (the sleeping lease, or no device).
	const onOpened = (opened: SessionDeviceLease) => {
		restartPoll();
		setHeld((current) => withOpenedLease(current, opened));
	};
	if (!lease) return <DevicePicker config={config} sessionID={sessionID} onOpened={onOpened} releases={releases} />;
	return <DeviceLive
		key={lease.device.platform}
		config={config}
		foreground={foreground}
		lease={lease}
		leaseError={error}
		leases={held?.leases ?? [lease]}
		platformAware={held?.platformAware ?? false}
		onReleased={(platform) => {
			releases.released(platform);
			restartPoll();
			setHeld((current) => {
				const left = (current?.leases ?? []).filter((l) => l.device.platform !== platform);
				return { lease: left.at(-1) ?? null, leases: left, platformAware: current?.platformAware ?? false };
			});
		}}
		onOpened={onOpened}
		onShow={(platform) => setPicked({ platform, newestKey })}
		releases={releases}
		sessionID={sessionID}
	/>;
}

/**
 * No device yet, or it was given back: the machine's simulators and emulators,
 * running ones first, to open one for this session as the desktop does. One
 * another session holds says so and cannot be taken. A new one can be made too,
 * when the machine can.
 */
function DevicePicker({ config, sessionID, onOpened, releases }: {
	config: NonNullable<ReturnType<typeof useApp>["config"]>;
	sessionID: string;
	onOpened: (lease: SessionDeviceLease) => void;
	releases: ReleaseGuard;
}) {
	const styles = useThemedStyles(makeStyles);
	const [status, setStatus] = useState<DeviceStatus>();
	const [loadError, setLoadError] = useState<string>();
	const [openError, setOpenError] = useState<string>();
	const [opening, setOpening] = useState<string>();
	const foreground = useForeground();

	// Paused while one is made: it would be listed beside the row or button that
	// is making it.
	const paused = !foreground || opening?.startsWith(NEW_KEY) === true;
	useEffect(() => {
		if (paused) return;
		const controller = new AbortController();
		const stop = startSerialPoll(() => getDeviceStatus(config, { signal: controller.signal })
			.then((next) => { setStatus(next); setLoadError(undefined); })
			.catch((cause) => { if (!controller.signal.aborted) setLoadError(userFacingError(cause)); }), DEVICES_POLL_MS);
		return () => { controller.abort(); stop(); };
	}, [config, paused]);

	const open = (key: string, device: Parameters<typeof openSessionDevice>[2]) => {
		setOpening(key);
		setOpenError(undefined);
		const stillHeld = releases.heldSince(device.platform);
		void openSessionDevice(config, sessionID, device)
			.then((lease) => { if (lease && stillHeld()) onOpened(lease); })
			.catch((cause) => {
				const makeFailure = cause instanceof ApiError && cause.code === "DEVICE_MAKE_FAILED" ? daemonDetail(cause) : undefined;
				setOpenError(makeFailure ?? userFacingError(cause));
			})
			.finally(() => setOpening(undefined));
	};

	if (!status) {
		return <View style={styles.center}>
			{loadError ? <EmptyState icon="alert-triangle" title="Couldn't load devices" message={loadError} /> : <LoadingState label="Loading devices" />}
		</View>;
	}
	const missing = missingPlatforms(status.platforms);
	if (!status.platforms.some((platform) => platform.available || platform.phones)) return <View style={styles.center}><EmptyState icon="smartphone" title="This machine can't run a simulator yet" message={missing} /></View>;
	if (!status.enabled || status.state === "off") return <View style={styles.center}><EmptyState icon="smartphone" title="Device support is off" message="Turn it on from a session's Device tab on the desktop." /></View>;
	if (status.state === "installing") return <View style={styles.center}><EmptyState icon="smartphone" title="Installing device tools…" busy /></View>;
	if (status.state === "error") return <View style={styles.center}><EmptyState icon="alert-triangle" title="Device support could not start." message={status.error} /></View>;
	const creatable = creatableDevices(status, sessionID).map((device) => ({ ...device, key: `${NEW_KEY}${device.platform}` }));
	const make = ({ key, platform }: (typeof creatable)[number]) => open(key, { own: true, platform });
	const footer = [openError, missing].filter(Boolean).join("\n\n") || undefined;
	if (status.devices.length === 0 && creatable.length > 0) {
		const making = creatable.find((device) => device.key === opening);
		if (making) return <View style={styles.center}><EmptyState title={`Making a new ${making.name}…`} busy /></View>;
		return <View style={styles.center}>
			<EmptyState
				icon="smartphone"
				title="No simulators or emulators found"
				message={footer}
				action={creatable.map((device) => (
					<Button
						key={device.key}
						title={`New ${device.name}`}
						icon="plus"
						variant={creatable.length > 1 ? "secondary" : undefined}
						onPress={() => make(device)}
					/>
				))}
			/>
		</View>;
	}
	if (status.devices.length === 0) {
		return <View style={styles.center}>{!status.platforms.some((platform) => platform.available)
			? <EmptyState icon="smartphone" title="No phones connected" message={["Plug in an Android phone with USB debugging on.", missing].filter(Boolean).join("\n\n")} />
			: <EmptyState icon="smartphone" title="No simulators or emulators found" message={["Create one in Xcode or Android Studio.", missing].filter(Boolean).join("\n\n")} />}</View>;
	}

	const heldBy = new Map(status.leases.map((held) => [held.device.id, held.sessionId]));
	const devices = [...status.devices].sort((a, b) => Number(b.booted) - Number(a.booted) || a.platform.localeCompare(b.platform) || a.name.localeCompare(b.name));
	const phones = devices.filter((device) => device.physical);
	const virtual = devices.filter((device) => !device.physical);
	const row = (device: DeviceSummary) => {
		const owner = heldBy.get(device.id);
		const takenByOther = owner !== undefined && owner !== sessionID;
		const problem = phoneProblem(device);
		return (
			<SettingsButtonRow
				key={device.id}
				icon="device"
				label={device.name}
				value={takenByOther ? `In use by ${owner}` : problem ? problem.short : device.booted && !device.physical ? "Running" : device.version}
				disabled={takenByOther || problem !== undefined || opening !== undefined}
				loading={opening === device.id}
				onPress={() => { haptics.tap(); open(device.id, { deviceId: device.id, platform: device.platform }); }}
				testID={`device-option-${device.id}`}
			/>
		);
	};
	const newRows = creatable.map((device) => (
		<SettingsButtonRow
			key={device.key}
			icon="add"
			label={`New ${device.name}`}
			disabled={opening !== undefined}
			loading={opening === device.key}
			onPress={() => { haptics.tap(); make(device); }}
			testID={`device-${device.key}`}
		/>
	));
	const hasVirtual = virtual.length + newRows.length > 0;
	return (
		<SettingsForm testID="device-picker">
			{phones.length > 0 ? <SettingsSection title="Connected phones" footer={hasVirtual ? undefined : footer}>{phones.map(row)}</SettingsSection> : null}
			{hasVirtual ? <SettingsSection title={phones.length > 0 ? "Emulators and simulators" : "Open a device"} footer={footer}>{virtual.map(row)}{newRows}</SettingsSection> : null}
		</SettingsForm>
	);
}

// iOS takes the status bar from the native screen, not from <StatusBar hidden>.
const hiddenStatusBar = (statusBarHidden: boolean) =>
	Platform.OS === "ios" ? { statusBarHidden, statusBarAnimation: "fade" as const } : {};

function DeviceLive({ config, foreground, lease, leaseError, leases, platformAware, onOpened, onReleased, onShow, releases, sessionID }: {
	config: NonNullable<ReturnType<typeof useApp>["config"]>;
	/** In the background the stream and touch socket close, and reopen on return. */
	foreground: boolean;
	lease: SessionDeviceLease;
	/** Why the latest lease read failed, if it did. */
	leaseError?: string;
	/** Every device the session holds; with one of each platform, a switch picks which is shown. */
	leases: SessionDeviceLease[];
	platformAware: boolean;
	/** A start (a wake) succeeded with this lease. */
	onOpened: (lease: SessionDeviceLease) => void;
	onReleased: (platform: "ios" | "android") => void;
	onShow: (platform: "ios" | "android") => void;
	/** The session's releases, kept above this view so a platform switch does not forget them. */
	releases: ReleaseGuard;
	sessionID: string;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const insets = useSafeAreaInsets();
	const { device } = lease;
	const canSwitchPlatform = leases.length > 1;
	// Another platform may be opened between polls, so name the shown device
	// even when it's the only one listed. Leave older daemons unqualified.
	const target = platformAware ? device.platform : undefined;
	// The latest frame stays up until the next has loaded behind it (see
	// FrameLayers), so polling never flashes an empty screen. Frames are pulled one after another: a slow
	// network slows the picture rather than piling up requests.
	const [layers, setLayers] = useState(emptyFrameLayers);
	const [aspect, setAspect] = useState(9 / 19.5);
	const [live, setLive] = useState(false);
	// Both platforms draw their stream natively (Android's H.264, iOS's MJPEG);
	// a build without the native view polls screenshots.
	const NativeStream = DeviceStreamView;
	const [streaming, setStreaming] = useState(false);
	// Lost stream connections in a row without a frame (a rejected token, or a
	// daemon without the stream route): said behind the info mark.
	const [streamFailures, setStreamFailures] = useState(0);
	const [actionError, setActionError] = useState<string>();
	// On screen: the app in front and this screen the one shown, not one pushed
	// over it. Only then is a sleeping device woken or a wait for room retried.
	const focused = useIsFocused();
	const shown = foreground && focused;
	// A simulator streams as H.264 (~5 Mbit/s scrolling, against ~112 for
	// MJPEG). A daemon without that route never starts it: MJPEG after 10 s.
	const [avccFailed, setAvccFailed] = useState(false);
	// Once it has played it is supported: a later outage reconnects, not falls back.
	const avccPlayed = useRef(false);
	const [ripple, setRipple] = useState<RipplePoint | null>(null);
	const rippleCount = useRef(0);
	// The device gets the whole screen, as a phone's own screen would: no stack
	// header and no status bar while it is live. The controls float over it.
	const navigation = useNavigation();
	const router = useRouter();
	const { scheme } = useThemeState();
	const menu = useRef<MenuComponentRef>(null);
	// A swipe from the screen's edge belongs to the device (iOS's back swipe
	// inside the app, Android's drawers), not to the stack: Done leaves.
	useLayoutEffect(() => {
		navigation.setOptions({ headerShown: false, gestureEnabled: false, fullScreenGestureEnabled: false, ...hiddenStatusBar(true) });
		return () => navigation.setOptions({ headerShown: true, gestureEnabled: true, fullScreenGestureEnabled: true, ...hiddenStatusBar(false) });
	}, [navigation]);
	// The stream's quality follows the connection and how the stream arrives.
	const { report: reportStream } = useDeviceQuality(config, sessionID, target);
	const socket = useRef<WebSocket | null>(null);
	const size = useRef({ width: 0, height: 0 });
	const [box, setBox] = useState({ width: 0, height: 0 });
	// The room the device has between the bars: its box is fitted in here, as an
	// aspect ratio alone stretched a device wider than the room (a Duo opened).
	const [room, setRoom] = useState({ width: 0, height: 0 });
	const hub = useHubScreen(device.id, () => setActionError(`${device.name} couldn't change its pose.`));
	const hubRef = useRef(hub);
	hubRef.current = hub;
	const screenInfo = device.platform === "ios" ? hub.screen : undefined;
	// iOS turns the stream's view; Android's native view turns its own picture.
	const turn: ScreenTurn = NativeStream && (Platform.OS === "ios" || streamTurns) ? screenTurn(screenInfo) : 0;
	const unfolds = foldPose(screenInfo) === "closed";

	useEffect(() => {
		if (NativeStream) return;
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		const next = () => {
			fetchDeviceFrame(config, sessionID, controller.signal, target)
				.then((uri) => { if (!controller.signal.aborted) setLayers((current) => withFrame(current, uri)); })
				.catch(() => {})
				.then(() => { if (!controller.signal.aborted) timer = setTimeout(next, FRAME_INTERVAL_MS); });
		};
		next();
		return () => { controller.abort(); if (timer) clearTimeout(timer); };
	}, [config, NativeStream, sessionID, target]);

	// Shut down outside AO: say so rather than hold the last frame.
	const off = !device.booted;
	const asleep = lease.suspended === true;
	// The touch socket is held only while the device is on: one opened while it
	// is off goes nowhere once it boots, so turning it on opens a fresh one.
	// Closed in the background too, and retried more slowly while it keeps failing.
	useEffect(() => {
		if (off || !foreground) {
			setLive(false);
			return;
		}
		let stopped = false;
		let retry: ReturnType<typeof setTimeout> | undefined;
		let failures = 0;
		const connect = () => {
			const ws = openDeviceInput(config, deviceInputURL(config, sessionID, device.platform, device.id, platformAware));
			socket.current = ws;
			ws.onopen = () => { failures = 0; setLive(true); };
			// The hub's word on the simulator's screen and on fold requests.
			if (device.platform === "ios") ws.onmessage = (event) => hubRef.current.onMessage(event.data);
			ws.onclose = () => {
				if (stopped || socket.current !== ws) return;
				hubRef.current.onSocketClosed();
				setLive(false);
				retry = setTimeout(connect, Math.min(SOCKET_RETRY_MS * 2 ** Math.min(failures, 5), SOCKET_RETRY_MAX_MS));
				failures += 1;
			};
			ws.onerror = () => ws.close();
		};
		connect();
		return () => {
			stopped = true;
			if (retry) clearTimeout(retry);
			const ws = socket.current;
			socket.current = null;
			ws?.close();
			hubRef.current.onSocketClosed();
			setLive(false);
		};
	}, [config, device.id, device.platform, foreground, off, platformAware, sessionID]);

	const send = useCallback((payload: ArrayBuffer | string | null) => {
		const ws = socket.current;
		if (payload !== null && ws?.readyState === WebSocket.OPEN) ws.send(payload);
	}, []);
	const touch = useCallback((phase: TouchPhase, event: GestureResponderEvent) => {
		const shown = clampPoint(event.nativeEvent.locationX, event.nativeEvent.locationY, size.current.width, size.current.height);
		const point = rawPoint(turn, shown.x, shown.y);
		send(encodeTouch(device.platform, phase, point.x, point.y, event.nativeEvent.timestamp));
		if (phase === "begin") setRipple({ x: event.nativeEvent.locationX, y: event.nativeEvent.locationY, id: ++rippleCount.current });
	}, [device.platform, send, turn]);
	const fold = () => {
		haptics.tap();
		setActionError(undefined);
		hub.fold(unfolds ? "open" : "closed", send);
	};
	const press = (button: DeviceButton) => {
		haptics.tap();
		const viaSocket = () => send(encodeButton(device.platform, button));
		// The simulator's own Home and app switcher buttons do nothing on a Face
		// ID iPhone; the daemon makes the home indicator swipe instead.
		if (device.platform === "ios" && (button === "recents" || button === "home")) {
			void pressSessionDeviceButton(config, sessionID, button, target).then((handled) => { if (!handled) viaSocket(); }).catch(viaSocket);
			return;
		}
		viaSocket();
	};
	// The phone's own navigation order (Back, Home, Recents), under the thumb
	// below the screen rather than in the bar at the top.
	// iOS has no Back, and its app switcher is a row of cards, not Android's square.
	const buttons: { button: DeviceButton; icon: "chevron-left" | "home" | "square" | "gallery-horizontal"; label: string }[] = [
		...(device.platform === "android" ? [{ button: "back" as const, icon: "chevron-left" as const, label: "Back" }] : []),
		{ button: "home", icon: "home", label: "Home" },
		{ button: "recents", icon: device.platform === "ios" ? "gallery-horizontal" : "square", label: "Recents" },
	];

	const leave = () => { haptics.tap(); if (router.canGoBack()) router.back(); else router.navigate("/"); };
	const [releasing, setReleasing] = useState(false);
	const release = (shutdown: boolean) => {
		setActionError(undefined);
		setReleasing(true);
		void closeSessionDevice(config, sessionID, { shutdown, platform: target })
			.then(() => onReleased(device.platform))
			.catch((cause) => setActionError(userFacingError(cause)))
			.finally(() => setReleasing(false));
	};
	// What the screen does not show by itself lives in one menu, named in words:
	// giving the device back, and powering it off.
	// A connected phone is its owner's to turn off.
	const menuActions: MenuAction[] = [
		{ id: "release", title: "Release device" },
		...(device.physical ? [] : [{ id: "shutdown", title: "Shut down device", attributes: { destructive: true } } satisfies MenuAction]),
	];
	const onMenu = (event: NativeActionEvent) => {
		const id = event.nativeEvent.event;
		if (id === "release") release(false);
		else if (id === "shutdown") release(true);
	};
	const menuButton = <View style={styles.pillIcon}><Feather name="more-horizontal" size={iconSize.md} color={t.textPrimary} /></View>;
	const streamMode = device.platform === "android" ? "h264" : avccFailed ? "mjpeg" : "avcc";
	useEffect(() => {
		if (streamMode === "avcc" && streaming) avccPlayed.current = true;
		if (streamMode !== "avcc" || off || streaming || avccPlayed.current) return;
		const fallback = setTimeout(() => setAvccFailed(true), AVCC_START_MS);
		return () => clearTimeout(fallback);
	}, [off, streamMode, streaming]);
	const [starting, setStarting] = useState(false);
	// Why the last start failed, kept across retries so the info mark does not
	// blink: no room right now (NO_DEVICE_ROOM) is waited out, anything else is
	// a failure that waits for Start.
	const [startProblem, setStartProblem] = useState<{ reason: string; waitForRoom: boolean }>();
	const start = () => {
		setStarting(true);
		const stillHeld = releases.heldSince(device.platform);
		void openSessionDevice(config, sessionID, { deviceId: device.id, platform: device.platform })
			.then((opened) => {
				setStartProblem(undefined);
				// Released while this start was on its way: the device stays given back.
				if (opened && stillHeld()) onOpened(opened);
			})
			.catch((cause) => setStartProblem({ reason: userFacingError(cause), waitForRoom: cause instanceof ApiError && cause.code === "NO_DEVICE_ROOM" }))
			.finally(() => setStarting(false));
	};
	const startRef = useRef(start);
	startRef.current = start;
	// Running, by this start or another client's: a wait for room is over, and a
	// later stop (shut down outside AO) must ask for Start, not start it again.
	// Also when a refusal lands after the device is already up (a slow open).
	useEffect(() => {
		if (!off && startProblem) setStartProblem(undefined);
	}, [off, startProblem]);
	// Put to sleep for going unused: started again as soon as it is on screen,
	// but not while it is being given back (a start then would lease it again).
	useWakeOnShow(asleep, shown, starting || releasing, start);
	const subtitle = [device.version, off ? (phoneProblem(device)?.short ?? (phoneConnecting(device) ? "Connecting" : asleep ? "Asleep" : "Off")) : null].filter(Boolean).join(" · ");
	// A failed release or button press, or a lease that does not load, is said
	// below the device. Starting, connecting and retrying show inside the frame,
	// and a start that failed sits behind an info mark: no line of text.
	const notice = actionError ?? leaseError;
	const screenEmpty = NativeStream ? !streaming : layers.uris[0] === null && layers.uris[1] === null;
	// Ruto moves only while AO boots the device or its stream connects. He waits,
	// still, while a start is asked for and while there is no room for the device
	// (it starts on its own once there is). Start appears only for a failure that
	// will not clear by itself.
	const waitingForRoom = startProblem?.waitForRoom === true;
	const loading = lease.starting === true || phoneConnecting(device) || (!off && screenEmpty);
	const waiting = off && !loading && (starting || waitingForRoom);
	const resting = off && !loading && !waiting;
	// A connected phone that cannot be used is never started from here: it says
	// what to do on it, and streams again by itself once it can.
	const unready = resting ? phoneProblem(device) : undefined;
	useEffect(() => {
		// Not while the device is being given back: a start then would lease it again.
		if (!waitingForRoom || !shown || starting || releasing || !off || lease.starting) return;
		const retry = setTimeout(() => startRef.current(), ROOM_RETRY_MS);
		return () => clearTimeout(retry);
	}, [lease.starting, off, releasing, shown, starting, waitingForRoom]);
	// Counted per run of the device: closes while it was off say nothing.
	useEffect(() => {
		if (off) setStreamFailures(0);
	}, [off]);
	const streamTrouble = !off && streamFailures >= STREAM_FAILURES_SHOWN;
	const stageTop = insets.top + PILL_HEIGHT + space.lg;
	const stageBottom = Math.max(insets.bottom, space.md) + CAPSULE_HEIGHT + space.lg;
	const shownAspect = turn === 90 || turn === -90 ? 1 / aspect : aspect;
	const fitted = fitBox(room, shownAspect);

	return <View style={styles.screen}>
		<StatusBar hidden animated />
		<View
			onLayout={(event: LayoutChangeEvent) => {
				const { width, height } = event.nativeEvent.layout;
				setRoom({ width: width - 2 * space.md, height: height - stageTop - stageBottom });
			}}
			style={[styles.stage, { paddingTop: stageTop, paddingBottom: stageBottom }]}
		>
			{/* The frame stays whatever the device is doing: AO starting it, asleep, or
			    live. Never unmounted: React Native reuses the native stream view, and a
			    reused one connected but drew nothing. An empty url stops the stream
			    until the device runs again. Touches go to the device only while it
			    runs: off, Start and its info mark take their own taps. */}
			<View
				accessibilityLabel={`${device.name} screen`}
				onLayout={(event: LayoutChangeEvent) => {
					const { width, height } = event.nativeEvent.layout;
					size.current = { width, height };
					setBox({ width, height });
				}}
				onMoveShouldSetResponder={() => !off}
				onResponderGrant={(event) => touch("begin", event)}
				onResponderMove={(event) => touch("move", event)}
				onResponderRelease={(event) => touch("end", event)}
				onResponderTerminate={(event) => touch("end", event)}
				onStartShouldSetResponder={() => !off}
				style={[styles.device, fitted ?? { aspectRatio: shownAspect }, { borderRadius: device.platform === "ios" ? 40 : 24 }]}
			>
				{NativeStream ? <View pointerEvents="none" style={turnedBox(box, Platform.OS === "ios" ? turn : 0)}><NativeStream
					headers={device.platform === "android" ? deviceSocketHeaders(config) : authHeaders(config)}
					mode={streamMode}
					onSize={(event) => { const { width, height } = event.nativeEvent; if (width && height) setAspect(width / height); }}
					onState={(event) => {
						const state = event.nativeEvent.state;
						setStreaming(state === "streaming");
						if (state === "streaming") setStreamFailures(0);
						else if (state === "closed") setStreamFailures((count) => count + 1);
					}}
					onStats={(event) => reportStream(event.nativeEvent)}
					pointerEvents="none"
					style={StyleSheet.absoluteFill}
					turn={Platform.OS === "android" ? turn : undefined}
					url={off || !foreground ? "" : streamMode === "h264" ? deviceVideoURL(config, sessionID, device.id, platformAware) : streamMode === "avcc" ? deviceAvccURL(config, sessionID, device.id, platformAware) : deviceMjpegURL(config, sessionID, device.id, platformAware)}
				/></View> : null}
				{/* Dark while the simulator changes display or turns, as Simulator's own window is. */}
				{hub.changing && !off ? <View pointerEvents="none" style={styles.screenCover} /> : null}
				{/* Over the screen while it shows nothing live: Ruto at work while AO
				    boots the device or its stream connects (no touch target there: a
				    touch starting on it would be measured from its own corner), Ruto
				    still while he waits, with Start only after a real failure. */}
				{loading ? (
					<View accessible={!streamTrouble} accessibilityLabel={lease.starting ? `Starting ${device.name}` : `Connecting to ${device.name}`} pointerEvents="box-none" style={styles.screenCover}>
						<View pointerEvents="none">
							<UpdateMascot finale={false} onDark shadowColor="rgba(255,255,255,0.08)" size={SCREEN_MASCOT} />
						</View>
						{streamTrouble ? (
							// Only the info mark takes touches here: the stream keeps retrying.
							<Pressable accessibilityLabel={`Can't load ${device.name}'s screen. Retrying…`} accessibilityRole="button" hitSlop={10} onPress={() => Alert.alert(`Can't load ${device.name}'s screen`, "AO keeps trying to connect to it.")} style={({ pressed }) => [styles.startInfo, pressed && styles.dimmed]}>
								<Feather color={t.textSecondary} name="info" size={iconSize.md} />
							</Pressable>
						) : null}
					</View>
				) : unready ? (
					// Announced when it changes (not allowed yet, then unplugged), wherever focus is.
					<View accessible accessibilityLabel={unready.full} accessibilityLiveRegion="polite" style={styles.screenCover}>
						<Image source={MASCOT} resizeMode="contain" style={styles.restingMascot} />
						<Text style={styles.phoneProblem}>{unready.full}</Text>
					</View>
				) : waiting || resting ? (
					<View accessibilityLabel={waitingForRoom ? `${device.name} starts when there's room` : waiting ? `Starting ${device.name}` : `${device.name} is ${asleep ? "asleep" : "off"}`} style={styles.screenCover}>
						<Image source={MASCOT} resizeMode="contain" style={styles.restingMascot} />
						<View style={styles.startRow}>
							{resting ? <Button title="Start" onPress={start} /> : null}
							{startProblem ? (
								<Pressable accessibilityLabel={startProblem.reason} accessibilityRole="button" hitSlop={10} onPress={() => Alert.alert(waitingForRoom ? `${device.name} is waiting for room` : `${device.name} didn't start`, startProblem.reason)} style={({ pressed }) => [styles.startInfo, pressed && styles.dimmed]}>
									<Feather color={t.textSecondary} name="info" size={iconSize.md} />
								</Pressable>
							) : null}
						</View>
					</View>
				) : null}
				<DeviceTouchRipple point={ripple} />
				{([0, 1] as const).map((layer) => {
					const uri = layers.uris[layer];
					return uri ? <Image
						key={layer}
						fadeDuration={0}
						onLoad={(event) => {
							const { width, height } = event.nativeEvent.source;
							if (width && height) setAspect(width / height);
							setLayers((current) => frameLoaded(current, layer, uri));
						}}
						// A frame that fails to decode frees its layer, or the newest frame
						// would wait behind it for good.
						onError={() => setLayers((current) => frameFailed(current, layer, uri))}
						source={{ uri }}
						style={[StyleSheet.absoluteFill, { zIndex: layers.front === layer ? 1 : 0 }]}
					/> : null;
				})}
			</View>
		</View>
		<View style={[styles.pill, { top: insets.top + space.sm }]}>
			<Pressable accessibilityRole="button" accessibilityLabel="Done" hitSlop={6} onPress={leave} style={({ pressed }) => [styles.done, pressed && styles.dimmed]}>
				<Text style={styles.doneText}>Done</Text>
			</Pressable>
			<View style={styles.titleBlock}>
				<Text numberOfLines={1} style={styles.title}>{device.name}</Text>
				{subtitle ? <Text numberOfLines={1} style={styles.subtitle}>{subtitle}</Text> : null}
			</View>
			<MenuView ref={menu} actions={menuActions} colorScheme={scheme} title={device.name} onPressAction={onMenu} testID="device-menu">
				{Platform.OS === "android" ? (
					<Pressable accessibilityRole="button" accessibilityLabel="Device options" hitSlop={6} onPress={() => menu.current?.show()}>{menuButton}</Pressable>
				) : (
					<View accessible accessibilityRole="button" accessibilityLabel="Device options">{menuButton}</View>
				)}
			</MenuView>
		</View>
		{notice ? <Text accessibilityRole="alert" numberOfLines={2} style={[styles.notice, { bottom: Math.max(insets.bottom, space.md) + CAPSULE_HEIGHT + space.sm }]}>{notice}</Text> : null}
		{/* The bottom row: with one of each platform, which is shown sits beside
		    the device's own buttons, all as icons then (the platforms as their
		    logos) so the row fits a small phone, and the device keeps the height
		    a row of its own would take. */}
		<View style={[styles.bottomRow, { bottom: Math.max(insets.bottom, space.md) }]}>
			{canSwitchPlatform ? (
				<View style={styles.capsule} testID="device-platform">
					{(["ios", "android"] as const).filter((key) => leases.some((l) => l.device.platform === key)).map((key) => {
						const selected = key === device.platform;
						return <Pressable key={key} accessibilityHint="Shows this device" accessibilityLabel={key === "ios" ? "iOS" : "Android"} accessibilityRole="button" accessibilityState={{ selected }} hitSlop={4} onPress={() => { if (selected) return; haptics.select(); onShow(key); }} style={styles.platformButton}>
							<View style={[styles.platformFace, selected && styles.platformSelected]}>
								<PlatformLogo color={selected ? t.textPrimary : t.textSecondary} platform={key} size={iconSize.md} />
							</View>
						</Pressable>;
					})}
				</View>
			) : null}
			{/* Three slots wide whichever platform is shown (iOS has no Back, so its
			    two share them), so switching moves nothing in the row. */}
			<View style={[styles.capsule, canSwitchPlatform && styles.capsuleIcons]}>
				{buttons.map(({ button, icon, label }, index) => <Pressable key={button} accessibilityRole="button" accessibilityLabel={label} disabled={!live} onPress={() => press(button)} style={({ pressed }) => [styles.capsuleButton, canSwitchPlatform && styles.capsuleIconButton, index > 0 && styles.capsuleDivider, (!live || pressed) && styles.dimmed]}>
					<Feather name={icon} size={iconSize.sm} color={t.textPrimary} />
					{canSwitchPlatform ? null : <Text style={styles.capsuleLabel}>{label}</Text>}
				</Pressable>)}
				{/* A simulator that folds (iPhone Duo): one button that folds it when open and opens it when folded. */}
				{screenInfo?.foldable ? <Pressable accessibilityRole="button" accessibilityLabel={unfolds ? "Unfold" : "Fold"} disabled={!live || hub.folding !== undefined} onPress={fold} style={({ pressed }) => [styles.capsuleButton, canSwitchPlatform && styles.capsuleIconButton, styles.capsuleDivider, (!live || hub.folding !== undefined || pressed) && styles.dimmed]}>
					<Feather name={unfolds ? "book-open" : "smartphone"} size={iconSize.sm} color={t.textPrimary} />
					{canSwitchPlatform ? null : <Text style={styles.capsuleLabel}>{unfolds ? "Unfold" : "Fold"}</Text>}
				</Pressable> : null}
			</View>
		</View>
	</View>;
}

const PILL_HEIGHT = 52;
const CAPSULE_HEIGHT = 48;
/** One icon-only device button: a 15pt glyph with 18pt either side. */
const ICON_SLOT_WIDTH = 52;

const makeStyles = (t: Theme) => StyleSheet.create({
	screenCover: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0, zIndex: 2, alignItems: "center", justifyContent: "center", gap: space.lg, backgroundColor: "#000" },
	restingMascot: { width: SCREEN_MASCOT, height: SCREEN_MASCOT * MASCOT_ASPECT },
	startRow: { flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 44 },
	startInfo: { padding: space.xs },
	// On the black cover in either theme, as text over video is (ArtifactMedia).
	phoneProblem: { ...type.footnote, color: "rgba(255,255,255,0.85)", textAlign: "center", paddingHorizontal: space.xl },
	screen: { flex: 1, backgroundColor: t.bgBase },
	center: { flex: 1, alignItems: "center", justifyContent: "center", gap: space.md, paddingHorizontal: space.xxxl, backgroundColor: t.bgBase },
	dimmed: { opacity: 0.5 },
	stage: { flex: 1, alignItems: "center", justifyContent: "center", paddingHorizontal: space.md },
	device: { maxWidth: "100%", maxHeight: "100%", height: "100%", borderCurve: "continuous", overflow: "hidden", backgroundColor: "#000" },
	// The two floating surfaces share one look: the app's elevated surface with
	// a hairline, rounded as a pill, so they read as controls over the device.
	pill: { position: "absolute", left: space.md, right: space.md, height: PILL_HEIGHT, flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.xs, borderRadius: PILL_HEIGHT / 2, borderCurve: "continuous", backgroundColor: t.bgElevated, borderWidth: StyleSheet.hairlineWidth, borderColor: t.borderDefault },
	done: { height: 40, paddingHorizontal: space.lg, borderRadius: 20, alignItems: "center", justifyContent: "center", backgroundColor: t.bgSurface },
	doneText: { ...type.headline, color: t.textPrimary },
	titleBlock: { flex: 1, alignItems: "center" },
	title: { ...type.headline, color: t.textPrimary },
	subtitle: { ...type.caption1, color: t.textSecondary },
	pillIcon: { width: 40, height: 40, borderRadius: 20, alignItems: "center", justifyContent: "center", backgroundColor: t.bgSurface },
	bottomRow: { position: "absolute", left: space.md, right: space.md, flexDirection: "row", justifyContent: "center", alignItems: "center", gap: space.sm },
	capsule: { height: CAPSULE_HEIGHT, flexDirection: "row", alignItems: "center", borderRadius: CAPSULE_HEIGHT / 2, borderCurve: "continuous", overflow: "hidden", backgroundColor: t.bgElevated, borderWidth: StyleSheet.hairlineWidth, borderColor: t.borderDefault },
	capsuleButton: { height: CAPSULE_HEIGHT, flexDirection: "row", alignItems: "center", gap: space.xs, paddingHorizontal: space.lg },
	capsuleIcons: { width: 3 * ICON_SLOT_WIDTH },
	capsuleIconButton: { flex: 1, justifyContent: "center", paddingHorizontal: 0 },
	// The selected platform takes the Done button's inner surface, inset like it.
	platformButton: { height: CAPSULE_HEIGHT, justifyContent: "center", paddingHorizontal: space.xs },
	platformFace: { height: CAPSULE_HEIGHT - space.sm, paddingHorizontal: space.md, borderRadius: (CAPSULE_HEIGHT - space.sm) / 2, borderCurve: "continuous", alignItems: "center", justifyContent: "center" },
	platformSelected: { backgroundColor: t.bgSurface },
	capsuleDivider: { borderLeftWidth: StyleSheet.hairlineWidth, borderLeftColor: t.borderDefault },
	capsuleLabel: { ...type.caption1, color: t.textPrimary },
	notice: { ...type.footnote, position: "absolute", left: space.xl, right: space.xl, textAlign: "center", color: t.red },
});

export { RouteErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";
