import type posthog from "posthog-js/dist/module.full.no-external";

type ReplayControls = Pick<typeof posthog, "set_config" | "stopSessionRecording">;
type ReplayClient = ReplayControls & Pick<typeof posthog, "startSessionRecording" | "onFeatureFlags"> & {
	isFeatureEnabled: (key: string, options: { send_event: false }) => boolean | undefined;
};

export const SESSION_REPLAY_FLAG = "ao-masked-session-replay";

export function stopSessionReplay(client: ReplayControls): void {
	client.set_config({ disable_session_recording: true });
	client.stopSessionRecording();
}

/** Missing/unloaded flags and builds without the official release stamp (local, fork, dev) fail closed. Never override sampling. */
export function bindSessionReplay(client: ReplayClient, release: boolean, analyticsEnabled: () => boolean): () => void {
	const update = () => {
		if (release && analyticsEnabled() && client.isFeatureEnabled(SESSION_REPLAY_FLAG, { send_event: false }) === true) {
			client.startSessionRecording();
		} else {
			stopSessionReplay(client);
		}
	};
	update();
	return client.onFeatureFlags((_flags, _variants, context) => {
		if (context?.errorsLoading) stopSessionReplay(client);
		else update();
	});
}

/** rrweb has already masked DOM data. Do not traverse, trim or rewrite its payload. */
export function sanitizeReplaySnapshot<T extends { properties: Record<string, unknown> }>(event: T): T {
	if ("$current_url" in event.properties) event.properties.$current_url = "app://renderer/";
	const snapshots = event.properties.$snapshot_data;
	if (Array.isArray(snapshots)) {
		for (const snapshot of snapshots) {
			// rrweb Meta (4) is the only event containing the page URL.
			if (snapshot?.type === 4 && snapshot.data && typeof snapshot.data === "object") {
				snapshot.data.href = "app://renderer/";
			}
		}
	}
	return event;
}
