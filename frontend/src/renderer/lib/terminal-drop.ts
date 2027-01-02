// What a file dropped on a terminal types at its prompt: the path the file was
// put at, as a native terminal types a dropped file's path.

/**
 * A value quoted for a POSIX shell: in single quotes, with each embedded
 * single quote written as '\''. Nothing inside single quotes is expanded, so
 * $(…), backticks, ;, &, | and spaces all reach the program as written.
 */
export function posixShellQuote(value: string): string {
	return `'${value.replace(/'/g, "'\\''")}'`;
}

export function droppedPathsText(paths: readonly string[], { sandbox, windows }: { sandbox: boolean; windows: boolean }): string {
	const formatted = paths.map((path) => {
		if (sandbox || (!windows && /[^\w./-]/.test(path))) return posixShellQuote(path);
		return /\s/.test(path) ? `'${path}'` : path;
	});
	return `${formatted.join(" ")} `;
}
