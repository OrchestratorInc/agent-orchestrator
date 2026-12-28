// What the V2 orchestrator screens (New orchestrator, Details, opening a chat)
// ask for, from a paired machine or from Orchestrator Cloud: one set of
// screens, and only this file knows the difference.
import * as Crypto from "expo-crypto";
import { useMemo } from "react";
import { addProjectRepo, ApiError, createOrchestratorProject, ensureOrchestratorChat, getProjects, listProjectRepos, listProjectRoutines, removeProjectRepo, setOrchestratorAgent, setOrchestratorIdentity, setRoutinePaused, type NewOrchestratorInput, type OrchestratorRoutine, type ProjectInfo } from "../api";
import { defaultCloudAgent } from "../cloud/agents";
import { useCloud, type CloudScopedWrites } from "../cloud/CloudProvider";
import { collectPages, type CloudClient } from "../cloud/client";
import { CloudError } from "../cloud/errors";
import { cloudProjectInfo, staysV1 } from "../cloud/mapping";
import type { CloudProject, CloudProviderConnection } from "../cloud/types";
import type { ServerConfig } from "../config";
import { CLOUD_AGENT_NEEDED, CLOUD_AGENT_NEEDED_TEXT, parseEnsureChat, type EnsureChatAnswer } from "./ensureChat";
import { parseOrchestratorIdentity, type OrchestratorIdentity } from "./identity";

/** The offering feature a control plane that makes orchestrators sends. */
export const CLOUD_ORCHESTRATORS_FEATURE = "orchestrators";
const CLOUD_OBJECTIVES_FEATURE = "orchestrator.objectives";

/** `source` is what adding it again would take: a folder's path, or a GitHub repository's id. */
export type OrchestratorRepo = { name: string; source?: string; detail?: string; fixed: boolean };

export type OrchestratorBackend = {
	/** Its repos are GitHub repositories, not a machine's folders. */
	cloud: boolean;
	/** Takes how it works toward its objective. */
	objectiveRules: boolean;
	create(input: NewOrchestratorInput): Promise<string>;
	/** Whether a failed create surely made nothing; otherwise its answer was lost. */
	refused(cause: unknown): boolean;
	listProjects(): Promise<ProjectInfo[]>;
	/** Resolves to what was stored, when the answer says. */
	saveIdentity(projectId: string, body: { name?: string; color?: string; objective?: string; objectiveRules?: string }): Promise<OrchestratorIdentity | undefined>;
	/** Sets the agent it runs, or its machine's default when none; not offered for Cloud. */
	setAgent?(projectId: string, agent: NewOrchestratorInput["agent"]): Promise<void>;
	ensureChat(projectId: string): Promise<EnsureChatAnswer>;
	listRepos(projectId: string): Promise<OrchestratorRepo[]>;
	/** One already in the project is not an error. */
	addRepo(projectId: string, source: string): Promise<void>;
	removeRepo(projectId: string, name: string): Promise<void>;
	/** Without those Orchestrator runs for its objective. */
	listRoutines(projectId: string): Promise<OrchestratorRoutine[]>;
	setRoutinePaused(projectId: string, routineId: string, paused: boolean): Promise<void>;
};

const wasRefused = (status: number) => status >= 400 && status < 500 && status !== 408;

export function machineOrchestrators(config: ServerConfig): OrchestratorBackend {
	return {
		cloud: false,
		objectiveRules: true,
		create: (input) => createOrchestratorProject(config, input),
		refused: (cause) => cause instanceof ApiError && cause.status !== undefined && wasRefused(cause.status),
		listProjects: () => getProjects(config),
		saveIdentity: (projectId, body) => setOrchestratorIdentity(config, projectId, body),
		setAgent: (projectId, agent) => setOrchestratorAgent(config, projectId, agent),
		ensureChat: (projectId) => ensureOrchestratorChat(config, projectId),
		listRepos: async (projectId) => (await listProjectRepos(config, projectId)).map(({ name, path, fixed }) => ({ name, fixed, ...(path ? { source: path } : {}) })),
		addRepo: (projectId, path) => addProjectRepo(config, projectId, path),
		removeRepo: (projectId, name) => removeProjectRepo(config, projectId, name),
		listRoutines: (projectId) => listProjectRoutines(config, projectId),
		setRoutinePaused: (projectId, routineId, paused) => setRoutinePaused(config, projectId, routineId, paused),
	};
}

