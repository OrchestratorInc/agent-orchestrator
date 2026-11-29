import { Alert } from "react-native";
import { useAccountState } from "./account";
import { useCloud } from "./cloud/CloudProvider";
import { cloudErrorMessage } from "./cloud/errors";
import { InlineBanner } from "./InlineBanner";

/**
 * WorkOS ended this phone's session. Its machines are still here, so nothing
 * else on the board would say so: Cloud workers just stop showing. Says it
 * once, at the top of the board, with the way back.
 */
export function AccountExpiredBanner() {
	const state = useAccountState();
	const { signIn } = useCloud();
	const signingInAgain = state.kind === "signing-in" && !!state.account;
	if (state.kind !== "expired" && !signingInAgain) return null;
	return (
		<InlineBanner
			tone="warning"
			icon="account"
			title="Your Orchestrator session expired"
			action={signingInAgain ? "Signing in…" : "Sign in"}
			onPress={signingInAgain ? undefined : () => { void signIn().catch((error: unknown) => Alert.alert("Couldn't sign in", cloudErrorMessage(error))); }}
			accessibilityRole="alert"
		/>
	);
}
