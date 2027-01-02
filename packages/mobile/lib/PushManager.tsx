// Headless component mounted once under the root layout. It owns the runtime
// side of push notifications: register after pairing (+ refresh on foreground),
// and route notification taps
// (warm + cold start). See docs/adr/0001-mobile-push-notifications.md (D6, D7, D9).
import * as Device from "expo-device";
import * as Notifications from "expo-notifications";
import { useRootNavigationState, useRouter, type Href } from "expo-router";
import { useOpenPage } from "./pageNavigation";
import { useEffect, useRef } from "react";
import { Alert, AppState, Platform } from "react-native";
import { markNotificationRead } from "./api";
import { shouldPoll } from "./appStatePoll";
import { getInstallId } from "./installId";
import { isNotificationReply, launchNotificationResponse, markNotificationResponseHandled } from "./launchNotification";
import { findHost } from "./hosts";
import { notificationTarget } from "./notificationView";
import { subscribeNotificationPreferences } from "./notificationPreferences";
import { announcePairedDevice, configurePushHandler, ensureAndroidChannel, onManualPushRegistration, registerForPush, retryPendingUnpairs } from "./push";
import { retryWhile } from "./pushRetry";
import { isPassingPushFailure } from "./pushStatus";
import type { ServerConfig } from "./config";
import type { HostSnapshot } from "./otherHosts";
import { useAppSelector, useAppSnapshot } from "./store";
import { useCloud } from "./cloud/CloudProvider";
import { CLOUD_HOST_ID } from "./cloud/mapping";
import { cloudPushTarget, foreignCloudPushOrganization } from "./cloud/pushTarget";
import { MOBILE_EVENTS } from "./telemetry/events";
import { notificationOpenedProperties } from "./telemetry/notificationOpened";
import { mobileTelemetry } from "./telemetry/runtime";
import { reportOpenedBy, sessionTargetInPath } from "./telemetry/uiUsageRegistry";

/** How long notification settings rest before machines are told. */
const PREFERENCES_SETTLE_MS = 500;

/** The machines the phone is connected to now; none while the app is in the background. */
function openConfigs(hostStates: HostSnapshot[]): ServerConfig[] {
	if (!shouldPoll(AppState.currentState)) return [];
	return hostStates.flatMap(({ config, connection }) => config && connection === "open" ? [config] : []);
}

/** The same paired machine, even if its address or password changed since. */
function sameMachine(a: ServerConfig, b: ServerConfig): boolean {
	return a.hostId ? a.hostId === b.hostId : a.host === b.host && a.httpPort === b.httpPort;
}

// Set the foreground presentation policy before any notification can arrive.
configurePushHandler();

type PushData = {
	type?: string;
	hostId?: string;
	sessionId?: string;
	projectId?: string;
	prUrl?: string;
	notificationId?: string;
	/** "cloud" for a notification Orchestrator Cloud sent rather than a paired machine. */
	source?: string;
	orgId?: string;
};