/** A machine's, on the route `connect` finds for each call, so a machine that dropped a moment ago is waited for. */
export function waitingOrchestrators(connect: () => Promise<ServerConfig>): OrchestratorBackend {
	const on = async <T>(call: (backend: OrchestratorBackend) => Promise<T>) => call(machineOrchestrators(await connect()));
	return {
		cloud: false,
		objectiveRules: true,
		create: (input) => on((machine) => machine.create(input)),
		refused: (cause) => cause instanceof ApiError && cause.status !== undefined && wasRefused(cause.status),
		listProjects: () => on((machine) => machine.listProjects()),
		saveIdentity: (projectId, body) => on((machine) => machine.saveIdentity(projectId, body)),
		ensureChat: (projectId) => on((machine) => machine.ensureChat(projectId)),
		listRepos: (projectId) => on((machine) => machine.listRepos(projectId)),
		addRepo: (projectId, source) => on((machine) => machine.addRepo(projectId, source)),
		removeRepo: (projectId, name) => on((machine) => machine.removeRepo(projectId, name)),
		listRoutines: (projectId) => on((machine) => machine.listRoutines(projectId)),
		setRoutinePaused: (projectId, routineId, paused) => on((machine) => machine.setRoutinePaused(projectId, routineId, paused)),
	};
}

export type CloudOrchestratorDeps = {
	client: CloudClient;
	orgId: string;
	connections: readonly CloudProviderConnection[];
	connectionsLoaded?: boolean;
	features: readonly string[];
	/** Shows a project the moment it is made or changed, unless the account or organization changed since this was called. */
	scoped(): Pick<CloudScopedWrites, "upsertProject">;
};

/** A create whose answer was lost keeps its key, so asking again makes nothing twice. */
const createKeys = new Map<string, string>();

/** Orchestrators being opened that are known to run V2, until their chat answers. */
const openingInV2 = new Set<string>();

