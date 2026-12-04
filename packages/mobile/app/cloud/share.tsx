import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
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

/**
 * Opens a Cloud session or project someone shared: a link opened from outside
 * the app (ao-app://share/…, through the system redirect), or one pasted here,
 * as the desktop's Open a shared session. Redeeming gives this person their own
 * access, so it then lists under Shared with you; the session opens at once,
 * in place of this page.
 */
export default function OpenShareLinkRoute() {
	const router = useRouter();
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const { link } = useLocalSearchParams<{ link?: string }>();
	const { status, client, refreshShared } = useCloud();
	const [text, setText] = useState(link ?? "");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const autoOpened = useRef<string | undefined>(undefined);
	const ready = status === "ready";

	const open = async (value: string) => {
		const target = parseShareLink(value);
		if (!target) {
			setError(SHARE_LINK_COPY.invalid);
			return;
		}
		setBusy(true);
		setError("");
		let shared: CloudSharedProject;
		try {
			shared = (await client.redeemShareLink(redeemBody(target))).shared;
		} catch (cause) {
			setBusy(false);
			setError(shareLinkErrorMessage(cause, target));
			return;
		}
		haptics.success();
		// The list under Shared with you picks it up in the background.
		void refreshShared().catch(() => undefined);
		const orgId = shared.project.orgId;
		if (shared.sessionId) router.replace({ pathname: "/session/[id]", params: { id: shared.sessionId, projectId: shared.project.id, hostId: CLOUD_HOST_ID, orgId } });
		else router.replace({ pathname: "/project/[id]", params: { id: shared.project.id, hostId: CLOUD_HOST_ID, orgId } });
	};
	const openRef = useRef(open);
	openRef.current = open;

	// A link from outside the app opens at once, after sign-in if that comes first;
	// the page shows only what happened.
	useEffect(() => {
		if (!link || !ready || autoOpened.current === link) return;
		autoOpened.current = link;
		setText(link);
		void openRef.current(link);
	}, [link, ready]);

	const header = <Stack.Screen options={{ title: SHARE_LINK_COPY.title }} />;
	if (status === "signed-out") return <>{header}<CloudSignIn /></>;
	if (!ready && status !== "error") return <>{header}<View style={styles.center}><Spinner size="large" accessibilityLabel="Loading" /></View></>;

	const canOpen = ready && text.trim().length > 0 && !busy;
	return (
		<>
			{header}
			<ScrollView style={styles.screen} contentInsetAdjustmentBehavior="automatic" keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
				<Text style={styles.description}>{SHARE_LINK_COPY.description}</Text>
				<TextInput
					autoFocus={!link}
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
