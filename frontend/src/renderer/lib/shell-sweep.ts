// Shared sweep coordinator for left-sidebar and right-inspector open/close
// animations. Heavy ResizeObservers (chat virtualization, edge fades, minimap)
// defer their JS bookkeeping until the ~250ms sweep lands so each animation
// frame avoids forced layout reads (checkVisibility / getBoundingClientRect).

let activeSweeps = 0;
const endListeners = new Set<() => void>();

export function isShellSweeping(): boolean {
	return activeSweeps > 0;
}

export function beginShellSweep(): () => void {
	activeSweeps += 1;
	let ended = false;
	return () => {
		if (ended) return;
		ended = true;
		activeSweeps = Math.max(0, activeSweeps - 1);
		if (activeSweeps === 0 && endListeners.size > 0) {
			const callbacks = [...endListeners];
			endListeners.clear();
			for (const cb of callbacks) cb();
		}
	};
}

export function onShellSweepEnd(callback: () => void): () => void {
	if (activeSweeps === 0) {
		callback();
		return () => undefined;
	}
	endListeners.add(callback);
	return () => {
		endListeners.delete(callback);
	};
}
