/** Kinds a user can Allow. Any other kind (one a newer daemon added) can only be denied here. */
const ALLOWABLE_KINDS = new Set(["browser-action", "credential-use"]);

/**
 * Whether this app may offer Allow for a request. A login request is answered
 * in its own form, and a kind this app does not know can only be denied: the
 * daemon refuses an Allow it does not expect. A daemon too old to name the
 * kind sent only browser actions.
 */
export function canAllowApproval(request: { kind?: string }): boolean {
	return !request.kind || ALLOWABLE_KINDS.has(request.kind);
}
