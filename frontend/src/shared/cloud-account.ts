// The identity provider that minted the active cloud session. "workos" is the
// production AuthKit path; "local" is the dev-only email/password path used to
// sign into a loopback Docker control plane running AO_CLOUD_LOCAL_AUTH (see
// main/cloud-auth-local.ts). Local sessions are gated to unpackaged/dev builds
// against a 127.0.0.1/localhost control plane and never reach production users.
export type CloudAuthProvider = "workos" | "local";

export interface CloudOrganization {
	id: string;
	slug: string;
	displayName: string;
	role: string;
}

export interface CloudAccount {
	authProvider: CloudAuthProvider;
	user: {
		id: string;
		email: string;
		displayName: string;
		/** Profile picture from the identity provider (Google, GitHub), when it has one. */
		avatarUrl?: string;
	};
	/** Organizations the user belongs to. Populated by the local provider; omitted by WorkOS. */
	organizations?: CloudOrganization[];
	storedAt: string;
}

/**
 * What a sign-in that just completed hands the renderer once, next to its
 * account. Not part of the account, and never stored.
 */
export interface CloudSignInContext {
	/**
	 * The visitor's PostHog distinct id from the orchestrator.inc website. Its
	 * sign-in return page adds it only for visitors who accepted analytics there,
	 * so the desktop app can link that website visit to the account.
	 */
	webDistinctId?: string;
	/**
	 * That visit's first touch (where the visitor first came from), as the
	 * website recorded it in the same cookie. Only with `webDistinctId`.
	 */
	webFirstTouch?: WebFirstTouch;
}

/**
 * The website's first-touch properties the return page may pass on, under the
 * names the website records them with (ao-landing launch/registration.ts).
 */
export const WEB_FIRST_TOUCH_KEYS = [
	"first_touch_source",
	"first_touch_source_detail",
	"first_touch_medium",
	"first_touch_campaign",
	"first_touch_content",
	"first_touch_referring_domain",
	"first_touch_landing_path",
	"first_touch_redirected_from",
	"first_touch_in_app_browser",
	"first_touch_date",
] as const;

export type WebFirstTouchKey = (typeof WEB_FIRST_TOUCH_KEYS)[number];
export type WebFirstTouch = Partial<Record<WebFirstTouchKey, string>>;

// The same rule the website's return page applies: at most 200 of the
// characters its channel names, domains, paths, UTM slugs and dates use. An
// email, markup or anything typed into a form cannot pass.
const WEB_FIRST_TOUCH_VALUE_PATTERN = /^[A-Za-z0-9 ._:/~%+-]{1,200}$/;
const WEB_FIRST_TOUCH_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The website first touch among `read`'s values: only the known keys, only
 * plain values, and a day-only date. Undefined when none is left.
 */
export function pickWebFirstTouch(read: (key: WebFirstTouchKey) => unknown): WebFirstTouch | undefined {
	const picked: WebFirstTouch = {};
	for (const key of WEB_FIRST_TOUCH_KEYS) {
		const value = read(key);
		if (typeof value !== "string" || !WEB_FIRST_TOUCH_VALUE_PATTERN.test(value)) continue;
		if (key === "first_touch_date" && !WEB_FIRST_TOUCH_DATE_PATTERN.test(value)) continue;
		picked[key] = value;
	}
	return Object.keys(picked).length > 0 ? picked : undefined;
}

/**
 * A completed sign-in's context, with the account it signed in, held in main
 * until the renderer takes it (once): on the session notification, or when it
 * mounts if the sign-in link was what started the app.
 */
export interface CloudPendingSignIn {
	account: CloudAccount;
	signIn: CloudSignInContext;
}

// The shape the website's return page itself enforces. The placeholder ids
// PostHog never merges are refused too: a link joins two people for good.
const WEB_DISTINCT_ID_PATTERN = /^[A-Za-z0-9._$:-]{1,200}$/;
const NOT_A_VISITOR_ID = new Set([
	"anonymous",
	"guest",
	"distinctid",
	"distinct_id",
	"id",
	"not_authenticated",
	"email",
	"undefined",
	"true",
	"false",
	"null",
	"0",
	"nan",
	"none",
	"nil",
	"$posthog_cookieless",
]);

/** Whether a value is a website visitor id the desktop app may link. */
export function isWebDistinctId(value: unknown): value is string {
	return typeof value === "string" && WEB_DISTINCT_ID_PATTERN.test(value) && !NOT_A_VISITOR_ID.has(value.toLowerCase());
}
