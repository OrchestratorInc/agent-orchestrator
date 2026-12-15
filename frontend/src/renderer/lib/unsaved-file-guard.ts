// The session view with edited Cloud files registers how to ask about them;
// macOS ⌘Q asks that instead of the plain "Quit AO?", so Save is offered at
// quit. Resolves whether the quit may go on.
type UnsavedFileQuitGuard = () => Promise<boolean>;

let guard: UnsavedFileQuitGuard | null = null;

/** Registers the guard; returns its removal, which leaves a newer guard in place. */
export function setUnsavedFileQuitGuard(next: UnsavedFileQuitGuard): () => void {
	guard = next;
	return () => {
		if (guard === next) guard = null;
	};
}

export function unsavedFileQuitGuard(): UnsavedFileQuitGuard | null {
	return guard;
}
