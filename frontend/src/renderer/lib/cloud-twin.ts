import { CLOUD_AGENT_PROVIDERS } from "./cloud-agents";
import type { CloudCpClient, CloudCpProject, CloudCpProjectSettingsRequest } from "./cloud-cp";
import { CloudCpError } from "./cloud-cp";
import { clientForSessionHost } from "./host-clients";
import { cloudHarness } from "./move-session";

/** What a project's place in Cloud takes from the orchestrator it belongs to. */
export type TwinIdentity = { orchestratorId?: string; name: string; color: string };

type TwinClient = Pick<CloudCpClient, "createOrchestrator" | "listProjects" | "listProjectRepositories" | "addProjectRepository" | "setOrchestratorMode" | "updateProjectSettings">;
type TwinProject = Pick<CloudCpProject, "id" | "orchestratorMode">;

/**
 * The identity of an orchestrator of this computer with its permanent id. A
 * project has none until its orchestrator is first used, and without it a
 * second try would make a second Cloud project. Any edit gives it one.
 */
export async function permanentIdentity(project: { id: string; identity?: TwinIdentity }): Promise<TwinIdentity | undefined> {
	if (!project.identity || project.identity.orchestratorId) return project.identity;
	const { data, error } = await clientForSessionHost(undefined).PATCH("/api/v1/projects/{id}/identity", { params: { path: { id: project.id } }, body: {} });
	if (error) throw error;
	return data.project.identity ?? project.identity;
}

type RoleSettings = NonNullable<NonNullable<CloudCpProjectSettingsRequest["config"]>["worker"]>;

/**
 * The agents, models and efforts chosen for a project of this computer, as
 * Cloud keeps them. Permissions stay out: each place has its own default.
 */
async function agentChoices(projectId: string): Promise<CloudCpProjectSettingsRequest["config"]> {
	const { data } = await clientForSessionHost(undefined).GET("/api/v1/projects/{id}", { params: { path: { id: projectId } } });
	const project = data?.project;
	if (!project || !("config" in project) || !project.config) return undefined;
	const { config } = project;
	const role = (own: typeof config.worker): RoleSettings | undefined => {
		const agent = cloudHarness(own?.agent || project.agent || "");
		// The daemon gives every agent the project's own choice, and a role's over it.
		const model = own?.agentConfig?.model || config.agentConfig?.model;
		const effort = own?.agentConfig?.effort || config.agentConfig?.effort;
		if (!(CLOUD_AGENT_PROVIDERS as readonly string[]).includes(agent) || !(own?.agent || model || effort)) return undefined;
		return { agent, ...(model || effort ? { agentConfig: { ...(model ? { model } : {}), ...(effort ? { effort } : {}) } } : {}) } as RoleSettings;
	};
	const worker = role(config.worker);
	const orchestrator = role(config.orchestrator);
	return worker || orchestrator ? { ...(worker ? { worker } : {}), ...(orchestrator ? { orchestrator } : {}) } : undefined;
}

const MAX_NAME_TRIES = 5;
/** 100 projects a page. */
const MAX_PAGES = 20;

/**
 * The Cloud project that belongs to an orchestrator of this computer, made
 * when there is none: it carries the orchestrator's permanent id, so both are
 * one orchestrator wherever its work runs. The Cloud project starts no
 * orchestrator of its own. Safe to call again after a failure: the project is
 * looked up first, and only repositories it lacks are added. A new one takes
 * the agents and models chosen for the project here; later both places keep
 * their own.
 */
export async function ensureCloudTwin(
	cloud: TwinClient,
	orgId: string,
	localProjectId: string,
	identity: TwinIdentity,
	githubRepositoryIds: readonly string[],
	known?: TwinProject,
): Promise<string> {
	const found = known ?? await findTwin(cloud, orgId, identity.orchestratorId);
	const { id: projectId, orchestratorMode } = found ?? await createTwin(cloud, orgId, identity);
	if (!found) {
		// Without them it works too, with Cloud's own defaults.
		await agentChoices(localProjectId).then((config) => config && cloud.updateProjectSettings(orgId, projectId, { config })).catch(() => undefined);
	}
	// It is one orchestrator, so it runs the same version in both places; a new Cloud project starts on V1.
	if (orchestratorMode !== "v2") await cloud.setOrchestratorMode(orgId, projectId, "v2");
	const { repositories } = await cloud.listProjectRepositories(orgId, projectId);
	const attached = new Set(repositories.map((repository) => repository.githubRepositoryId));
	// One at a time: the first to join an empty project becomes its main one.
	for (const id of githubRepositoryIds) {
		if (attached.has(id)) continue;
		await cloud.addProjectRepository(orgId, projectId, id);
		attached.add(id);
	}
	return projectId;
}

async function findTwin(cloud: TwinClient, orgId: string, orchestratorId: string | undefined): Promise<TwinProject | undefined> {
	if (!orchestratorId) return undefined;
	let cursor: string | undefined;
	for (let page = 0; page < MAX_PAGES; page += 1) {
		const answer = await cloud.listProjects(orgId, { limit: 100, cursor, standaloneAgents: "exclude" });
		const found = answer.items.find((project: CloudCpProject) => project.identity?.orchestratorId === orchestratorId);
		if (found) return found;
		if (!answer.page.hasMore || !answer.page.nextCursor || answer.page.nextCursor === cursor) return undefined;
		cursor = answer.page.nextCursor;
	}
	return undefined;
}

async function createTwin(cloud: TwinClient, orgId: string, identity: TwinIdentity): Promise<TwinProject> {
	let { orchestratorId } = identity;
	for (let attempt = 1; ; attempt += 1) {
		const name = attempt === 1 ? identity.name : `${identity.name} ${attempt}`;
		try {
			const { project } = await cloud.createOrchestrator(
				orgId,
				{ name, color: identity.color, ...(orchestratorId ? { orchestratorId } : {}) },
				// The same request again answers with the project it made, even when its answer was lost.
				orchestratorId ? { idempotencyKey: `twin-${orchestratorId}-${attempt}` } : undefined,
			);
			return project;
		} catch (error) {
			const code = error instanceof CloudCpError ? error.code : undefined;
			// A Cloud project of this orchestrator was removed before: its id stays taken, and the link joins the new one instead.
			if (code === "orchestrator_id_taken" && orchestratorId) orchestratorId = undefined;
			else if (code !== "orchestrator_name_taken" || attempt >= MAX_NAME_TRIES) throw error;
		}
	}
}
