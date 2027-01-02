/** How much of a just-sent message's blank room (`sentTurnRoom`) the keyboard covers instead of lifting the list. */
export type SentRoomLift = {
	/** The room's part still empty below the turn's last row. */
	setBlank(blank: number): void;
	/** Whether the list rests at its end, where the blank is on screen. */
	setFollowing(following: boolean): void;
	/** The keyboard's height as it opens (0 once it has closed). */
	setKeyboard(height: number): void;
	/** A send is closing the keyboard: keep `covered` until it has closed, as Android places the list on every frame of it. */
	hold(): void;
	/** A send kept the keyboard open: its room is laid out above it, so nothing is covered. */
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
	// Taken as the keyboard opens, so scrolling away does not change what it already covers.
	let held = false;
	let holding = false;
	let value = 0;
	const listeners = new Set<() => void>();
	const update = () => {
		if (holding) return;
		const next = (keyboard > 0 ? held : following) ? blank : 0;
		if (next === value) return;
		value = next;
		for (const listener of [...listeners]) listener();
	};
	return {
		setBlank(next) { blank = Math.max(0, Math.round(next)); update(); },
		setFollowing(next) { following = next; update(); },
		setKeyboard(height) {
			if (height > 0 && (keyboard === 0 || holding)) held = following;
			holding = false;
			keyboard = height;
			update();
		},
		hold() { holding = keyboard > 0; },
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
