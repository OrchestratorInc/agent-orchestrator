import { useRouter } from "expo-router";
import { useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { AppSymbol } from "../AppSymbol";
import { useCloud } from "../cloud/CloudProvider";
import { PLAN_DESKTOP_NOTE } from "../cloud/plan";
import { LoadingState } from "../LoadingState";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { iconSize, radius, space, type } from "../tokens";
import { Button } from "../ui";
import { useSignInAction } from "../useSignInAction";
import { CLOUD_AGENT_NEEDED_TEXT } from "./ensureChat";

/** What Cloud still needs before an orchestrator can be made in it. */
export type CloudReadiness = "ready" | "loading" | "signIn" | "failed" | "plan" | "agent";

/** In place of Cloud's repos until it can hold an orchestrator, as desktop's CloudGate. */
export function CloudGate({ readiness }: { readiness: Exclude<CloudReadiness, "ready"> }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const router = useRouter();
	const { signIn, refresh } = useCloud();
	const signInAction = useSignInAction(signIn, "Sign in to Orchestrator");
	const [retrying, setRetrying] = useState(false);
	const retry = () => {
		setRetrying(true);
		void refresh().catch(() => {}).finally(() => setRetrying(false));
	};
	if (readiness === "loading" && !retrying) return <View style={styles.loading}><LoadingState label="Loading Orchestrator Cloud" /></View>;
	return (
		<View testID="orchestrator-cloud-gate" style={styles.card}>
			<AppSymbol name="cloud" size={iconSize.xl} color={t.textTertiary} />
			<Text style={styles.text}>
				{readiness === "signIn" ? "Sign in to Orchestrator Cloud to give each agent its own hosted sandbox."
					: readiness === "plan" ? `Your Orchestrator Cloud plan doesn't include orchestrators. ${PLAN_DESKTOP_NOTE}`
						: readiness === "agent" ? CLOUD_AGENT_NEEDED_TEXT
							: "Couldn't reach Orchestrator Cloud."}
			</Text>
			{readiness === "signIn" ? <Button {...signInAction} /> : readiness === "plan" ? null : readiness === "agent" ? <Button title="Connect an agent" onPress={() => router.push("/settings/cloud")} />
				: <Button title="Try again" variant="secondary" loading={retrying} onPress={retry} />}
		</View>
	);
}

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		loading: { paddingVertical: space.xl, alignItems: "center" },
		card: { alignItems: "center", gap: space.md, paddingHorizontal: space.xl, paddingVertical: space.xl, borderRadius: radius.md, backgroundColor: t.bgSurface },
		text: { fontFamily: "DMSans_400Regular", color: t.textSecondary, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight, textAlign: "center" },
	});
