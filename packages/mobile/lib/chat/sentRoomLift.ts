/**
 * How much of a just-sent message's room (see `sentTurnRoom`) the keyboard
 * covers instead of lifting the conversation by it. The room is laid out for a
 * closed keyboard, so lifted by the whole keyboard, the message it holds near
 * the top went out of view above an empty screen.
 */
export type SentRoomLift = {
	/** The room's part still empty below the turn's last row. */
	setBlank(blank: number): void;
	/** Whether the list rests at its end, where the blank is on screen. */
	setFollowing(following: boolean): void;
	/** The keyboard's height as it opens (0 once it has closed). */
	setKeyboard(height: number): void;
	/** A send that kept the keyboard laid its room out above it: nothing left for the keyboard to cover. */
	release(): void;
	/** The room the keyboard may cover; what the list takes off its lift. */
	covered(): number;
	/** What the open keyboard covers, of a lift that is its height less `offset`; 0 while it is closed. */
	coveredBy(offset: number): number;
	/** Whether the open keyboard covers room, so the end of the list moves as the reply fills it. */
	covering(): boolean;
	keyboardOpen(): boolean;
	subscribe(listener: () => void): () => void;
};

export function createSentRoomLift(): SentRoomLift {
	let blank = 0;
	let following = true;
	let keyboard = 0;
	// Taken as the keyboard opens and held until it has closed: a scroll away in
	// between must not change what the open keyboard already covers.
	let held = false;
	let value = 0;
	const listeners = new Set<() => void>();
	const update = () => {
		const next = (keyboard > 0 ? held : following) ? blank : 0;
		if (next === value) return;
		value = next;
		for (const listener of [...listeners]) listener();
	};
	return {
		setBlank(next) { blank = Math.max(0, Math.round(next)); update(); },
		setFollowing(next) { following = next; update(); },
		setKeyboard(height) {
			if (height > 0 && keyboard === 0) held = following;
			keyboard = height;
			update();
		},
		release() { held = false; update(); },
		covered: () => value,
		coveredBy: (offset) => keyboard > 0 ? Math.min(value, Math.max(0, keyboard - offset)) : 0,
		covering: () => keyboard > 0 && held,
		keyboardOpen: () => keyboard > 0,
		subscribe(listener) {
			listeners.add(listener);
			return () => { listeners.delete(listener); };
		},
	};
}
