import AsyncStorage from "@react-native-async-storage/async-storage";
import { useCallback, useEffect, useState } from "react";
import type { PRMergeMethod } from "./api";

// How the person last merged in each repository, so the next merge there
// offers the same method, as desktop remembers it per repository.

/** Kept with repository names, so it goes when a machine or account is forgotten. */
export const MERGE_METHOD_KEY = "ao.prMergeMethod";
const METHOD_KEY = MERGE_METHOD_KEY;
const METHODS: readonly PRMergeMethod[] = ["squash", "merge", "rebase"];

export const DEFAULT_MERGE_METHOD: PRMergeMethod = "squash";

export const mergeMethodLabel: Record<PRMergeMethod, string> = {
	squash: "Squash and merge",
	merge: "Create a merge commit",
	rebase: "Rebase and merge",
};

async function readAll(): Promise<Record<string, PRMergeMethod>> {
	try {
		const parsed: unknown = JSON.parse((await AsyncStorage.getItem(METHOD_KEY)) ?? "{}");
		return parsed && typeof parsed === "object" ? (parsed as Record<string, PRMergeMethod>) : {};
	} catch {
		return {};
	}
}

export async function loadMergeMethod(repo: string): Promise<PRMergeMethod> {
	const method = (await readAll())[repo];
	return METHODS.includes(method) ? method : DEFAULT_MERGE_METHOD;
}

export async function saveMergeMethod(repo: string, method: PRMergeMethod): Promise<void> {
	const all = await readAll();
	await AsyncStorage.setItem(METHOD_KEY, JSON.stringify({ ...all, [repo]: method }));
}

/** The repository's remembered method, squash until it loads or when none is kept; setting it saves it. */
export function useMergeMethod(repo: string | undefined): [PRMergeMethod, (method: PRMergeMethod) => void] {
	const [method, setMethod] = useState<PRMergeMethod>(DEFAULT_MERGE_METHOD);
	useEffect(() => {
		if (!repo) return;
		let live = true;
		void loadMergeMethod(repo).then((saved) => { if (live) setMethod(saved); });
		return () => { live = false; };
	}, [repo]);
	const choose = useCallback((next: PRMergeMethod) => {
		setMethod(next);
		if (repo) void saveMergeMethod(repo, next).catch(() => undefined);
	}, [repo]);
	return [method, choose];
}
