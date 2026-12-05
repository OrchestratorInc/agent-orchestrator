import { useMemo, useRef } from "react";
import { useCloud } from "./CloudProvider";
import { createSharedProjectRows, type SharedProjectEntry } from "./sharedRows";

/** The projects and sessions shared with this person, as list rows (see createSharedProjectRows). */
export function useSharedProjects(): { entries: SharedProjectEntry[]; loaded: boolean; error: string | null } {
	const { shared, sharedAccess, sharedLoaded, sharedError } = useCloud();
	const build = useRef<ReturnType<typeof createSharedProjectRows> | null>(null);
	build.current ??= createSharedProjectRows();
	const entries = useMemo(() => build.current!(shared, sharedAccess), [shared, sharedAccess]);
	return { entries, loaded: sharedLoaded, error: sharedError };
}
