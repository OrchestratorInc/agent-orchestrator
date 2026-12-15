import type { ChatScrollModule } from "../../modules/chat-scroll";

/**
 * Whether native code moves the list for the timeline (modules/chat-scroll):
 * holding what it shows still through layout changes and following output,
 * gliding unless Reduce Motion is on. On while the timeline follows the newest
 * message and no drag owns the list. Each change crosses to native once; a new
 * list (the timeline mounted it again) takes over from the old.
 *
 * It counts as following only once native code has said it took the list: until
 * then, and whenever it could not (the list already gone), the timeline keeps
 * following from JS. `onTaken` runs when it says so, for the timeline to stop
 * a move of its own started meanwhile and hand that over too.
 */
export function createNativeFollow(native: ChatScrollModule | null, viewTag: () => number | null | undefined, onTaken?: () => void) {
	let applied: { tag: number; following: boolean; glides: boolean; confirmed: boolean } | undefined;
	const send = (state: NonNullable<typeof applied>) => {
		void native?.setFollowing(state.tag, state.following, state.glides).then(
			(took) => {
				if (applied !== state) return;
				const was = state.confirmed;
				state.confirmed = state.following && took === true;
				if (state.confirmed && !was) onTaken?.();
			},
			() => { if (applied === state) state.confirmed = false; },
		);
	};
	return {
		sync(following: boolean, glides = true) {
			if (!native) return;
			const tag = viewTag();
			if (tag == null) return;
			if (applied?.tag === tag && applied.following === following && applied.glides === glides) return;
			if (applied && applied.tag !== tag && applied.following) send({ ...applied, following: false });
			// Only the glide setting changed: native keeps the list, so it stays confirmed.
			const confirmed = applied?.tag === tag && applied.following === following && following ? applied.confirmed : false;
			applied = { tag, following, glides, confirmed };
			send(applied);
		},
		release() {
			if (applied?.following) send({ ...applied, following: false });
			applied = undefined;
		},
		/** Whether native code is following for the list now (JS then leaves output to it). */
		following() {
			return Boolean(native && applied?.following && applied.confirmed);
		},
		/** A follow JS would have made: native brings the list to its end now, whatever moved it away. */
		catchUp() {
			if (!native || !applied?.following || !applied.confirmed) return;
			void native.catchUp(applied.tag).catch(() => {});
		},
	};
}

/** A ref whose writes call `onChange`, so every place that sets it keeps the native follow in step. */
export function watchedRef<T>(initial: T, onChange: () => void): { current: T } {
	let value = initial;
	return {
		get current() { return value; },
		set current(next: T) {
			if (Object.is(next, value)) return;
			value = next;
			onChange();
		},
	};
}
