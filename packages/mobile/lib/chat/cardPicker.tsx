import { createContext, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import type { ViewInstance } from "react-native";
import { useFlag, type Flag } from "./flag";

/** Lifts the conversation by a height, so a card in it stays in view over its picker; 0 sets it down. */
export type Raise = { headerBottom: number; raise(by: number): void };

/** What a card's picker needs of the conversation around it. */
export type PickerTimeline = {
	/** Puts the tracked scroll position right before the conversation is raised by `by`, or set down with 0. */
	settle(by: number): void;
	/** Where a view of the conversation is on screen. Android's own measuring can keep an old scroll position for 400 ms after the keyboard moves the list. */
	place(view: ViewInstance, then: (top: number, height: number) => void): void;
};

export const CardPickerContext = createContext<Raise & { raised?: Flag; timeline: RefObject<PickerTimeline | undefined>; show(picker: ReactNode): void }>({ headerBottom: 0, raise: () => {}, timeline: { current: undefined }, show: () => {} });

/** Draws a card's picker beside the conversation: a list inside a card of that list takes its scrolls and has none of its own. */
export function CardPickerStage({ raising, children }: { raising: Raise; children: ReactNode }) {
	const [picker, show] = useState<ReactNode>(null);
	const timeline = useRef<PickerTimeline | undefined>(undefined);
	const raised = useFlag();
	const stage = useMemo(() => ({
		headerBottom: raising.headerBottom,
		raised,
		raise: (by: number) => {
			timeline.current?.settle(by);
			raised.set(by > 0);
			raising.raise(by);
		},
		timeline,
		show,
	}), [raised, raising]);
	return <CardPickerContext.Provider value={stage}>{children}{picker}</CardPickerContext.Provider>;
}