export function PushManager(): null {
	const getAppState = useAppSnapshot();
	const router = useRouter();
	const openPage = useOpenPage();
	const navState = useRootNavigationState();

	const handledColdStart = useRef(false);
	const cloud = useCloud();
	const cloudRef = useRef(cloud);
	cloudRef.current = cloud;
	// Polls can refresh host snapshots without changing a connection. Only a
	// changed endpoint, credential, open/closed transition or number of machines
	// (a push names its machine once there are two) refreshes push.
	const connectedKey = useAppSelector((state) => {
		if (!shouldPoll(AppState.currentState)) return "[]";
		return JSON.stringify([
			state.hostStates.length,
			...state.hostStates.flatMap(({ config, connection, name }) =>
				config && connection === "open"
					? [[config.hostId, config.host, config.httpPort, config.secure, config.password, name]]
					: [],
			),
		]);
	});

	// Create the Android channel once at startup.
	useEffect(() => {
		void ensureAndroidChannel();
	}, []);

	// Runs even with zero paired hosts, including onboarding after forgetting
	// the last machine. The durable outbox also survives an app restart.
	useEffect(() => {
		const retry = (immediate: boolean) => {
			if (shouldPoll(AppState.currentState)) void retryPendingUnpairs({ immediate }).catch(() => {});
		};
		retry(true);
		const timer = setInterval(() => retry(false), 30_000);
		const sub = AppState.addEventListener("change", (state) => { if (shouldPoll(state)) retry(true); });
		return () => { clearInterval(timer); sub.remove(); };
	}, []);

	// Each daemon keeps its own device roster and push registration. Reconnect
	// re-verifies identity before a foreground refresh can use a bearer.
	useEffect(() => {
		const connectedConfigs = () => openConfigs(getAppState().hostStates);
		if (connectedConfigs().length === 0) return;
		const refresh = () => {
			const configs = connectedConfigs();
			void getInstallId().then((installId) => {
				for (const config of configs) {
					void announcePairedDevice(config, {
						installId,
						platform: Platform.OS,
						deviceName: Device.deviceName ?? undefined,
					}).catch((e) => console.warn("[push] announce failed", e));
				}
			}).catch((e) => console.warn("[push] announce failed", e));
			// Automatic refresh never spends the one-shot OS permission prompt.
			for (const config of configs) {
				void registerForPush(config, { ask: false }).catch((e) => console.warn("[push] registration failed", e));
			}
		};
		refresh();
		const offManualRegistration = onManualPushRegistration(refresh);
		return offManualRegistration;
	}, [connectedKey, getAppState]);

	// Route notification taps: warm via the response listener, cold start via
	// getLastNotificationResponseAsync (the listener alone misses the launch tap).
	// A change in the phone's notification settings reaches every connected
	// machine at once (one that is not connected learns on its next connect).
	// Switches flipped in quick succession go out as one registration. A machine
	// that could not take it is asked again while it stays connected, until it
	// does or a newer change replaces it.
	useEffect(() => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		let run = { cancelled: false };
		const off = subscribeNotificationPreferences(() => {
			clearTimeout(timer);
			run.cancelled = true;
			timer = setTimeout(() => {
				const current = { cancelled: false };
				run = current;
				const connected = () => openConfigs(getAppState().hostStates);
				for (const config of connected()) {
					const stillConnected = () => connected().find((other) => sameMachine(other, config));
					void retryWhile(
						() => registerForPush(stillConnected() ?? config, { ask: false }),
						isPassingPushFailure,
						{ cancelled: () => current.cancelled || !stillConnected() },
					).catch((e) => console.warn("[push] registration failed", e));
				}
			}, PREFERENCES_SETTLE_MS);
		});
		return () => {
			clearTimeout(timer);
			run.cancelled = true;
			off();
		};
	}, [getAppState]);

	useEffect(() => {
		if (!navState?.key) return; // wait until navigation is ready to accept routes

		const handle = (resp: Notifications.NotificationResponse | null, coldStart: boolean) => {
			if (!resp) return;
			const data = (resp.notification.request.content.data ?? {}) as PushData;
			void route(data, coldStart, resp.notification.date);
		};

		// The launch's own tap only: one handled before (an earlier launch, or the
		// listener below) is marked, and RouteRestorer reads the same answer.
		if (!handledColdStart.current) {
			handledColdStart.current = true;
			void launchNotificationResponse().then((r) => handle(r, true));
		}
		const sub = Notifications.addNotificationResponseReceivedListener((r) => {
			if (isNotificationReply(r)) return;
			void markNotificationResponseHandled(r);
			handle(r, false);
		});
		return () => sub.remove();
		// route() reads the latest host snapshots through hostsRef.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [navState?.key]);

	async function route(data: PushData, coldStart = false, deliveredAt?: number) {
		const cloudTarget = cloudPushTarget(data);
		if (cloudTarget) {
			mobileTelemetry()?.capture(MOBILE_EVENTS.notificationOpened, { target: "cloud", cold_start: coldStart });
			const { client, org, me } = cloudRef.current;
			// From an organization the phone isn't working in: its page can't load
			// here, so say where it came from rather than open one that fails.
			const elsewhere = foreignCloudPushOrganization(data, org?.id, me?.organizations ?? []);
			if (elsewhere && org) {
				Alert.alert(`From ${elsewhere}`, `The app is working in ${org.displayName}, so this notification can't open here.`);
				return;
			}
			if (org && data.notificationId && (!data.orgId || data.orgId === org.id)) void client.markNotificationRead(org.id, data.notificationId).catch(() => {});
			// Only a tap that opens a session credits the notification for it.
			if (data.sessionId) reportOpenedBy("notification", { sessionId: data.sessionId, hostId: CLOUD_HOST_ID });
			router.navigate(cloudTarget);
			return;
		}
		// A cold-start tap can arrive before the host runtimes are hydrated. The
		// saved pairing is the authority for whether this host may be opened.
		const paired = data.hostId ? await findHost(data.hostId).catch(() => null) : null;
		const hosts = getAppState().hostStates;
		const destination = notificationTarget({ type: data.type ?? "", sessionId: data.sessionId, prUrl: data.prUrl, hostId: data.hostId }, paired?.id);
		if (destination === "/") {
			// Legacy or forgotten-machine push has no safe destination here.
			router.navigate("/");
			return;
		}
		const source = hosts.find(({ hostId }) => hostId === data.hostId);
		const target = destination.startsWith("/review")
			? "review"
			: destination.startsWith("/session") ? "session" : "prs";
		// Hashed off the navigation path: the tap opens at once.
		void notificationOpenedProperties(
			{ type: data.type, notificationId: data.notificationId, deliveredAt, nowMs: Date.now() },
			// Loaded lazily, as in sentry.ts: the native module is only needed on a tap.
			async (value) => {
				const { CryptoDigestAlgorithm, digestStringAsync } = await import("expo-crypto");
				return digestStringAsync(CryptoDigestAlgorithm.SHA256, value);
			},
		).then((joinKeys) => mobileTelemetry()?.capture(MOBILE_EVENTS.notificationOpened, { target, cold_start: coldStart, ...joinKeys }));
		// Best-effort mark-read so unread counts stay consistent with the dashboard.
		if (source?.config && source.connection === "open" && data.notificationId) {
			markNotificationRead(source.config, data.notificationId).catch(() => {});
		}
		// A review opens as a page even when a sheet is up when the tap arrives.
		// The route it opens names the session and machine the session screen keys by.
		if (target === "session") reportOpenedBy("notification", sessionTargetInPath(destination));
		if (target === "review") openPage(destination as Href);
		else router.navigate(destination);
	}

	return null;
}
