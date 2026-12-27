import { useEffect, useState } from "react";
import { InlineBanner } from "../InlineBanner";
import type { CloudClient } from "./client";

export function SignInNeededBanner({ client, orgId, sessionId, version }: { client: CloudClient; orgId: string; sessionId: string; version: string }) {
	const [name, setName] = useState<string>();
	useEffect(() => {
		const abort = new AbortController();
		client.listSessionSignIns(orgId, sessionId, abort.signal).then(
			({ signIns }) => { if (!abort.signal.aborted) setName(signIns.find((one) => one.state === "asked")?.name); },
			() => { if (!abort.signal.aborted) setName(undefined); },
		);
		return () => abort.abort();
	}, [client, orgId, sessionId, version]);
	return name ? <InlineBanner accessibilityRole="alert" tone="warning" icon="desktop" title={`Sign-in needed: ${name}`} body="Open this session in the desktop app to sign in." /> : null;
}
