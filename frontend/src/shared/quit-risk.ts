export type QuitRisk = {
	sessions: { id: string; title: string; tasks: string[] }[];
	incomplete: boolean;
};
