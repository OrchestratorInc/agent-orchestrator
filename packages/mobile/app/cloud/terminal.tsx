import { LoadingState } from "../../lib/LoadingState";
import { useLocalSearchParams, useNavigation } from "expo-router";
import { useEffect, useLayoutEffect } from "react";
import { AppState, View } from "react-native";
import { useRefreshActions } from "../../lib/useRefreshActions";
import { shouldPoll } from "../../lib/appStatePoll";
import { useCloud } from "../../lib/cloud/CloudProvider";
import { useCloudSessionOrg } from "../../lib/cloud/sessionOrg";
import { CloudTerminalView } from "../../lib/cloud/CloudTerminalView";
import { CloudSignIn } from "../../lib/cloud/components";
import type { CloudTerminalKind } from "../../lib/cloud/types";
import { useTheme } from "../../lib/ThemeProvider";
import { Button, EmptyState } from "../../lib/ui";
import { useGlassBarInset } from "../../lib/useHeaderOverlap";

const PRESENCE_MS = 60_000;

/**
 * A cloud session's sandbox shell (or its agent's terminal), opened from the
 * session's actions menu as a local session opens its worktree shell
 * (app/shell/[handleId]), and drawn as that page is. It keeps the sandbox awake
 * while it is open: the conversation underneath stops its own heartbeat once
 * this screen covers it.
 */
export default function CloudTerminalRoute() {
	const { sessionId: rawId, kind } = useLocalSearchParams<{ sessionId: string; kind?: string }>();
	const sessionId = String(rawId ?? "");
	const terminalKind: CloudTerminalKind = kind === "agent" ? "agent" : "workspace";
	const navigation = useNavigation();
	const t = useTheme();
	const glassInset = useGlassBarInset();
	const { client, status, error, sessions, refresh } = useCloud();
	const { retry, retrying } = useRefreshActions(() => refresh().catch(() => {}));
	// The session's own organization: one shared from another lives there.
	const where = useCloudSessionOrg(sessionId);
	const session = sessions.find((item) => item.id === sessionId) ?? where.sharedProject?.sessions.find((item) => item.id === sessionId);
	const orgId = where.orgId;

	useLayoutEffect(() => {
		navigation.setOptions({ title: terminalKind === "agent" ? "Agent terminal" : "Shell" });
	}, [navigation, terminalKind]);

	useEffect(() => {
		if (!orgId || !sessionId || status !== "ready") return;
		const touch = () => {
			if (shouldPoll(AppState.currentState)) void client.touchPresence(orgId, sessionId).catch(() => {});
		};
		touch();
		const timer = setInterval(touch, PRESENCE_MS);
		return () => clearInterval(timer);
	}, [client, orgId, sessionId, status]);

	if (status === "signed-out") return <View style={{ flex: 1, backgroundColor: t.bgBase }}><CloudSignIn /></View>;
	if (!orgId) {
		return (
			<View style={{ flex: 1, justifyContent: "center", backgroundColor: t.bgBase }}>
				{status === "error" ? (
					<EmptyState
						icon="offline"
						title="Can't reach Orchestrator Cloud"
						message={error ?? undefined}
						action={<Button title="Try again" icon="refresh" loading={retrying} onPress={retry} />}
					/>
				) : (
					<LoadingState label="Opening terminal" />
				)}
			</View>
		);
	}
	return (
		<View style={{ flex: 1, paddingTop: glassInset, backgroundColor: t.bgBase }}>
			<CloudTerminalView client={client} orgId={orgId} sessionId={sessionId} kind={terminalKind} workerEpoch={session?.workerEpoch} headerMenu />
		</View>
	);
}

export { RouteErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";
