import { useLayoutEffect, useState } from "react";

// Worklets may keep this function after unmount. Only capture the clearable callback slot.
function createRelay<Args extends unknown[]>() {
	let callback: ((...args: Args) => void) | undefined;
	return {
		set(next?: (...args: Args) => void) { callback = next; },
		call(...args: Args) { callback?.(...args); },
	};
}

export function useMountedCallback<Args extends unknown[]>(callback: ((...args: Args) => void) | undefined) {
	const [relay] = useState(createRelay<Args>);
	useLayoutEffect(() => {
		relay.set(callback);
		return () => relay.set();
	}, [callback, relay]);
	return relay.call;
}
