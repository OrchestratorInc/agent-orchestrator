// The vault item a login request's card saved, kept per request so a card
// that remounts (the chat card handing over to the session dock, say) resends
// only the decision instead of saving the login twice. Only the item id is
// kept, never the password; entries go once their request is no longer pending.

const savedByRequest = new Map<string, string>();

export function savedLoginFor(requestId: string): string | undefined {
	return savedByRequest.get(requestId);
}

export function rememberSavedLogin(requestId: string, itemId: string): void {
	savedByRequest.set(requestId, itemId);
}

/** Forget every request that is no longer pending. */
export function pruneSavedLogins(pendingIds: Iterable<string>): void {
	const pending = new Set(pendingIds);
	for (const id of savedByRequest.keys()) {
		if (!pending.has(id)) savedByRequest.delete(id);
	}
}
