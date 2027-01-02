import "./lib/apply-initial-theme";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { I18nextProvider } from "react-i18next";
import "@xterm/xterm/css/xterm.css";
import "./styles.css";
import { preloadMarkdownFonts } from "./hooks/useMarkdownFontsReady";
import { installFocusVisibleWithin } from "./lib/focus-visible-within";
import { installWindowActivityState } from "./lib/window-activity";
import { queryClient } from "./lib/query-client";
import { mergeUnreadNotification, unreadNotificationsQueryKey } from "./lib/notifications";
import { playNotificationSound } from "./lib/notification-sound-player";
import { createAppRouter } from "./router";
import { TelemetryBoundary } from "./components/TelemetryBoundary";
import { CloudOnboardingGate } from "./components/CloudOnboardingGate";
import { useSettingsPolling } from "./hooks/useSettings";
import { useMoreArtifactsFollowsDeveloperMode } from "./hooks/useMoreArtifacts";
import { CloudNotificationRuntime } from "./components/CloudNotificationRuntime";
import { CloudDefaultInterfaceSync } from "./components/CloudDefaultInterfaceSync";
import { TelemetryIdentityRuntime } from "./components/TelemetryIdentityRuntime";
import { CloudSignInLinkPrompt } from "./components/CloudSignInLinkPrompt";
import { applyAnalyticsOptOut, applyRendererTelemetryPolicy, bindRendererErrorHandlers, clearRendererTelemetryQueues, initTelemetry, isDeniedEvent } from "./lib/telemetry";
import { aoBridge } from "./lib/bridge";
import { startDaemonFailureTelemetry } from "./lib/daemon-telemetry";
import { startUpdateTelemetry } from "./lib/update-telemetry";
import { startActiveTimeTracker } from "./lib/agent-switch-coachmark";
import { startSessionManagementTelemetry } from "./lib/session-management-telemetry";
import { applyPerformanceOptOut, startPerformanceTelemetry } from "./lib/performance-telemetry";
import { discardUiUsage, startUiUsageTelemetry } from "./lib/ui-usage-telemetry";
import { appI18n } from "./i18n";
import { useLocaleStore } from "./stores/locale-store";
import { useSoundNotificationsStore } from "./stores/sound-notifications-store";
import { useNotificationPreferencesStore } from "./stores/notification-preferences-store";
import { useTelemetryPolicyStore } from "./stores/telemetry-policy-store";
import { useAnalyticsOptOutStore } from "./stores/analytics-opt-out-store";

// Bind before the first render: errors during route setup and the first
// render used to fire before TelemetryBoundary's effect bound these. Captures
// made before the consent policy arrives are held by preload.
bindRendererErrorHandlers();
installFocusVisibleWithin();
installWindowActivityState();
void preloadMarkdownFonts();
const router = createAppRouter(queryClient);

// Main owns consent and only acknowledges opt-out after every live AO shell
// confirms that its in-memory renderer queues were actually purged.
aoBridge.telemetry.onClearQueues(clearRendererTelemetryQueues);
// Main decides *when* a notification sound plays; the renderer only supplies
// the speakers, since main has no audio output of its own.
aoBridge.notifications.onPlaySound(() => {
	playNotificationSound(() => aoBridge.notifications.reportSoundFailure());
});
aoBridge.telemetry.onPolicy((view) => applyRendererTelemetryPolicy(view.eventsEnabled && view.acknowledged && view.state === "applied"));

// The analytics opt-out lives in main (shared with the daemon and mobile). Apply
// it to this renderer's PostHog client at launch and whenever Settings flips it.
void aoBridge.telemetry.getAnalyticsOptOut().then((optedOut) => {
	if (!optedOut) return;
	void applyAnalyticsOptOut(true);
	applyPerformanceOptOut(true);
	discardUiUsage();
}).catch(() => undefined);
aoBridge.telemetry.onAnalyticsOptOut((optedOut) => {
	useAnalyticsOptOutStore.setState({ optedOut, loaded: true });
	void applyAnalyticsOptOut(optedOut);
	applyPerformanceOptOut(optedOut);
	// Either way the UI usage window starts over: nothing counted before an
	// opt-out is sent, and no time from while it was off is counted after.
	discardUiUsage();
});

