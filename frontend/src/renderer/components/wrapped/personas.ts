import type { WrappedSession, WrappedStats } from "../../../shared/wrapped";

export type WrappedPersona = { name: string; at: string; verb: string; score: number; they: string; you: string; me: string };

const count = new Intl.NumberFormat("en");
const Z = (n: number) => count.format(n);
const plural = (n: number, one: string, many = `${one}s`) => (n === 1 ? one : many);
const times = (n: number) => (n === 1 ? "once" : `${Z(n)} times`);
const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);

function tokenAmount(tokens: number) {
	if (tokens >= 1e9) return `${(tokens / 1e9).toFixed(1)} billion`;
	if (tokens >= 1e6) return `${Math.round(tokens / 1e6)} million`;
	if (tokens >= 1e4) return `${Math.round(tokens / 1e3)} thousand`;
	return Z(tokens);
}

function interval(hours: number) {
	if (hours >= 1) return Math.round(hours) === 1 ? "hour" : `${Z(Math.round(hours))} hours`;
	return Math.round(hours * 60) > 1 ? `${Math.round(hours * 60)} minutes` : "minute";
}

const PROBIT_P90 = 1.2816;
const percentile = (z: number) => 1 / (1 + Math.exp(-1.702 * z));

// Medians and 90th percentiles come from Orchestrator installs with 5 or more sessions in late 2026.
function amongUsers(value: number, median: number, p90: number) {
	if (!(value > 0)) return 0;
	return percentile(((Math.log(value) - Math.log(median)) / (Math.log(p90) - Math.log(median))) * PROBIT_P90);
}

function shareAmongUsers(hits: number, total: number, median: number, p90: number) {
	if (hits <= 0 || total <= 0) return 0;
	const share = (hits + median * 8) / (total + 8);
	return percentile(((share - median) / (p90 - median)) * PROBIT_P90);
}

function longestStreak(days: [string, number][]) {
	let best = 0;
	let run = 0;
	for (const [, sessions] of days) {
		run = sessions > 0 ? run + 1 : 0;
		best = Math.max(best, run);
	}
	return best;
}

function weekday(firstDay: string, session: WrappedSession) {
	const start = Date.parse(`${firstDay}T00:00:00Z`);
	return Number.isFinite(start) ? new Date(start + num(session.d) * 86_400_000).getUTCDay() : -1;
}

