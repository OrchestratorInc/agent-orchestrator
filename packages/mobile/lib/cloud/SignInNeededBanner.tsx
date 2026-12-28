import { useEffect, useState } from "react";
import { InlineBanner } from "../InlineBanner";
import type { CloudClient } from "./client";
import { CloudError } from "./errors";

const MAX_RETRIES = 6;
/** The offering feature of a control plane where a session can ask its person to sign in to something. */
export const SAVED_SIGN_INS_FEATURE = "saved-sign-ins";

export function SignInNeededBanner({ client, orgId, sessionId, version }: { client: CloudClient; orgId: string; sessionId: string; version: string }) {
	const [name, setName] = useState<string>();
	useEffect(() => {
		const abort = new AbortController();
		let retry: ReturnType<typeof setTimeout> | undefined;
		const load = (failures: number) => {
			client.listSessionSignIns(orgId, sessionId, abort.signal).then(
				({ signIns }) => { if (!abort.signal.aborted) setName(signIns.find((one) => one.state === "asked")?.name); },
				(error: unknown) => {
					if (abort.signal.aborted) return;
					const refused = error instanceof CloudError && error.status >= 400 && error.status < 500;
					setName(undefined);
					if (!refused && failures < MAX_RETRIES) retry = setTimeout(() => load(failures + 1), 1_000 * 2 ** failures);
				},
			);
		};
		load(0);
		return () => {
			abort.abort();
			clearTimeout(retry);
		};
	}, [client, orgId, sessionId, version]);
	return name ? <InlineBanner accessibilityRole="alert" tone="warning" icon="desktop" title={`Sign-in needed: ${name}`} body="Open this session in the desktop app to sign in." /> : null;
}
