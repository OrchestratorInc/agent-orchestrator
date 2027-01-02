import type { WireSnapshot } from "./chat/wire";
import type { HostedProject, HostedSession } from "./hostedRows";
import type { HostSnapshot } from "./otherHosts";
import type { useApp } from "./store";

const hostId = "journey";
const hostName = "Test laptop";
const config = { hostId, host: "journey.invalid", httpPort: "3011", muxPort: "3011", password: "" };
const at = (minute: number) => new Date(Date.UTC(2026, 10, 1, 0, minute)).toISOString();
const label = (n: number) => String(n).padStart(4, "0");

const projects: HostedProject[] = [
	"Atlas", "Beacon", "Cobalt", "Delta", "Ember", "Flora",
	"Grove", "Harbor", "Iris", "Juno", "Kite", "Lumen",
].map((name, i) => ({ id: "P" + i, name: name + " P" + i, hostId, hostName }));

const workers: HostedSession[] = Array.from({ length: 320 }, (_, i) => {
	const id = "W" + label(i);
	const title = ["Fix retry on reconnect", "Check the offline cache", "Verify search results on long branches", "Build the release notes"][i % 4];
	return {
		id, hostId, hostName, projectId: projects[i % projects.length].id,
		kind: "worker", mode: "chat", harness: "codex", status: "working",
		displayName: id + " " + title, branch: "test/" + id, isTerminated: false,
		userPrompt: null, issueId: null, issueTitle: null, summary: null,
		createdAt: at(-5000), lastInteractionAt: at(-i), lastActivityAt: at(-i),
		unread: i % 5 === 0,
		pr: i % 3 === 0 ? { number: 10000 + i, url: "https://example.invalid/" + id, state: "open", ciStatus: "passing", additions: 235, deletions: 8 } : null,
	};
});

const host: HostSnapshot = {
	hostId, name: hostName, config, appearance: { symbol: "laptop" }, endpoints: [],
	reach: { phase: "connected", attempting: false }, connection: "open",
	projects, projectsKnown: true, sessions: workers, orchestrators: [], orchestratorId: null,
	loading: false, error: null, errorStatus: null, stats: {}, notificationsUnread: 0, lastSyncAt: Date.now(),
};

async function forbidden(): Promise<never> {
	throw new Error("No writes or connections in a journey");
}

const refresh = async () => {};
export const fixture: ReturnType<typeof useApp> = {
	...host, configured: true, configResolved: true, machine: "host." + hostId, paired: true,
	currentHostId: hostId, selectedHostName: hostName, hostStates: [host], activeEndpoints: [],
	allSessions: workers, allProjects: projects, allOrchestrators: [], activeProjectId: "all",
	cloud: null, archive: null, unreachable: false, linkHealth: "ok", phoneOffline: false,
	phoneNetwork: { connected: true, internet: false }, getLastSyncAt: Date.now, getPrimaryLastSyncAt: Date.now,
	refresh, refreshAll: refresh, refreshHost: refresh, reloadHostMetadata: refresh, setWorkerRead: refresh,
	configForHost: () => config, waitForConnection: async () => config, reloadConfig: async () => config,
	setActiveProject: forbidden, switchHost: forbidden, spawn: forbidden, launchConductor: forbidden,
	merge: forbidden, kill: forbidden, renameWorker: forbidden, setWorkerPinned: forbidden,
	restore: forbidden, resumeAgent: forbidden, send: forbidden,
};

function history(sessionId: string, end: number): WireSnapshot {
	const start = Math.max(0, end - 60);
	return {
		conversationId: "chat-" + sessionId, sessionId, harness: "codex", mode: "chat",
		controller: "ready", latestSequence: 600, oldestSequence: start + 1, hasMoreBefore: start > 0,
		settings: {}, capabilities: [],
		turns: Array.from({ length: (end - start) / 2 }, (_, i) => ({
			id: "turn-" + (start / 2 + i), state: "completed", requestedAt: at(start + 2 * i),
		})),
		messages: Array.from({ length: end - start }, (_, offset) => {
			const i = start + offset;
			const id = "C" + label(i);
			const body = i % 2 === 0 ? "Can you check this change on both platforms?"
				: i % 4 === 1 ? "The offline case passes. I’ll check the second device next."
				: "Both devices loaded the saved list. The last selected row stayed in view when the connection came back.";
			return {
				id, turnId: "turn-" + Math.floor(i / 2), sequence: i + 1, revision: 1,
				kind: "message", role: i % 2 ? "assistant" : "user", origin: i % 2 ? "provider" : "human",
				text: id + " " + body, streaming: false, createdAt: at(i),
			};
		}),
	};
}

let interrupted = true;
export function restoreConnection() {
	interrupted = false;
}

export async function answer(input: string, init: RequestInit) {
	const url = new URL(input);
	if (url.hostname !== config.host || (init.method ?? "GET") !== "GET") return forbidden();
	const match = url.pathname.match(/^\/api\/v1\/sessions\/(W\d{4})\/conversation$/);
	if (!match) return new Response("{}");
	if (interrupted && match[1] === "W0001") {
		return new Response('{"error":"Synthetic read failed"}', { status: 500 });
	}
	const end = Number(url.searchParams.get("beforeSequence") ?? 601) - 1;
	return new Response(JSON.stringify(history(match[1], end)));
}