export function rankPersonas(stats: WrappedStats): WrappedPersona[] {
	const sessions = num(stats.sessions);
	const all = stats.per_session ?? [];
	const parallel = num(stats.peak_parallel);
	const projects = num(stats.projects);
	const hours = num(stats.agent_hours);
	const asked = num(stats.asked_you);
	const askedHours = num(stats.asked_hours ?? stats.agent_hours);
	const hoursPerAsk = askedHours / Math.max(1, asked);
	const hoursPerDay = num(stats.active_days) ? hours / num(stats.active_days) : 0;
	const commands = num(stats.commands);
	const busiest = num(stats.busiest_day?.sessions);
	const merged = num(stats.prs_merged);
	const tokens = num(stats.tokens);
	const remote = num(stats.remote_sessions);
	const artifacts = num(stats.artifacts);
	const models = (stats.models ?? []).filter((model) => tokens > 0 && num(model.tokens) >= tokens * 0.01).length;
	const night = all.filter((session) => session.h >= 22 || session.h < 5).length;
	const weekend = all.filter((session) => [0, 6].includes(weekday(stats.first_day, session))).length;
	const streak = longestStreak(stats.days ?? []);
	const byAgents = all.filter((session) => session.u === 0).length;
	const knowsStarter = all.some((session) => session.u !== undefined);
	const sinceAsked = stats.asked_since ? ` since ${new Date(`${stats.asked_since}T12:00:00`).toLocaleDateString("en-GB", { day: "numeric", month: "long" })}` : "";

	const karpathy = asked
		? { you: `Your agents only checked in every ${interval(hoursPerAsk)}.`, me: `My agents only checked in every ${interval(hoursPerAsk)}.` }
		: { you: "Your agents never once checked in with you.", me: "My agents never once checked in with me." };

	const personas: WrappedPersona[] = [
		{
			name: "Boris Cherny",
			at: "bcherny",
			verb: "work",
			score: parallel >= 2 ? amongUsers(parallel, 3, 12) : 0,
			they: "Boris said he runs 5 Claudes side by side in his terminal.",
			you: `You had ${Z(parallel)} agents going at once.`,
			me: `I had ${Z(parallel)} agents going at once.`,
		},
		{
			name: "levelsio",
			at: "levelsio",
			verb: "build",
			score: projects >= 2 ? amongUsers(projects, 2, 7) : 0,
			they: "levelsio set out to launch 12 startups in 12 months.",
			you: `You worked on ${Z(projects)} ${plural(projects, "project")} this year.`,
			me: `I worked on ${Z(projects)} ${plural(projects, "project")} this year.`,
		},
		{
			name: "Andrej Karpathy",
			at: "karpathy",
			verb: "vibe code",
			score: hours >= 5 ? amongUsers(hoursPerAsk, 8, 60) : 0,
			they: "Andrej said that when he's vibe coding, he hits Accept All and doesn't read the diffs.",
			...karpathy,
		},
		{
			name: "DHH",
			at: "dhh",
			verb: "work",
			score: amongUsers(commands, 800, 9000),
			they: "DHH said that with a team of agents, he just reviews the final outcome and helps when asked.",
			you: `Your agents ran ${Z(commands)} commands for you.`,
			me: `My agents ran ${Z(commands)} commands for me.`,
		},
		{
			name: "Peter Steinberger",
			at: "steipete",
			verb: "ship",
			score: busiest >= 3 ? amongUsers(busiest, 10, 43) : 0,
			they: "Peter made more than 6,600 commits in one month.",
			you: `You and your agents started ${Z(busiest)} sessions in one day.`,
			me: `My agents and I started ${Z(busiest)} sessions in one day.`,
		},
		{
			name: "Lauren Tan",
			at: "poteto",
			verb: "ship",
			score: amongUsers(merged, 6, 60),
			they: "Lauren said she shipped more than 2,000 pull requests in one month.",
			you: `${Z(merged)} ${stats.prs_mine ? "of your" : "linked"} pull requests merged this year.`,
			me: `${Z(merged)} ${stats.prs_mine ? "of my" : "linked"} pull requests merged this year.`,
		},
		{
			name: "Mitchell Hashimoto",
			at: "mitchellh",
			verb: "work",
			score: amongUsers(hoursPerDay, 2.5, 14),
			they: "Mitchell's goal is to always have an agent running.",
			you: `Yours worked ${Z(Math.round(hoursPerDay))} ${plural(Math.round(hoursPerDay), "hour")} on a normal day.`,
			me: `Mine worked ${Z(Math.round(hoursPerDay))} ${plural(Math.round(hoursPerDay), "hour")} on a normal day.`,
		},
		{
			name: "Tibo",
			at: "thsottiaux",
			verb: "burn tokens",
			score: amongUsers(tokens, 1e9, 1.5e10),
			they: "Tibo is the one who keeps announcing Codex limit resets.",
			you: `You got through ${tokenAmount(tokens)} tokens, so you'd get along.`,
			me: `I got through ${tokenAmount(tokens)} tokens, so we'd get along.`,
		},
		{
			name: "Amjad Masad",
			at: "amasad",
			verb: "code",
			score: remote >= 2 ? shareAmongUsers(remote, sessions, 0.05, 0.5) : 0,
			they: "Amjad built Replit so anyone could code from a browser, with nothing to set up.",
			you: `${Z(remote)} of your sessions ran on another machine or in Orchestrator Cloud.`,
			me: `${Z(remote)} of my sessions ran on another machine or in Orchestrator Cloud.`,
		},
		{
			name: "Theo Browne",
			at: "theo",
			verb: "pick models",
			score: models >= 2 ? amongUsers(models, 2, 5) : 0,
			they: "Theo built T3 Chat so he could switch between lots of models in one place.",
			you: `You used ${Z(models)} different models this year.`,
			me: `I used ${Z(models)} different models this year.`,
		},
		{
			name: "Simon Willison",
			at: "simonw",
			verb: "tinker",
			score: amongUsers(artifacts, 6, 80),
			they: "Simon keeps a growing collection of small tools he built with LLMs.",
			you: `Your agents made ${Z(artifacts)} ${plural(artifacts, "artifact")} for you.`,
			me: `My agents made ${Z(artifacts)} ${plural(artifacts, "artifact")} for me.`,
		},
		{
			name: "Geoffrey Huntley",
			at: "GeoffreyHuntley",
			verb: "work",
			score: night >= 3 ? shareAmongUsers(night, all.length, 0.1, 0.4) : 0,
			they: "Geoff's Ralph is a coding agent running in a loop, and it doesn't stop when the sun goes down.",
			you: `${Z(night)} of your sessions started between 10 pm and 5 am.`,
			me: `${Z(night)} of my sessions started between 10 pm and 5 am.`,
		},
		{
			name: "Kent Beck",
			at: "KentBeck",
			verb: "code",
			score: weekend >= 3 ? shareAmongUsers(weekend, all.length, 0.15, 0.45) : 0,
			they: "Kent said he's having more fun programming now than ever.",
			you: `You and your agents started ${Z(weekend)} ${plural(weekend, "session")} on weekends.`,
			me: `My agents and I started ${Z(weekend)} ${plural(weekend, "session")} on weekends.`,
		},
		{
			name: "Kieran Klaassen",
			at: "kieranklaassen",
			verb: "build",
			score: streak >= 3 ? amongUsers(streak, 4, 21) : 0,
			they: "Kieran's compound engineering is about each day's work making the next day easier.",
			you: `You kept going ${Z(streak)} ${plural(streak, "day")} in a row.`,
			me: `I kept going ${Z(streak)} ${plural(streak, "day")} in a row.`,
		},
		{
			name: "Steve Yegge",
			at: "Steve_Yegge",
			verb: "delegate",
			score: knowsStarter && byAgents >= 5 ? shareAmongUsers(byAgents, all.length, 0.55, 0.93) : 0,
			they: "Steve built Gas Town, where a Mayor agent hands out work to a whole town of other agents.",
			you: `Your agents started ${Z(byAgents)} of your sessions for you.`,
			me: `My agents started ${Z(byAgents)} of my sessions for me.`,
		},
		{
			name: "Thorsten Ball",
			at: "thorstenball",
			verb: "ship",
			score: merged >= 3 && sessions ? amongUsers(merged / sessions, 0.15, 0.8) : 0,
			they: "Thorsten showed that a working coding agent fits in about 400 lines of code.",
			you: `${Z(merged)} pull requests merged from just ${Z(sessions)} ${plural(sessions, "session")}.`,
			me: `${Z(merged)} pull requests merged from just ${Z(sessions)} ${plural(sessions, "session")}.`,
		},
		{
			name: "Matt Pocock",
			at: "mattpocockuk",
			verb: "plan",
			score: asked >= 5 && askedHours > 0 ? amongUsers(asked / askedHours, 0.15, 0.8) : 0,
			they: "Matt's grill-me skill has an agent ask question after question until the plan is clear.",
			you: `Your agents stopped to check with you ${times(asked)}${sinceAsked}.`,
			me: `My agents stopped to check with me ${times(asked)}${sinceAsked}.`,
		},
	];

	const ranked = personas.sort((a, b) => b.score - a.score);
	if (ranked[0].score <= 0) {
		ranked[0].you = parallel > 1 ? `You had ${Z(parallel)} going at once.` : "You're only just getting started.";
		ranked[0].me = parallel > 1 ? `I had ${Z(parallel)} going at once.` : "I'm only just getting started.";
	}
	return ranked;
}
