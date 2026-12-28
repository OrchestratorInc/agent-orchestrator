import Constants from "expo-constants";
import * as Linking from "expo-linking";
import { getNetworkStateAsync, NetworkStateType } from "expo-network";
import * as Notifications from "expo-notifications";
import * as Updates from "expo-updates";
import { usePathname } from "expo-router";
import { useEffect, useRef } from "react";
import { AppState } from "react-native";
import { useTheme } from "./ThemeProvider";
import {
	checkAndDownload,
	downloadsOnMeteredLink,
	importantNumber,
	latestTime,
	manifestConfig,
	mayRestartQuietly,
	QUIET_RESTART_SETTLE_MS,
	shouldCheck,
	shouldOfferUpdate,
} from "./updates";
import { reloadIntoUpdate } from "./updateResumeStore";
import { getUpdateScreen, showUpdateReady } from "./updateScreenState";

// Headless, mounted once in the root layout. A downloaded update applies on the
// next cold start, or here, without asking, when the user comes back to the
// board after a while away. One published as important also raises the update
// screen as soon as it has downloaded, once, except during onboarding or
// pairing, where the offer waits until they leave. Each return to the app checks
// again once the last check is stale.
export function UpdatesManager(): null {
	const { isUpdatePending, downloadedUpdate, lastCheckForUpdateTimeSinceRestart } = Updates.useUpdates();
	const pending = useRef(isUpdatePending);
	pending.current = isUpdatePending;
	// Native checks on every cold start (ON_LOAD) and may still be at it when
	// this mounts, so the launch counts as a check until native reports its own.
	const lastCheckStarted = useRef(Date.now());
	const nativeLastCheck = useRef<number | null>(null);
	nativeLastCheck.current = lastCheckForUpdateTimeSinceRestart?.getTime() ?? null;
	const lastOffered = useRef(0);
	const downloaded = importantNumber(manifestConfig(downloadedUpdate?.manifest));
	// Read on every change so an update that lands during onboarding or pairing
	// is offered as soon as the user leaves it.
	const pathname = usePathname();
	const pathnameRef = useRef(pathname);
	pathnameRef.current = pathname;
	const background = useRef("");
	background.current = useTheme().bgBase;

	useEffect(() => {
		if (!Updates.isEnabled) return;
		const running = importantNumber(Constants.expoConfig);
		if (!shouldOfferUpdate({ pending: isUpdatePending, downloaded, running, lastOffered: lastOffered.current, pathname })) return;
		lastOffered.current = downloaded;
		showUpdateReady();
	}, [isUpdatePending, downloaded, pathname]);

	useEffect(() => {
		// Disabled in dev builds; every call would reject.
		if (!Updates.isEnabled) return;
		let leftAt: number | null = null;
		// Something outside the app opened it: it goes where that points.
		let openedFromOutside = false;
		let settle: ReturnType<typeof setTimeout> | undefined;
		const opened = () => { openedFromOutside = true; };
		const link = Linking.addEventListener("url", opened);
		const notification = Notifications.addNotificationResponseReceivedListener(opened);
		const sub = AppState.addEventListener("change", (state) => {
			if (state === "background") {
				clearTimeout(settle);
				leftAt = Date.now();
				openedFromOutside = false;
				return;
			}
			if (state !== "active") return;
			const now = Date.now();
			const awayMs = leftAt === null ? null : now - leftAt;
			leftAt = null;
			const mayRestart = () =>
				AppState.currentState === "active" &&
				mayRestartQuietly({ pending: pending.current, awayMs, pathname: pathnameRef.current }) &&
				!openedFromOutside &&
				!getUpdateScreen().visible;
			if (mayRestart()) {
				settle = setTimeout(() => {
					if (!mayRestart()) return;
					reloadIntoUpdate(background.current, mayRestart).catch((e) => console.warn("[updates] reload failed", e));
				}, QUIET_RESTART_SETTLE_MS);
			}
			if (shouldCheck(latestTime(lastCheckStarted.current, nativeLastCheck.current), now)) {
				lastCheckStarted.current = now;
				// A new download flips `isUpdatePending` or changes the update, and the
				// effect above offers it if it is important.
				void checkAndDownload(Updates, async (check) => {
					if (downloadsOnMeteredLink(check, importantNumber(Constants.expoConfig))) return true;
					const network = await getNetworkStateAsync().catch(() => undefined);
					return network?.type !== NetworkStateType.CELLULAR;
				}).then((outcome) => {
					if (outcome.kind === "error") console.warn("[updates] check failed", outcome.error);
				});
			}
		});
		return () => {
			clearTimeout(settle);
			sub.remove();
			link.remove();
			notification.remove();
		};
	}, []);

	return null;
}
