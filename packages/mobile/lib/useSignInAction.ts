import { Alert } from "react-native";
import { useAccountState } from "./account";
import { cloudErrorMessage } from "./cloud/errors";

/**
 * A Sign in button's title, spinner and press, from the account's state: busy
 * only while a sign-in is under way in front of the person, and back in the
 * app with one still open in the browser (Android), a press continues it.
 */
export function useSignInAction(signIn: (options?: { resume?: boolean }) => Promise<unknown>, title = "Sign in") {
	const state = useAccountState();
	const waiting = state.kind === "signing-in" && !!state.waitingForBrowser;
	return {
		title: waiting ? "Continue signing in" : title,
		loading: state.kind === "signing-in" && !waiting,
		onPress: () => { void signIn(waiting ? { resume: true } : undefined).catch((error: unknown) => Alert.alert("Couldn't sign in", cloudErrorMessage(error))); },
	};
}
