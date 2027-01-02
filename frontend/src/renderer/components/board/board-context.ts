import { createContext, useContext } from "react";
import type { Point } from "../../lib/board-file";

export type BoardActions = {
	editing: string | null;
	readOnly: boolean;
	/** Whether a tool that draws is in use: items then take no presses of their own. */
	drawing: boolean;
	edit: (id: string | null) => void;
	writeText: (id: string, before: string, after: string) => void;
	onHandover: (handover: () => void) => () => void;
	/** Shows an arrow's end pulled to a place on the screen, or back where it was. */
	pull: (id: string, end: "from" | "to", at: Point | null) => void;
	/** Leaves it there. */
	pulled: () => void;
	resized: (id: string, rect: { x: number; y: number; width: number; height: number }) => void;
	sourceOf: (src: string) => string | undefined;
};

export const BoardContext = createContext<BoardActions | null>(null);

export function useBoard(): BoardActions {
	const board = useContext(BoardContext);
	if (!board) throw new Error("useBoard is used outside a board");
	return board;
}
