// @vitest-environment node
import { expect, it } from "vitest";
import type { WrappedSession, WrappedStats } from "../../../shared/wrapped";
import { rankPersonas } from "./personas";

type Profile = {
	sessions: number;
	activeDays: number;
	streak: number;
	parallel: number;
	projects: number;
	hours: number;
	asked: number;
	commands: number;
	busiest: number;
	merged: number;
	tokens: number;
	remote: number;
	artifacts: number;
	models: number;
	night: number;
	weekend: number;
	byAgents: number;
};

const typical: Profile = {
	sessions: 60,
	activeDays: 15,
	streak: 4,
	parallel: 3,
	projects: 2,
	hours: 40,
	asked: 5,
	commands: 800,
	busiest: 10,
	merged: 6,
	tokens: 1e9,
	remote: 0,
	artifacts: 6,
	models: 2,
	night: 0.08,
	weekend: 0.12,
	byAgents: 0.5,
};

function stats(overrides: Partial<Profile>): WrappedStats {
	const p = { ...typical, ...overrides };
	const span = Math.max(p.streak + 3 * p.activeDays, 30);
	const active = new Set<number>();
	for (let day = 0; day < p.streak; day++) active.add(day);
	for (let day = p.streak + 1; active.size < p.activeDays && day < span; day += 2) active.add(day);
	const share = (i: number, fraction: number, stride: number) => ((i * stride) % p.sessions) < Math.round(p.sessions * fraction);
	const remoteCount = Math.round(p.sessions * p.remote);
	const per_session = Array.from({ length: p.sessions }, (_, i): WrappedSession => ({
		d: share(i, p.weekend, 1) ? 7 * (i % 8) + 5 : 7 * (i % 8) + (i % 5),
		h: share(i, p.night, 7) ? 23 : 9 + (i % 9),
		o: 0,
		pr: "",
		cmd: 0,
		tok: 0,
		m: 0,
		ask: 0,
		pk: 0,
		art: 0,
		w: i < remoteCount ? 2 : 0,
		u: share(i, p.byAgents, 3) ? 0 : 1,
	}));
	return {
		year: 2026,
		sessions: p.sessions,
		projects: p.projects,
		first_day: "2026-09-07",
		days: Array.from({ length: span }, (_, day): [string, number] => [`d${day}`, active.has(day) ? 1 : 0]),
		active_days: p.activeDays,
		busiest_day: { date: "2026-09-08", sessions: p.busiest },
		agent_hours: p.hours,
		longest_turn_min: 30,
		peak_parallel: p.parallel,
		peak_parallel_day: "2026-09-08",
		peak: { at_time: "10:00" },
		commands: p.commands,
		prs: p.merged + 2,
		prs_merged: p.merged,
		prs_mine: true,
		additions: 0,
		artifacts: p.artifacts,
		models: Array.from({ length: p.models }, (_, k) => ({ id: `model-${k}`, tokens: p.tokens / p.models, cost: 0, sessions: 1 })),
		tokens: p.tokens,
		cached_share: 0.8,
		cost_usd: 0,
		asked_you: p.asked,
		asked_hours: p.hours,
		per_session,
		remote_sessions: remoteCount,
	};
}

const profiles: Record<string, Partial<Profile>> = {
	"typical": {},
	"heavy tokens": { tokens: 4e10 },
	"many in parallel": { parallel: 25, tokens: 8e9 },
	"mostly remote": { remote: 0.8 },
	"Cloud only": { sessions: 40, remote: 1 },
	"few sessions, many PRs": { sessions: 12, activeDays: 6, hours: 10, busiest: 4, merged: 14 },
	"PR machine": { sessions: 400, busiest: 30, merged: 500, tokens: 1e10 },
	"night owl": { night: 0.6 },
	"weekend coder": { weekend: 0.6 },
	"weekend night hobbyist": { sessions: 20, night: 0.35, weekend: 0.5 },
	"long streak": { streak: 45, activeDays: 50 },
	"many projects": { projects: 14 },
	"many models": { models: 7 },
	"lots of artifacts": { artifacts: 300 },
	"one huge day": { busiest: 150 },
	"agents always on": { hours: 600, tokens: 1.2e10 },
	"command heavy": { commands: 40000, tokens: 1e10 },
	"hands off": { hours: 400, activeDays: 60, asked: 2, tokens: 7e9 },
	"chatty agents": { hours: 60, asked: 120 },
	"orchestrator driven": { sessions: 300, busiest: 20, byAgents: 0.99, tokens: 6e9 },
	"newcomer": { sessions: 3, activeDays: 1, streak: 1, parallel: 1, projects: 1, hours: 1, asked: 0, commands: 20, busiest: 3, merged: 0, tokens: 2e6, artifacts: 0, models: 1, night: 0, weekend: 0 },
	"all-round heavy": { sessions: 2000, activeDays: 120, streak: 30, parallel: 20, projects: 10, hours: 3000, asked: 200, commands: 60000, busiest: 120, merged: 400, tokens: 3e10, artifacts: 100, models: 4 },
	"launch week": { busiest: 80, parallel: 10 },
	"polyglot": { projects: 9, models: 5 },
};

it("spreads different ways of working across many people", () => {
	const winners = Object.entries(profiles).map(([name, profile]) => [name, rankPersonas(stats(profile))[0].at] as const);
	const wins = new Map<string, number>();
	for (const [, at] of winners) wins.set(at, (wins.get(at) ?? 0) + 1);
	expect(wins.size, JSON.stringify(winners)).toBeGreaterThanOrEqual(14);
	for (const [at, n] of wins) expect(n / winners.length, `${at}: ${JSON.stringify(winners)}`).toBeLessThanOrEqual(0.2);
	expect(Object.fromEntries(winners)["heavy tokens"]).toBe("thsottiaux");
});

it("gives every person a line with the person's own number", () => {
	const ranked = rankPersonas(stats({}));
	expect(ranked.length).toBeGreaterThanOrEqual(12);
	for (const persona of ranked) {
		expect(persona.you).toMatch(/\d/);
		expect(persona.me).not.toMatch(/\byour?\b/i);
	}
});
