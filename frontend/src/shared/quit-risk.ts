export const TURN_MAY_BE_IN_FLIGHT: ReadonlySet<string> = new Set(["working", "no_signal", "needs_input"]);

export type QuitRisk = {
	sessions: { id: string; title: string; tasks: string[] }[];
	incomplete: boolean;
};
