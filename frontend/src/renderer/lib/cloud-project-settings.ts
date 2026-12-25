import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import type { CloudCpAgentProvider, CloudCpProject, CloudCpProjectAgentConfig, CloudCpProjectSettingsRequest, CloudCpProjectTrackerIntake } from "./cloud-cp";
import { CLOUD_AGENT_PROVIDERS } from "./cloud-agents";

export type CloudProjectRoleDraft = {
	agent: CloudCpAgentProvider | "";
	agentConfig: Required<CloudCpProjectAgentConfig>;
};

export type CloudProjectSettingsDraft = {
	displayName: string;
	defaultBranch: string;
	sessionPrefix: string;
	worker: CloudProjectRoleDraft;
	orchestrator: CloudProjectRoleDraft;
	reviewer: CloudProjectRoleDraft;
	autoReview: boolean;
	workersRequestReview: boolean;
	/** Agents may approve pull requests; off unless an admin turns it on. */
	allowPullRequestApproval: boolean;
	/** Agent commits name the AO GitHub App as a co-author; on unless turned off. */
	coAuthorCommits: boolean;
	/** Orchestrator V2: the chat shows a "While you were away" summary. */
	digestEnabled: boolean;
	intake: { enabled: boolean; repo: string; assignee: string; label: string };
};

// A role without an agent runs the agent its session was started with, and an
// orchestrator-spawned worker of such a project gets Claude Code: the settings
// page names that agent, as a local project names its own.
const DEFAULT_ROLE_AGENT: CloudCpAgentProvider = "claude-code";

export function emptyCloudAgentConfig(): Required<CloudCpProjectAgentConfig> {
	return { model: "", mode: "", effort: "", permissions: "" };
}

function cloudAgent(value: unknown): CloudCpAgentProvider | "" {
	return CLOUD_AGENT_PROVIDERS.find((agent) => agent === value) ?? "";
}

export function cloudProjectSettingsDraft(project: CloudCpProject): CloudProjectSettingsDraft {
	const config = project.config;
	const role = (name: "worker" | "orchestrator"): CloudProjectRoleDraft => ({
		agent: cloudAgent(config[name]?.agent ?? config[`${name}Agent`]) || DEFAULT_ROLE_AGENT,
		agentConfig: { ...emptyCloudAgentConfig(), ...config[name]?.agentConfig },
	});
	const intake: CloudCpProjectTrackerIntake = config.trackerIntake ?? {};
	return {
		displayName: project.displayName,
		defaultBranch: project.defaultBranch,
		sessionPrefix: typeof config.sessionPrefix === "string" ? config.sessionPrefix : "",
		worker: role("worker"),
		orchestrator: role("orchestrator"),
		reviewer: {
			agent: cloudAgent(config.reviewers?.[0]?.harness),
			agentConfig: { ...emptyCloudAgentConfig(), ...config.reviewers?.[0]?.agentConfig },
		},
		// Like local projects, automatic review is off until the project enables it.
		autoReview: config.autoReview ?? false,
		workersRequestReview: config.workersRequestReview ?? false,
		allowPullRequestApproval: config.allowPullRequestApproval ?? false,
		coAuthorCommits: config.coAuthorCommits ?? true,
		digestEnabled: config.digest?.enabled ?? false,
		intake: { enabled: intake.enabled ?? false, repo: intake.repo ?? "", assignee: intake.assignee ?? "", label: intake.label ?? "" },
	};
}

// Send only changed fields. The control plane preserves every omitted setting.
export function cloudProjectSettingsPatch(before: CloudProjectSettingsDraft, after: CloudProjectSettingsDraft): CloudCpProjectSettingsRequest {
	const patch: CloudCpProjectSettingsRequest = {};
	if (before.displayName !== after.displayName) patch.displayName = after.displayName.trim();
	if (before.defaultBranch !== after.defaultBranch) patch.defaultBranch = after.defaultBranch.trim();
	const config: NonNullable<CloudCpProjectSettingsRequest["config"]> = {};
	if (before.sessionPrefix !== after.sessionPrefix) config.sessionPrefix = after.sessionPrefix.trim();
	for (const role of ["worker", "orchestrator"] as const) {
		if (JSON.stringify(before[role]) !== JSON.stringify(after[role])) {
			config[role] = after[role].agent === "" ? null : { agent: after[role].agent, agentConfig: after[role].agentConfig };
		}
	}
	if (JSON.stringify(before.reviewer) !== JSON.stringify(after.reviewer)) {
		const harness = after.reviewer.agent;
		if (harness === "grok") throw new AoError("CLOUD_REVIEWER_UNSUPPORTED", "Grok cannot review Cloud sessions");
		config.reviewers = harness === "" ? [] : [{ harness, agentConfig: after.reviewer.agentConfig }];
	}
	if (before.autoReview !== after.autoReview) config.autoReview = after.autoReview;
	if (before.workersRequestReview !== after.workersRequestReview) config.workersRequestReview = after.workersRequestReview;
	if (before.allowPullRequestApproval !== after.allowPullRequestApproval) config.allowPullRequestApproval = after.allowPullRequestApproval;
	if (before.coAuthorCommits !== after.coAuthorCommits) config.coAuthorCommits = after.coAuthorCommits;
	if (before.digestEnabled !== after.digestEnabled) config.digest = { enabled: after.digestEnabled };
	const intake: NonNullable<typeof config.trackerIntake> = {};
	if (before.intake.enabled && !after.intake.enabled) intake.enabled = false;
	else {
		if (before.intake.enabled !== after.intake.enabled) intake.enabled = after.intake.enabled;
		for (const field of ["repo", "assignee", "label"] as const) {
			if (before.intake[field] !== after.intake[field]) intake[field] = after.intake[field].trim();
		}
	}
	if (Object.keys(intake).length > 0) config.trackerIntake = intake;
	if (Object.keys(config).length > 0) patch.config = config;
	return patch;
}
