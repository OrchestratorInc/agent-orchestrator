import { useEffect, useRef } from "react";
import { create } from "zustand";

/** What a bot's face in its open chat is doing: thinking, or resting while it waits. */
export type BotFaceState = "working" | "paused";

type Faces = Record<string, Record<number, BotFaceState>>;

export const useBotFaceStore = create<{ faces: Faces }>(() => ({ faces: {} }));

export const botFaceKey = (hostId: string | undefined, sessionId: string) => `${hostId ?? ""}:${sessionId}`;

export function botFaceOf(faces: Faces, key: string | undefined): BotFaceState | undefined {
	const shown = key ? faces[key] : undefined;
	if (!shown) return undefined;
	const states = Object.values(shown);
	return states.includes("working") ? "working" : states[0];
}

let nextFace = 0;

/** Shows the other faces of the bot `key` names what this face in its chat is doing, for as long as it is mounted. */
export function useShareBotFace(key: string | undefined, state: BotFaceState | null) {
	const id = useRef(0);
	if (!id.current) id.current = ++nextFace;
	useEffect(() => {
		if (!key || !state) return;
		const face = id.current;
		useBotFaceStore.setState(({ faces }) => ({ faces: { ...faces, [key]: { ...faces[key], [face]: state } } }));
		return () =>
			useBotFaceStore.setState(({ faces }) => {
				const rest = { ...faces[key] };
				delete rest[face];
				const next = { ...faces };
				if (Object.keys(rest).length) next[key] = rest;
				else delete next[key];
				return { faces: next };
			});
	}, [key, state]);
}

/** What the bot's face in its open chat is doing, if one is showing. */
export function useBotFace(key: string | undefined): BotFaceState | undefined {
	return useBotFaceStore((store) => botFaceOf(store.faces, key));
}
