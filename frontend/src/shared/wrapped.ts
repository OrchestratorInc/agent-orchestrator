/** Wrapped 2026 leaves the sidebar when February starts. */
export const wrappedInSeason = (now = new Date()) => now < new Date(2027, 1, 1);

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
	/** Where it ran: 0 this computer, 1 another of the person's machines, 2 Orchestrator Cloud. */
	w: 0 | 1 | 2;
	/** The person started it themselves, rather than an orchestrator or a schedule. */
	u?: 0 | 1;
};

export type WrappedLinks = {
	/** By URL: merged, opened, "old" when opened in another year and not seen merged, or "" for one that never counts. */
	prs: [url: string, state: "" | "m" | "o" | "old"][];
	/** Sessions counted here that continue elsewhere, as "machine or organization/session", and how many artifacts went with them. */
	moved: [session: string, artifacts: number][];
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
	/** False when the person's login is unknown, so the counts cover every linked pull request. */
	prs_mine?: boolean;
	additions: number;
	artifacts: number;
	models: { id: string; tokens: number; cost: number; sessions: number }[];
	tokens: number;
	cached_share: number;
	cost_usd: number;
	asked_you: number;
	/** Agent hours over the time questions were counted. */
	asked_hours?: number;
	/** The day question counting began, when that is after the first session. */
	asked_since?: string | null;
	per_session: WrappedSession[];
	/** What tells this computer's pull requests and sessions apart from the same ones listed elsewhere. Never put in the page. */
	links?: WrappedLinks;
	/** Pull requests from this computer's sessions; the counts above then cover every machine. */
	prs_local?: number;
	/** Sessions that ran somewhere other than this computer. */
	remote_sessions?: number;
	machines?: { kind: "machine" | "cloud"; sessions: number }[];
	/** Another machine or Orchestrator Cloud could not be read, so its sessions may be missing. */
	unreached?: boolean;
};
