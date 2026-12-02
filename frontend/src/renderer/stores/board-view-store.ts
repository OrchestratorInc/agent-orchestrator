import { create } from "zustand";

/** Lanes is the Kanban board; graph shows which session started which. */
export type BoardView = "lanes" | "graph";

const STORAGE_KEY = "ao.board.view";

function readView(): BoardView {
	try {
		return window.localStorage.getItem(STORAGE_KEY) === "graph" ? "graph" : "lanes";
	} catch {
		return "lanes";
	}
}

/** Kept across opening a session from the board and coming back to it. */
export const useBoardViewStore = create<{ view: BoardView; setView: (view: BoardView) => void }>((set) => ({
	view: readView(),
	setView: (view) => {
		try {
			window.localStorage.setItem(STORAGE_KEY, view);
		} catch {}
		set({ view });
	},
}));
