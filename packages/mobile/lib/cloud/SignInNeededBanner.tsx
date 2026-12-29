import { useEffect, useState } from "react";
import { Linking } from "react-native";
import { signInLinkOf, signInShortName } from "../../../shared/cloud/sign-in-link";
import { InlineBanner } from "../InlineBanner";
import type { CloudClient } from "./client";
import { CloudError, cloudErrorMessage } from "./errors";
import type { CloudSessionSignIn } from "./types";

const MAX_RETRIES = 6;
/** The offering feature of a control plane where a session can ask its person to sign in to something. */
export const SAVED_SIGN_INS_FEATURE = "saved-sign-ins";
/** A window is open for the person, maybe in their browser. */
const OPEN_STATES = ["opening", "open", "saving", "checking"];
const PROBLEMS: Record<string, string> = {
	timed_out: "The window closed because nobody used it.",
	nothing_found: "Nothing was signed in when you pressed Done.",
	own_orchestrator_account: "You signed in with your own Orchestrator account. The agent must not hold it. Use a test account.",
	load_failed: "The sign-in did not reach the agent's desktop.",
};

export function SignInNeededBanner({ client, inBrowser, orgId, sessionId, version }: { client: CloudClient; inBrowser: boolean; orgId: string; sessionId: string; version: string }) {
	const [signIn, setSignIn] = useState<CloudSessionSignIn>();
	const [opening, setOpening] = useState<{ id: string; updatedAt?: string; state: "busy" | "opened" | "failed"; failure?: string }>();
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
	const { id, updatedAt } = signIn;
	const title = `Sign-in needed: ${signIn.name}`;
	if (signIn.problem === "not_private") return <InlineBanner accessibilityRole="alert" tone="warning" icon="desktop" title={title} body="On this machine the agent could look into the sign-in window, so signing in is not offered here." />;
	if (!inBrowser) return <InlineBanner accessibilityRole="alert" tone="warning" icon="desktop" title={title} body="Open this session in the desktop app to sign in." />;

	const name = signInShortName(signIn);
	const started = OPEN_STATES.includes(signIn.state);
	const latest = opening?.id === id && (started || opening.updatedAt === updatedAt) ? opening : undefined;
	const problem = signIn.problem && !started ? PROBLEMS[signIn.problem] ?? "The private window could not open." : undefined;
	const authorize = () => {
		setOpening({ id, updatedAt, state: "busy" });
		void (async () => {
			try {
				await Linking.openURL(signInLinkOf(client.baseUrl, await client.createSignInLink(orgId, sessionId, id)));
				setOpening({ id, updatedAt, state: "opened" });
			} catch (error) {
				setOpening({ id, updatedAt, state: "failed", failure: cloudErrorMessage(error) });
			}
		})();
	};
	return (
		<InlineBanner
			accessibilityRole="alert"
			tone="warning"
			icon="account"
			title={title}
			body={latest?.failure
				?? (latest?.state === "opened" ? "Go on in your browser. The agent continues once you are signed in."
					: started ? "The sign-in window is open. Authorize to go on with it here."
						: problem ?? `You sign in yourself, in your browser. After that, the agent can use ${name} as you.`)}
			action={`Authorize ${name}`}
			actionLabel={`Authorize ${name}, opens your browser`}
			onPress={latest?.state === "busy" ? undefined : authorize}
		/>
	);
}
