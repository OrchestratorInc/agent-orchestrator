import { LoadingState } from "../../lib/LoadingState";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { Alert, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { CloudSignIn } from "../../lib/cloud/components";
import { useCloud } from "../../lib/cloud/CloudProvider";
import { CLOUD_HOST_ID } from "../../lib/cloud/mapping";
import { parseShareLink, SHARE_LINK_COPY, shareLinkErrorMessage, type ShareLinkTarget } from "../../lib/cloud/shareLinks";
import type { CloudSharedProject } from "../../lib/cloud/types";
import { haptics } from "../../lib/haptics";
import { Spinner } from "../../lib/Spinner";
import { textSelectionColors } from "../../lib/textSelection";
import type { Theme } from "../../lib/theme";
import { useTheme, useThemedStyles } from "../../lib/ThemeProvider";
import { font, radius, space, type } from "../../lib/tokens";
import { Button } from "../../lib/ui";

export { RouteErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";

/** How long a link may take to open before a spinner says it is still opening. */
const SPINNER_DELAY_MS = 400;

/**
 * Opens a Cloud session or project someone shared, as the desktop's Open a
 * shared session. Redeeming gives this person their own access, so it then
 * lists under Shared with you, and the session opens in this page's place.
 *
 * - `link`: a link opened from outside the app (ao-app://share/…, through the
 *   system redirect). It opens in place, over whatever was on screen, with no
 *   page of its own; a link that can't open says why in an alert.
 * - `pending`: a link to open once Cloud is signed in, on the paste page.
 * - neither: the paste page, from Settings.
 */
export default function OpenShareLinkRoute() {
	const { link, pending } = useLocalSearchParams<{ link?: string; pending?: string }>();
	return link ? <OpenLinkInPlace link={link} /> : <PasteShareLink pending={pending} />;
}

/** Redeems a link and opens what it shares in this page's place; the error to show when it can't. */
function useRedeemShareLink() {
	const router = useRouter();
	const { client, refreshShared } = useCloud();
	// A page left while its link redeems (Back) doesn't open the session later.
	const left = useRef(false);
	useEffect(() => () => { left.current = true; }, []);
	return async (value: string): Promise<string | undefined> => {
		const target = parseShareLink(value);
		if (!target) return SHARE_LINK_COPY.invalid;
		let shared: CloudSharedProject;
		try {
			shared = (await client.redeemShareLink(redeemBody(target))).shared;
		} catch (cause) {
			return shareLinkErrorMessage(cause, target);
		}
		// The list under Shared with you picks it up in the background.
		void refreshShared().catch(() => undefined);
		if (left.current) return undefined;
		haptics.success();
		const orgId = shared.project.orgId;
		if (shared.sessionId) router.replace({ pathname: "/session/[id]", params: { id: shared.sessionId, projectId: shared.project.id, hostId: CLOUD_HOST_ID, orgId } });
		else router.replace({ pathname: "/project/[id]", params: { id: shared.project.id, hostId: CLOUD_HOST_ID, orgId } });
		return undefined;
	};
}

/**
 * A link opened from outside the app. The route is a clear overlay (see the
 * root layout), so the screen underneath stays until the session slides in;
 * only a slow redeem shows a spinner. Signing in first, or a Cloud that can't
 * be reached, hands the link to the paste page, which can show either.
 */
function OpenLinkInPlace({ link }: { link: string }) {
	const router = useRouter();
	const styles = useThemedStyles(makeStyles);
	const { status } = useCloud();
	const redeem = useRedeemShareLink();
	const started = useRef(false);
	const [slow, setSlow] = useState(false);

	useEffect(() => {
		const timer = setTimeout(() => setSlow(true), SPINNER_DELAY_MS);
		return () => clearTimeout(timer);
	}, []);

	useEffect(() => {
		if (started.current) return;
		if (status === "signed-out" || status === "error") {
			started.current = true;
			router.replace({ pathname: "/cloud/share", params: { pending: link } });
			return;
		}
		if (status !== "ready") return;
		started.current = true;
		void redeem(link).then((error) => {
			if (!error) return;
			haptics.error();
			const leave = () => { if (router.canGoBack()) router.back(); else router.replace("/"); };
			Alert.alert(SHARE_LINK_COPY.cantOpen, error, [{ text: "OK", onPress: leave }], { cancelable: true, onDismiss: leave });
		});
	}, [link, redeem, router, status]);

	return (
		<View style={styles.overlay} testID="share-link-opening">
			{slow ? <View style={styles.badge}><Spinner size="large" accessibilityLabel={SHARE_LINK_COPY.opening} /></View> : null}
		</View>
	);
}

/** The paste page: a link typed or pasted here, or one handed over to open after sign-in. */
function PasteShareLink({ pending }: { pending?: string }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const { status } = useCloud();
	const redeem = useRedeemShareLink();
	const [text, setText] = useState(pending ?? "");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	// A handed-over link opens behind a spinner, not in the form; the form shows only if it fails.
	const [autoOpening, setAutoOpening] = useState(Boolean(pending));
	const autoOpened = useRef<string | undefined>(undefined);
	const ready = status === "ready";

	const open = async (value: string) => {
		setBusy(true);
		setError("");
		const failure = await redeem(value);
		if (failure) {
			haptics.error();
			setError(failure);
		}
		setBusy(false);
		setAutoOpening(false);
	};
	const openRef = useRef(open);
	openRef.current = open;

	useEffect(() => {
		if (!pending || !ready || autoOpened.current === pending) return;
		autoOpened.current = pending;
		void openRef.current(pending);
	}, [pending, ready]);
	// Cloud unreachable: the form shows why, with the link ready to try again.
	useEffect(() => {
		if (status === "error") setAutoOpening(false);
	}, [status]);

	const header = <Stack.Screen options={{ title: SHARE_LINK_COPY.title }} />;
	if (status === "signed-out") return <>{header}<CloudSignIn /></>;
	if ((!ready && status !== "error") || autoOpening) {
		return <>{header}<View style={styles.center}><LoadingState label={SHARE_LINK_COPY.opening} /></View></>;
	}

	const canOpen = ready && text.trim().length > 0 && !busy;
	return (
		<>
			{header}
			<ScrollView style={styles.screen} contentInsetAdjustmentBehavior="automatic" keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
				<Text style={styles.description}>{SHARE_LINK_COPY.description}</Text>
				<TextInput
					autoFocus={!pending}
					value={text}
					onChangeText={(next) => { setText(next); setError(""); }}
					accessibilityLabel={SHARE_LINK_COPY.label}
					placeholder={SHARE_LINK_COPY.placeholder}
					placeholderTextColor={t.textFaint}
					{...textSelectionColors(t)}
					autoCapitalize="none"
					autoCorrect={false}
					spellCheck={false}
					keyboardType="url"
					returnKeyType="go"
					editable={!busy}
					onSubmitEditing={() => { if (canOpen) void open(text); }}
					style={styles.input}
					testID="share-link-input"
				/>
				{error || !ready ? <Text accessibilityRole="alert" style={styles.error}>{error || SHARE_LINK_COPY.signInFirst}</Text> : null}
				<Button title={SHARE_LINK_COPY.open} loading={busy} disabled={!canOpen} onPress={() => void open(text)} style={styles.button} />
			</ScrollView>
		</>
	);
}

function redeemBody(target: ShareLinkTarget): ShareLinkTarget {
	return "code" in target ? { code: target.code } : { orgId: target.orgId, token: target.token };
}

const makeStyles = (t: Theme) => StyleSheet.create({
	overlay: { flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: "transparent" },
	badge: {
		padding: space.xl,
		borderRadius: radius.lg,
		borderCurve: "continuous",
		backgroundColor: t.bgElevated,
		borderWidth: StyleSheet.hairlineWidth,
		borderColor: t.borderDefault,
	},
	screen: { flex: 1, backgroundColor: t.bgBase },
	center: { flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: t.bgBase },
	content: { padding: space.lg, gap: space.md },
	description: { fontFamily: font.regular, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight, color: t.textSecondary },
	input: {
		minHeight: 44,
		paddingHorizontal: space.md,
		paddingVertical: space.sm,
		borderRadius: radius.md,
		borderCurve: "continuous",
		borderWidth: StyleSheet.hairlineWidth,
		borderColor: t.borderDefault,
		backgroundColor: t.bgElevated,
		color: t.textPrimary,
		fontFamily: font.mono,
		fontSize: type.footnote.fontSize,
	},
	error: { fontFamily: font.regular, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, color: t.red },
	button: { alignSelf: "flex-end" },
});
