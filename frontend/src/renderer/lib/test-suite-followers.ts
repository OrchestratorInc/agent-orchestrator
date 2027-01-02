const storageKey = "ao.testSuiteFollowers";

const last = new Map<string, Promise<void>>();

function followers(): string[] {
	try {
		const saved: unknown = JSON.parse(window.localStorage.getItem(storageKey) ?? "[]");
		return Array.isArray(saved) ? saved.filter((id) => typeof id === "string") : [];
	} catch {
		return [];
	}
}

/**
 * Tells another computer, or Orchestrator Cloud, of this computer's Test suite switch, one change after the other. "Off"
 * goes only to one that this computer switched on before: another computer of the same person may have it on. One that
 * cannot be told now, or predates the switch, is told at its next connection.
 */
export function tellTestSuite(id: string, enabled: boolean, send: (enabled: boolean) => Promise<unknown>): Promise<void> {
	const known = followers();
	if (enabled && !known.includes(id)) window.localStorage.setItem(storageKey, JSON.stringify([...known, id]));
	if (!enabled && !known.includes(id)) return Promise.resolve();
	const told: Promise<void> = (last.get(id) ?? Promise.resolve())
		.then(() => send(enabled))
		.then(() => {
			if (!enabled && last.get(id) === told) window.localStorage.setItem(storageKey, JSON.stringify(followers().filter((other) => other !== id)));
		})
		.catch(() => undefined);
	last.set(id, told);
	return told;
}