if (import.meta.env.DEV) {
	// React's dev build adds a performance.measure per render and never clears them, so the renderer ran out of memory.
	new PerformanceObserver(() => performance.clearMeasures()).observe({ type: "measure" });
	const w = window as never as Record<string, unknown>;
	w.__qc = queryClient;
	// __testNotif("needs_input") — simulates a real notification:
	//   bell count + dock badge update immediately; dock bounces after 3s
	//   (gives you time to click away from AO so the bounce is visible)
	const testNotifTitles: Record<string, string> = {
		needs_input: "Agent needs your input",
		ready_to_merge: "Ready to merge",
		pr_merged: "PR merged",
		pr_closed_unmerged: "PR closed",
	};
	w.__testNotif = async (
		type: "needs_input" | "ready_to_merge" | "pr_merged" | "pr_closed_unmerged" = "needs_input",
	) => {
		const key = unreadNotificationsQueryKey;
		const id = `test-${Date.now()}`;
		// Freeze the query so window-focus refetch doesn't wipe test data
		queryClient.setQueryDefaults(key, { staleTime: 60_000 });
		await queryClient.cancelQueries({ queryKey: key });
		mergeUnreadNotification(queryClient, {
			id,
			type,
			title: testNotifTitles[type] ?? "Notification",
			body: "Test notification",
			createdAt: new Date().toISOString(),
			sessionId: "",
			projectId: "",
			prUrl: "",
			target: { kind: "session", sessionId: "" },
			status: "unread",
		});
		console.log("[testNotif] bell updated - click away from AO now, bounce fires in 3s");
		setTimeout(() => {
			void window.ao?.notifications.devBounce();
			// Restore normal stale time after bounce
			queryClient.setQueryDefaults(key, { staleTime: 0 });
		}, 3000);
	};
}

let sessionManagementTelemetryRetries = 0;
const bootstrapSessionManagementTelemetry = () => {
	void initTelemetry().then((enabled) => {
		if (enabled) {
			startSessionManagementTelemetry();
			startPerformanceTelemetry();
			startUiUsageTelemetry();
			return;
		}
		if (!isDeniedEvent("ao.renderer.session_management_summary") && sessionManagementTelemetryRetries++ < 12) {
			window.setTimeout(bootstrapSessionManagementTelemetry, 5_000);
		}
	});
};
bootstrapSessionManagementTelemetry();
startDaemonFailureTelemetry();
startUpdateTelemetry();
// Active use, summed across launches: the agent switch coachmark waits for 30 minutes of it.
startActiveTimeTracker();

declare module "@tanstack/react-router" {
	interface Register {
		router: typeof router;
	}
}

/** Outside the shell, so settings are read as soon as the daemon's address is known. */
function SettingsPolling() {
	useSettingsPolling();
	useMoreArtifactsFollowsDeveloperMode();
	return null;
}

async function renderApp(): Promise<void> {
	void useTelemetryPolicyStore.getState().load();
	// The persisted locale is cosmetic; do not leave a newly opened native
	// window blank while its IPC read completes. The router's pending screen
	// renders immediately, then i18n updates if the user chose another locale.
	void useLocaleStore.getState().load();
	// The sound-notifications toggle only needs to be right by the time
	// Settings renders, so it loads in the background rather than blocking mount.
	void useSoundNotificationsStore.getState().load();
	// Read early: the bell and OS alerts follow these from the first notification.
	void useNotificationPreferencesStore.getState().load();
	// Do not wrap the desktop root in StrictMode. React 19 enables per-component
	// performance tracking for that tree in development, which made common route
	// switches and drag updates spend hundreds of milliseconds recording timings.
	createRoot(document.getElementById("root") as HTMLElement).render(
		<I18nextProvider i18n={appI18n}>
			<TelemetryBoundary>
				<QueryClientProvider client={queryClient}>
					<SettingsPolling />
					<CloudNotificationRuntime />
					<TelemetryIdentityRuntime />
					<CloudDefaultInterfaceSync />
					<RouterProvider router={router} />
					<CloudSignInLinkPrompt />
					<CloudOnboardingGate />
				</QueryClientProvider>
			</TelemetryBoundary>
		</I18nextProvider>,
	);
}

void renderApp();
