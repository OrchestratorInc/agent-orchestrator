import { useNavigation } from "expo-router";
import { createContext, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform } from "react-native";
import { haptics } from "../haptics";
import { createMessageFinder, type MessageFinder } from "./messageFinder";
import { fitsReference, type MessageTarget, type Reaction, reactionKey, reactionsIn, sameReactions, targetExcerpt } from "./messageReactions";
import { AoError } from "../../../shared/telemetry/ao-error";
import { getSyncItem, setSyncItem } from "../syncStorage";
import { space } from "../tokens";
import type { ChatExcerpt, ConversationItem } from "./types";

export type MessageActions = {
	reactions: ReadonlyMap<string, Reaction>;
	/** Absent where the chat can't take a reference to a message now. */
	react?(target: MessageTarget, emoji: string): void;
	reply?(target: MessageTarget): void;
	/** Takes a reaction off this phone's view only, as the desktop does on its own. */
	unreact(id: string): void;
	/** Leads from a reply back to the bubble it answers. */
	finder: MessageFinder;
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

function readRemoved(key: string | undefined): ReadonlySet<string> {
	if (!key) return new Set();
	try {
		const ids: unknown = JSON.parse(getSyncItem(key) ?? "[]");
		return new Set(Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : []);
	} catch {
		return new Set();
	}
}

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
	const key = on ? `ao.chat.removedReactions.${storageKey}` : undefined;
	const [removed, setRemoved] = useState(() => readRemoved(key));
	useEffect(() => {
		setSending(new Map());
		setRemoved(readRemoved(key));
	}, [key]);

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

	const latest = useRef({ onReact, onReply, newId, storageKey });
	latest.current = { onReact, onReply, newId, storageKey };
	const queue = useRef<Promise<void>>(Promise.resolve());
	const react = useCallback((target: MessageTarget, emoji: string) => {
		if (!fitsReference(target.text)) return;
		const madeIn = latest.current.storageKey;
		const excerpt = targetExcerpt(target, "reaction", latest.current.newId());
		const at = reactionKey(target);
		const reaction = { id: excerpt.id!, emoji };
		setSending((now) => new Map(now).set(at, reaction));
		// One at a time: the chat sends one message at a time. The screen may show another chat by then.
		queue.current = queue.current.then(() => {
			if (!latest.current.onReact || latest.current.storageKey !== madeIn) throw new AoError("REACTION_UNAVAILABLE", "This chat can't take a reaction now.");
			return latest.current.onReact(emoji, excerpt);
		}).catch(() => {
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
			if (key) setSyncItem(key, JSON.stringify([...next]));
			return next;
		});
	}, [key]);

	const [finder] = useState(createMessageFinder);
	const canReact = Boolean(onReact);
	const canReply = Boolean(onReply);
	return useMemo(() => on ? { reactions, unreact, finder, ...(canReact ? { react } : {}), ...(canReply ? { reply } : {}) } : undefined, [canReact, canReply, finder, on, react, reactions, reply, unreact]);
}
