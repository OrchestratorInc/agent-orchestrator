import { AoError } from "../telemetry/ao-error";

/** The offering feature of a control plane where a person can sign in for an agent in any browser. */
export const SIGN_IN_LINKS_FEATURE = "sign-in-links";

/** The sign-in link in a control plane's answer. Throws for any that is not on that control plane. */
export function signInLinkOf(baseUrl: string, { url }: { url: string }): string {
	const page = `${baseUrl.replace(/\/+$/, "")}/sign-in/`;
	if (!url.startsWith(page) || !/^[\w-]+$/.test(url.slice(page.length))) throw new AoError("SIGN_IN_LINK_REFUSED", "The sign-in link is not on this Orchestrator Cloud.");
	return url;
}

/** "npm" for the command "npm login --registry=…". */
export const signInShortName = ({ kind, name }: { kind?: string; name: string }) => (kind === "command" ? name.split(" ")[0]! : name);
