export type WrappedSession = {
	d: number;
	h: number;
	o: 0 | 1;
	pr: "" | "m" | "o";
	cmd: number;
	tok: number;
	m: number;
	ask: number;
	pk: 0 | 1;
	art: number;
	w: 0;
};

export type WrappedStats = {
	year: number;
	sessions: number;
	projects: number;
	first_day: string;
	days: [string, number][];
	active_days: number;
	busiest_day: { date: string; sessions: number };
	agent_hours: number;
	longest_turn_min: number;
	peak_parallel: number;
	peak_parallel_day: string | null;
	peak: { at_time: string } | null;
	commands: number;
	prs: number;
	prs_merged: number;
	additions: number;
	artifacts: number;
	models: { id: string; tokens: number; cost: number; sessions: number }[];
	tokens: number;
	cached_share: number;
	cost_usd: number;
	asked_you: number;
	per_session: WrappedSession[];
};
