/** One exact task a Cloud session asks to run on a machine of its owner's (contracts/cloud). */
export type ComputerRequest = {
	id: string;
	orgId: string;
	sessionId: string;
	hostId: string;
	action: "start" | "message";
	digest: string;
	state: "waiting" | "allowed" | "denied";
	signedOut: boolean;
	/** Only on one request: its machine can't be reached now. */
	offline?: boolean;
	signIn?: "pending" | "done" | "wrong_account" | "expired" | "failed";
	outsideFeedback: boolean;
	askedAt: string;
	expiresAt: string;
	computer: string;
	sessionName: string;
	projectName: string;
	target: string;
	harness?: string;
	model?: string;
	effort?: string;
	branch?: string;
	displayName?: string;
	text: string;
};

export type ComputerSignInLink = { url: string; code: string; expiresAt: string };

export const COMPUTER_REQUESTS_PATH = "/api/cloud/v1/me/computer-requests";
/** How often an app asks while no stream tells it of changes. */
export const COMPUTER_REQUESTS_FALLBACK_POLL_MS = 30_000;
/** AO Cloud writes to an open stream every 15 s at least, so one this silent is a dead connection. */
export const COMPUTER_REQUESTS_STREAM_SILENT_MS = 45_000;
/** How often to ask how the sign-in of a link on screen goes: only the machine knows, and nothing tells. */
export const COMPUTER_SIGN_IN_POLL_MS = 3_000;
/** How often to ask an AO Cloud that has no such route whether it does now. */
export const COMPUTER_REQUESTS_ABSENT_POLL_MS = 10 * 60_000;

/** An AO Cloud without local hands has no route for these. */
export const computerRequestsAbsent = (status: number) => status === 404 || status === 501;

/** What the owner should see next: a task to answer, else one they allowed that has not run. */
export function nextComputerRequest(requests: readonly ComputerRequest[]): ComputerRequest | undefined {
	return requests.find((request) => request.state === "waiting") ?? requests.find((request) => request.state === "allowed");
}

/** Whether a request's sign-in link may still be used, as last read. */
export function signInPending(request: Pick<ComputerRequest, "signedOut" | "signIn"> | undefined): boolean {
	return !request || (request.signedOut && (request.signIn === undefined || request.signIn === "pending" || request.signIn === "done"));
}

/** The details that change what runs, beside its text. */
export function computerRequestDetails(request: ComputerRequest): string {
	return [request.displayName && `“${request.displayName}”`, request.harness, request.model, request.effort, request.branch].filter(Boolean).join(" · ");
}

/** The site a sign-in link opens, or null for a link the app must not open. */
export function signInLinkSite(link: ComputerSignInLink): string | null {
	try {
		const url = new URL(link.url);
		if (!link.code || url.protocol !== "https:" || url.username || url.password) return null;
		if (url.searchParams.get("user_code")?.toUpperCase() !== link.code.toUpperCase()) return null;
		return url.hostname;
	} catch {
		return null;
	}
}
