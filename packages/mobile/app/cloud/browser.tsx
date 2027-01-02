import { LoadingState } from "../../lib/LoadingState";
import { useLocalSearchParams, useNavigation } from "expo-router";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AppState, View } from "react-native";
import { useRefreshActions } from "../../lib/useRefreshActions";
import { getAccountAccessToken } from "../../lib/account";
import { shouldPoll } from "../../lib/appStatePoll";
import { CloudBrowserTransport } from "../../lib/cloud/cloudBrowserTransport";
import { useCloud } from "../../lib/cloud/CloudProvider";
import { CloudSignIn } from "../../lib/cloud/components";
import { CLOUD_API_BASE_URL } from "../../lib/cloud/config";
import { useCloudSessionOrg } from "../../lib/cloud/sessionOrg";
import { browserAddress } from "../../lib/preview/browserAddress";
import { BrowserHeaderTitle } from "../../lib/preview/BrowserHeaderTitle";
import { BrowserLivePane } from "../../lib/preview/BrowserLivePane";
import { useTheme } from "../../lib/ThemeProvider";
import { Button, EmptyState } from "../../lib/ui";
import { useGlassBarInset } from "../../lib/useHeaderOverlap";

const PRESENCE_MS = 60_000;

const subscribeAppState = (listener: (state: string) => void) => {
	const subscription = AppState.addEventListener("change", listener);
	return () => subscription.remove();
};

/**
 * A cloud session's agent browser, opened from the session's actions menu. It
 * streams the sandbox's browser through the control plane's relay into the
 * same pane a desktop's browser shows in. The sandbox starts its browser on the
 * first view, and the stream closes in the background so it can idle out.
 */
export default function CloudBrowserRoute() {
	const { sessionId: rawId } = useLocalSearchParams<{ sessionId: string }>();
	const sessionId = String(rawId ?? "");
	const navigation = useNavigation();
	const t = useTheme();
	const glassInset = useGlassBarInset();
	const { client, status, error, refresh } = useCloud();
	const { retry, retrying } = useRefreshActions(() => refresh().catch(() => {}));
	// The session's own organization, as the terminal finds it: one in another of
	// this person's organizations, or shared from one, isn't in the active one.
	const orgId = useCloudSessionOrg(sessionId).orgId;
	const [pageTitle, setPageTitle] = useState<string>();
	const [pageURL, setPageURL] = useState<string>();
	const address = browserAddress(pageURL);
	// The pane fills this in while its browser can take an address, and says
	// when that changes: until then the title is not a button.
	const openURLRef = useRef<(() => void) | null>(null);
	const openURL = useCallback(() => openURLRef.current?.(), []);
	const [canOpenURL, setCanOpenURL] = useState(false);

	useLayoutEffect(() => {
		const title = pageTitle ?? address ?? "Browser";
		navigation.setOptions({
			title,
			// The site under the title, so a person sees where they are before
			// typing into it. One header action: the browser's menu.
			// Tapping it opens "Open URL…" on the page's address.
			headerTitle: () => <BrowserHeaderTitle title={title} address={address !== title ? address : undefined} actions={1} onPress={canOpenURL ? openURL : undefined} />,
		});
	}, [navigation, pageTitle, address, openURL, canOpenURL]);

	useEffect(() => {
		if (!orgId || !sessionId || status !== "ready") return;
		const touch = () => {
			if (shouldPoll(AppState.currentState)) void client.touchPresence(orgId, sessionId).catch(() => {});
		};
		touch();
		const timer = setInterval(touch, PRESENCE_MS);
		return () => clearInterval(timer);
	}, [client, orgId, sessionId, status]);

	const transport = useMemo(() => orgId
		? () => new CloudBrowserTransport({ baseUrl: CLOUD_API_BASE_URL, orgId, sessionId, getToken: getAccountAccessToken, subscribeAppState })
		: undefined, [orgId, sessionId]);
	const onTitle = useCallback((title: string | undefined) => setPageTitle(title), []);
	const onAddress = useCallback((url: string | undefined) => setPageURL(url), []);

	if (status === "signed-out") return <View style={{ flex: 1, backgroundColor: t.bgBase }}><CloudSignIn /></View>;
	if (!transport) {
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
					<LoadingState label="Opening browser" />
				)}
			</View>
		);
	}
	return (
		<View style={{ flex: 1, paddingTop: glassInset, backgroundColor: t.bgBase }}>
			<BrowserLivePane sessionID={sessionId} transport={transport} browserName="agent browser" onTitle={onTitle} onAddress={onAddress} openURLRef={openURLRef} onCanOpenURL={setCanOpenURL} />
		</View>
	);
}

export { RouteErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";
