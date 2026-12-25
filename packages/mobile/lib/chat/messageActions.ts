import AsyncStorage from "@react-native-async-storage/async-storage";
import { useNavigation } from "expo-router";
import { createContext, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform } from "react-native";
import { haptics } from "../haptics";
import { fitsReference, type MessageTarget, type Reaction, reactionKey, reactionsIn, sameReactions, targetExcerpt } from "./messageReactions";
import { space } from "../tokens";
import type { ChatExcerpt, ConversationItem } from "./types";

export type MessageActions = {
	reactions: ReadonlyMap<string, Reaction>;
	/** Absent where the chat can't take a reference to a message now. */
	react?(target: MessageTarget, emoji: string): void;
	reply?(target: MessageTarget): void;
	/** Takes a reaction off this phone's view only, as the desktop does on its own. */
	unreact(id: string): void;
};

export const MessageActionsContext = createContext<MessageActions | undefined>(undefined);

/** How far in from the edge a swipe back may be when iOS takes it, some 10 points after it starts. */
const BACK_EDGE = 2 * space.xl;

/** iOS goes back on a swipe from anywhere on the page; here only its edge does, so a message can be swiped to answer it. */
export function useSwipeToReply(on: boolean) {
	const navigation = useNavigation();
	useEffect(() => {
		if (!on || Platform.OS !== "ios") return;
		navigation.setOptions({ gestureResponseDistance: { end: BACK_EDGE } });
		return () => navigation.setOptions({ gestureResponseDistance: undefined });
	}, [navigation, on]);
}

const NO_ITEMS: readonly ConversationItem[] = [];
const MOST_REMOVED = 500;

/** What an orchestrator's chat can do to one message. `onReact` and `onReply` are left out while it can't. */
export function useMessageActions({ on, items = NO_ITEMS, storageKey, newId, onReact, onReply }: {
	on: boolean;
	items?: readonly ConversationItem[];
	storageKey: string;
	newId(): string;
	onReact?(emoji: string, excerpt: ChatExcerpt): Promise<void>;
	onReply?(excerpt: ChatExcerpt): void;
}): MessageActions | undefined {
	const [sending, setSending] = useState<ReadonlyMap<string, Reaction>>(() => new Map());
	const [removed, setRemoved] = useState<ReadonlySet<string>>(() => new Set());
	const key = `ao.chat.removedReactions.${storageKey}`;
	useEffect(() => {
		let current = true;
		setSending(new Map());
		setRemoved(new Set());
		if (on) void AsyncStorage.getItem(key).then((raw) => {
			const ids: unknown = raw ? JSON.parse(raw) : [];
			if (current && Array.isArray(ids)) setRemoved((now) => new Set([...ids.filter((id) => typeof id === "string"), ...now]));
		}).catch(() => {});
		return () => { current = false; };
	}, [key, on]);

	const recorded = useMemo(() => on ? reactionsIn(items) : undefined, [items, on]);
	const shown = useMemo(() => {
		const all = new Map(recorded);
		for (const [target, reaction] of sending) all.set(target, reaction);
		for (const [target, reaction] of all) if (removed.has(reaction.id)) all.delete(target);
		return all;
	}, [recorded, removed, sending]);
	// Kept while its contents are the same, so the bubbles redraw only when a reaction changes.
	const stable = useRef<ReadonlyMap<string, Reaction>>(shown);
	if (!sameReactions(stable.current, shown)) stable.current = shown;
	const reactions = stable.current;
	useEffect(() => {
		if (![...sending].some(([target, reaction]) => recorded?.get(target)?.id === reaction.id)) return;
		setSending((now) => new Map([...now].filter(([target, reaction]) => recorded?.get(target)?.id !== reaction.id)));
	}, [recorded, sending]);

	const latest = useRef({ onReact, onReply, newId });
	latest.current = { onReact, onReply, newId };
	const queue = useRef<Promise<void>>(Promise.resolve());
	const react = useCallback((target: MessageTarget, emoji: string) => {
		if (!fitsReference(target.text)) return;
		const excerpt = targetExcerpt(target, "reaction", latest.current.newId());
		const at = reactionKey(target);
		const reaction = { id: excerpt.id!, emoji };
		setSending((now) => new Map(now).set(at, reaction));
		// One at a time: the chat sends one message at a time.
		queue.current = queue.current.then(() => latest.current.onReact?.(emoji, excerpt)).catch(() => {
			haptics.error();
			setSending((now) => now.get(at)?.id === reaction.id ? new Map([...now].filter(([target]) => target !== at)) : now);
		});
	}, []);
	const reply = useCallback((target: MessageTarget) => {
		if (fitsReference(target.text)) latest.current.onReply?.(targetExcerpt(target, "reply", latest.current.newId()));
	}, []);
	const unreact = useCallback((id: string) => {
		setRemoved((now) => {
			const next = new Set([...now, id].slice(-MOST_REMOVED));
			void AsyncStorage.setItem(key, JSON.stringify([...next])).catch(() => {});
			return next;
		});
	}, [key]);

	const canReact = Boolean(onReact);
	const canReply = Boolean(onReply);
	return useMemo(() => on ? { reactions, unreact, ...(canReact ? { react } : {}), ...(canReply ? { reply } : {}) } : undefined, [canReact, canReply, on, react, reactions, reply, unreact]);
}
