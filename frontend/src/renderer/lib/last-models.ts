import { create } from "zustand";

/** The model or effort last picked for each agent, in any chat: agent id → model id or effort. */
type LastPicks = Record<string, string>;

const MODELS_KEY = "ao.chat.lastModels";
const EFFORTS_KEY = "ao.chat.lastEfforts";
const ADOPTED_KEY = "ao.chat.lastRunModelsAdopted";

function readStored(key: string): LastPicks {
	try {
		const saved: unknown = JSON.parse(window.localStorage.getItem(key) ?? "{}");
		if (saved && typeof saved === "object" && !Array.isArray(saved)) {
			return Object.fromEntries(Object.entries(saved).filter(([, value]) => typeof value === "string" && value));
		}
	} catch {}
	return {};
}

const useStore = create<{ models: LastPicks; efforts: LastPicks }>(() => ({
	models: readStored(MODELS_KEY),
	efforts: readStored(EFFORTS_KEY),
}));

function remember(field: "models" | "efforts", key: string, harness: string, value: string) {
	if (!harness || !value || useStore.getState()[field][harness] === value) return;
	const picks = { ...useStore.getState()[field], [harness]: value };
	useStore.setState({ [field]: picks });
	try {
		window.localStorage.setItem(key, JSON.stringify(picks));
	} catch {
		// A full or blocked store only forgets the pick across restarts.
	}
}

/** Remembers the model just picked for an agent, so its picker lists it first and a switch to it starts on it. */
export function rememberLastModel(harness: string, model: string) {
	remember("models", MODELS_KEY, harness, model);
}

/**
 * Takes the model an agent last ran as its last pick, once per scope: releases before picks were
 * remembered did not record whether a person chose it. A later run says nothing about a pick.
 */
export function adoptLastRunModel(scope: string, harness: string, model: string) {
	const key = `${scope}:${harness}`;
	const adopted = readStored(ADOPTED_KEY);
	if (adopted[key]) return;
	try {
		window.localStorage.setItem(ADOPTED_KEY, JSON.stringify({ ...adopted, [key]: "1" }));
	} catch {
		return;
	}
	if (!useStore.getState().models[harness]) rememberLastModel(harness, model);
}

/** Remembers the effort just picked for an agent, so a switch to it starts at that effort. */
export function rememberLastEffort(harness: string, effort: string) {
	remember("efforts", EFFORTS_KEY, harness, effort);
}

/** The model last picked for each agent. */
export function useLastModels(): LastPicks {
	return useStore((state) => state.models);
}

/** The effort last picked for each agent. */
export function useLastEfforts(): LastPicks {
	return useStore((state) => state.efforts);
}

/** Forgets every remembered model and effort (tests start from none). */
export function forgetLastModels() {
	useStore.setState({ models: {}, efforts: {} });
	try {
		window.localStorage.removeItem(MODELS_KEY);
		window.localStorage.removeItem(EFFORTS_KEY);
		window.localStorage.removeItem(ADOPTED_KEY);
	} catch {}
}
