import { useEffect, useState } from "react";
import { Linking } from "react-native";
import { signInLinkOf, signInShortName } from "../../../shared/cloud/sign-in-link";
import { InlineBanner } from "../InlineBanner";
import type { CloudClient } from "./client";
import { CloudError } from "./errors";
import type { CloudSessionSignIn } from "./types";

const MAX_RETRIES = 6;
/** The offering feature of a control plane where a session can ask its person to sign in to something. */
export const SAVED_SIGN_INS_FEATURE = "saved-sign-ins";
/** A window is open for the person, maybe in their browser. */
const OPEN_STATES = ["opening", "open", "saving", "checking"];

export function SignInNeededBanner({ client, inBrowser, orgId, sessionId, version }: { client: CloudClient; inBrowser: boolean; orgId: string; sessionId: string; version: string }) {
	const [signIn, setSignIn] = useState<CloudSessionSignIn>();
	const [opening, setOpening] = useState<{ id: string; state: "busy" | "opened" | "failed" }>();
	useEffect(() => {
		const abort = new AbortController();
		let retry: ReturnType<typeof setTimeout> | undefined;
		const load = (failures: number) => {
			client.listSessionSignIns(orgId, sessionId, abort.signal).then(
				({ signIns }) => {
					if (abort.signal.aborted) return;
					setSignIn((inBrowser ? signIns.find((one) => OPEN_STATES.includes(one.state)) : undefined) ?? signIns.find((one) => one.state === "asked"));
				},
				(error: unknown) => {
					if (abort.signal.aborted) return;
					const refused = error instanceof CloudError && error.status >= 400 && error.status < 500;
					setSignIn(undefined);
					if (!refused && failures < MAX_RETRIES) retry = setTimeout(() => load(failures + 1), 1_000 * 2 ** failures);
				},
			);
		};
		load(0);
		return () => {
			abort.abort();
			clearTimeout(retry);
		};
	}, [client, inBrowser, orgId, sessionId, version]);
	if (!signIn) return null;
	const { id } = signIn;
	const title = `Sign-in needed: ${signIn.name}`;
	if (signIn.problem === "not_private") return <InlineBanner accessibilityRole="alert" tone="warning" icon="desktop" title={title} body="On this machine the agent could look into the sign-in window, so signing in is not offered here." />;
	if (!inBrowser) return <InlineBanner accessibilityRole="alert" tone="warning" icon="desktop" title={title} body="Open this session in the desktop app to sign in." />;

	const name = signInShortName(signIn);
	const state = opening?.id === id ? opening.state : undefined;
	const authorize = () => {
		setOpening({ id, state: "busy" });
		void (async () => {
			try {
				await Linking.openURL(signInLinkOf(client.baseUrl, await client.createSignInLink(orgId, sessionId, id)));
				setOpening({ id, state: "opened" });
			} catch {
				setOpening({ id, state: "failed" });
			}
		})();
	};
	return (
		<InlineBanner
			accessibilityRole="alert"
			tone="warning"
			icon="account"
			title={title}
			body={state === "failed" ? "The sign-in page could not open. Try again."
				: state === "opened" ? "Go on in your browser. The agent continues once you are signed in."
					: `You sign in yourself, in your browser. After that, the agent can use ${name} as you.`}
			action={`Authorize ${name}`}
			actionLabel={`Authorize ${name}, opens your browser`}
			onPress={state === "busy" ? undefined : authorize}
		/>
	);
}
