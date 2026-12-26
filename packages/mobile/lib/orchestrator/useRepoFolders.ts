import { useCallback, useEffect, useMemo, useState } from "react";
import type { ProjectInfo } from "../api";
import type { ServerConfig } from "../config";
import { userFacingError } from "../connectionError";
import { listDirectories, type DirectoryEntry } from "../localProject/api";
import { repoCandidates } from "./objectives";

const NONE: { name: string; path: string }[] = [];

/** A machine's repos by folder: its projects' first, then the git folders in its home folder, read once `enabled`. */
export function useRepoFolders(config: ServerConfig | undefined, projects: readonly ProjectInfo[], enabled: boolean) {
	const machine = config?.hostId ?? config?.host;
	const [home, setHome] = useState<{ machine?: string; entries: DirectoryEntry[] }>();
	const [error, setError] = useState<string>();
	const [attempt, setAttempt] = useState(0);
	const entries = home && home.machine === machine ? home.entries : undefined;
	const wanted = enabled && Boolean(config) && !entries;
	useEffect(() => {
		if (!wanted || !config) return;
		let cancelled = false;
		setError(undefined);
		listDirectories(config)
			.then((listing) => { if (!cancelled) setHome({ machine, entries: listing.entries }); })
			.catch((cause) => { if (!cancelled) setError(userFacingError(cause)); });
		return () => { cancelled = true; };
	}, [attempt, config, machine, wanted]);
	const folders = useMemo(() => (config ? repoCandidates(projects, entries ?? []) : NONE), [config, entries, projects]);
	return { folders, loading: wanted && !error, error: config ? error : undefined, retry: useCallback(() => setAttempt((n) => n + 1), []) };
}
