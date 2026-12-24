// expo-sharing opens the app at <its first scheme>://expo-sharing. Any of the
// app's own schemes counts (a side-by-side build has its own); web links never do.
const SHARE_LINK = /^(?:(?!https?:)[a-z][a-z0-9+.-]*:\/\/\/?|\/)expo-sharing(?:[/?#]|$)/i;

export function isShareLink(path: string): boolean {
	return SHARE_LINK.test(path);
}

function counter() {
	let open = 0;
	return {
		hold(): () => void {
			open += 1;
			let released = false;
			return () => {
				if (released) return;
				released = true;
				open -= 1;
			};
		},
		held: () => open > 0,
	};
}

const sheets = counter();
const newTaskPages = counter();

/** Marks the Share to sheet as open, so a share arriving now joins it instead of opening another. */
export const takeSharesHere = sheets.hold;
export const shareSheetOpen = sheets.held;

/** Marks a New task page as open, so the sheet hands a share to it rather than opening a second one. */
export const holdNewTaskPage = newTaskPages.hold;
export const newTaskPageOpen = newTaskPages.held;

const waitingListeners = new Set<() => void>();

/** Calls back when a share is waiting that the last read did not take, for a Share to sheet that is already open. */
export function onShareWaiting(listener: () => void): () => void {
	waitingListeners.add(listener);
	return () => {
		waitingListeners.delete(listener);
	};
}

/** Tells an open Share to sheet to read again: another share arrived. */
export function shareWaiting(): void {
	for (const listener of [...waitingListeners]) listener();
}