export function cloudOrchestrators({ client, orgId, connections, connectionsLoaded = false, features, scoped }: CloudOrchestratorDeps): OrchestratorBackend {
	/** Cloud runs every project as V1 until its creator chooses V2, one made as an orchestrator too. */
	const switchToV2 = async (projectId: string) => {
		if (openingInV2.has(projectId)) return;
		const { upsertProject } = scoped();
		const { project } = await client.getProject(orgId, projectId);
		if (staysV1(project)) upsertProject((await client.setOrchestratorMode(orgId, projectId, "v2")).project);
		openingInV2.add(projectId);
	};
	return {
		cloud: true,
		objectiveRules: features.includes(CLOUD_OBJECTIVES_FEATURE),
		create: async ({ name, color, objective, objectiveTemplate }) => {
			const { upsertProject } = scoped();
			const goal = objective?.trim();
			// An older control plane refuses a field it doesn't know.
			const template = goal && objectiveTemplate && features.includes(CLOUD_OBJECTIVES_FEATURE) ? { objectiveTemplate } : {};
			const input = { name: name.trim(), color, ...(goal ? { objective: goal, ...template } : {}) };
			const request = JSON.stringify([orgId, input]);
			const key = createKeys.get(request) ?? Crypto.randomUUID();
			createKeys.set(request, key);
			const { project } = await client.createOrchestrator(orgId, input, key);
			createKeys.delete(request);
			upsertProject(project);
			return project.id;
		},
		refused: (cause) => cause instanceof CloudError && wasRefused(cause.status),
		listProjects: async () => (await collectPages((cursor) => client.listProjects(orgId, { cursor, standaloneAgents: "exclude" }))).map((project) => ({ ...cloudProjectInfo(project), ...(project.privateOrchestrator ? { rootManaged: true, identity: parseOrchestratorIdentity(project.identity) } : {}) })),
		saveIdentity: async (projectId, body) => {
			const { upsertProject } = scoped();
			const { project } = await client.setOrchestratorIdentity(orgId, projectId, body);
			upsertProject(project);
			return parseOrchestratorIdentity(project.identity);
		},
		ensureChat: async (projectId) => {
			// Only a fallback: the control plane starts the agent the project names when it names one.
			const harness = defaultCloudAgent(connections);
			const agentMissing = connectionsLoaded && !harness;
			await switchToV2(projectId);
			const answer = await client.ensureChatOrchestrator(orgId, projectId, harness ? { harness } : {}).then(parseEnsureChat).catch((cause): EnsureChatAnswer => {
				if (agentMissing && cause instanceof CloudError && wasRefused(cause.status)) return { state: "failed" };
				throw cause;
			});
			if (agentMissing && answer.state === "failed") return { ...answer, reasonCode: CLOUD_AGENT_NEEDED, reason: CLOUD_AGENT_NEEDED_TEXT };
			if (answer.state === "ready" || answer.state === "failed") openingInV2.delete(projectId);
			return answer;
		},
		listRepos: async (projectId) => (await client.listProjectRepositories(orgId, projectId)).repositories.map(({ name, url, githubRepositoryId, fullName }) => ({
			name, fixed: false, detail: fullName || url.replace(/^https:\/\/github\.com\//i, ""), ...(githubRepositoryId ? { source: githubRepositoryId } : {}),
		})),
		addRepo: async (projectId, githubRepositoryId) => {
			try {
				await client.addProjectRepository(orgId, projectId, githubRepositoryId);
			} catch (cause) {
				if (!(cause instanceof CloudError && cause.code === "repository_already_added")) throw cause;
			}
		},
		removeRepo: async (projectId, name) => { await client.removeProjectRepository(orgId, projectId, name); },
		listRoutines: async (projectId) => {
			const here = Intl.DateTimeFormat().resolvedOptions().timeZone;
			return (await client.listProjectRoutines(orgId, projectId)).routines
				.filter((routine) => !routine.objectiveManaged)
				.map(({ id, name, scheduleText, timezone, paused, lastResult }) => ({
					id, name, paused, ...(lastResult ? { lastResult } : {}),
					scheduleText: !timezone || sameTimeZone(timezone, here) ? scheduleText : `${scheduleText} (${timezone})`,
				}));
		},
		setRoutinePaused: async (projectId, routineId, paused) => { await client.pauseProjectRoutine(orgId, projectId, routineId, paused); },
	};
}

const WEEK_MS = 7 * 24 * 60 * 60_000;

/** The same clock all year, so the old and new names of one zone (Asia/Calcutta, Asia/Kolkata) match. */
export function sameTimeZone(a: string, b: string): boolean {
	if (a === b) return true;
	const clock = (timeZone: string) => new Intl.DateTimeFormat("en-US", { timeZone, month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" });
	try {
		const [first, second, now] = [clock(a), clock(b), Date.now()];
		// Every week, not two dates: Morocco leaves its usual offset for Ramadan alone.
		return Array.from({ length: 53 }, (_, week) => now + week * WEEK_MS).every((at) => first.format(at) === second.format(at));
	} catch {
		return false;
	}
}

/** Orchestrator Cloud's orchestrators, once signed in. */
export function useCloudOrchestrators(): OrchestratorBackend | undefined {
	const { client, org, connections, connectionsLoaded, status, scoped } = useCloud();
	const orgId = status === "ready" ? org?.id : undefined;
	const features = org?.offering?.features;
	return useMemo(
		() => (orgId ? cloudOrchestrators({ client, orgId, connections, connectionsLoaded, features: features ?? [], scoped }) : undefined),
		[client, connections, connectionsLoaded, features, orgId, scoped],
	);
}

/** Whether this person may change a Cloud project's orchestrator: its owner's own, else an owner's or admin's of the organization. */
export function canManageCloudOrchestrator(project: Pick<CloudProject, "privateOrchestrator"> | undefined, role: string | undefined): boolean {
	return Boolean(project?.privateOrchestrator) || role === "owner" || role === "admin";
}
