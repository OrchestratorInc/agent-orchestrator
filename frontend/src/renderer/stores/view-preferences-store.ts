import { create } from "zustand";

/** Lanes is the Kanban board; graph and gantt show which session started which. */
export type BoardView = "lanes" | "graph" | "gantt";

const BOARD_VIEW_KEY = "ao.board.view";
const SESSION_TREE_KEY = "ao.sidebar.sessionTree";

function read(key: string): string | null {
	try {
		return window.localStorage.getItem(key);
	} catch {
		return null;
	}
}

function write(key: string, value: string): void {
	try {
		window.localStorage.setItem(key, value);
	} catch {}
}

const savedBoardView = read(BOARD_VIEW_KEY);

/** Layout choices, kept across opening a session and across restarts. */
export const useViewPreferencesStore = create<{
	boardView: BoardView;
	/** The sidebar nests each project's sessions under the session that started them. */
	sessionTree: boolean;
	setBoardView: (view: BoardView) => void;
	setSessionTree: (tree: boolean) => void;
}>((set) => ({
	boardView: savedBoardView === "graph" || savedBoardView === "gantt" ? savedBoardView : "lanes",
	sessionTree: read(SESSION_TREE_KEY) === "true",
	setBoardView: (boardView) => {
		write(BOARD_VIEW_KEY, boardView);
		set({ boardView });
	},
	setSessionTree: (sessionTree) => {
		write(SESSION_TREE_KEY, String(sessionTree));
		set({ sessionTree });
	},
}));
