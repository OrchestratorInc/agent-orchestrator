const IPC_WRAPPER = /^Error invoking remote method '[^']*':\s*(?:[A-Za-z]*Error(?::\s*|$))*/;

export function ipcErrorMessage(error: unknown, fallback: string): string {
	return (error instanceof Error && error.message.replace(IPC_WRAPPER, "").trim()) || fallback;
}
