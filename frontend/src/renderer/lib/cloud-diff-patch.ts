const FILE_HEADER = "diff --git ";

export type SplitPatch = ReadonlyMap<string, string>;

export function splitPatchByFile(patch: string): SplitPatch {
	const parts = new Map<string, string>();
	if (!patch) return parts;
	const starts: number[] = [];
	if (patch.startsWith(FILE_HEADER)) starts.push(0);
	for (let index = patch.indexOf(`\n${FILE_HEADER}`); index >= 0; index = patch.indexOf(`\n${FILE_HEADER}`, index + 1)) starts.push(index + 1);
	for (let index = 0; index < starts.length; index++) {
		const part = patch.slice(starts[index], index + 1 < starts.length ? starts[index + 1] : patch.length);
		for (const path of partPaths(part)) if (!parts.has(path)) parts.set(path, part);
	}
	return parts;
}

function partPaths(part: string): string[] {
	const paths = new Set<string>();
	const lines = part.split("\n");
	const header = lines[0] ?? "";
	const both = header.slice(FILE_HEADER.length);
	if (both.startsWith("a/") && both.length % 2 === 1) {
		const half = (both.length - 1) / 2;
		const oldPath = both.slice(2, half);
		if (both.slice(half) === ` b/${oldPath}`) paths.add(oldPath);
	}
	for (const line of lines.slice(1)) {
		if (line.startsWith("@@") || line.startsWith("Binary files ")) break;
		const named = /^(?:--- a\/|\+\+\+ b\/|rename from |rename to |copy from |copy to )(.+)$/.exec(line);
		// git ends a ---/+++ path that has a space with a tab.
		if (named && !named[1].startsWith("\"")) paths.add(named[1].replace(/\t$/, ""));
	}
	return [...paths];
}

const splits = new WeakMap<object, SplitPatch>();

export function splitOf(answer: { readonly patch: string }): SplitPatch {
	let split = splits.get(answer);
	if (!split) {
		split = splitPatchByFile(answer.patch);
		splits.set(answer, split);
	}
	return split;
}

export function filePatch(answer: { readonly patch: string }, path: string, previousPath?: string): string {
	const split = splitOf(answer);
	return split.get(path) ?? (previousPath ? split.get(previousPath) : undefined) ?? answer.patch;
}
