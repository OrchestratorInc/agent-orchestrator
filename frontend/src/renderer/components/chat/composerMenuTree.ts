/**
 * The `/` and `@` menus as a tree.
 *
 * A bare `/` or `@` opens the top level, where a group (Skills, Files,
 * Sessions…) opens its own level in place, with a row at the top to go back.
 * Typing more leaves the tree for a flat list of matches from every level.
 * Rows carry no section titles or badges: an icon, a name and a quiet line.
 */

import type { ArtifactKind } from "../../types/workspace";
import type { ChatSkill } from "../../types/conversation";
import type { ComposerFeatureEntry } from "./composerFeatures";
import {
	MAX_SUGGESTIONS,
	rankSkills,
	sessionReference,
	skillDetail,
	skillLabel,
	skillNamespace,
	type ComposerPullRequestCandidate,
	type ComposerSessionCandidate,
	type MenuLevel,
	type Suggestion,
	type SuggestionIcon,
} from "./composerSuggest";

/** Values no file, skill or link can take, for rows that only move around the tree. */
const BACK_VALUE = "\u0000back";
const openValue = (level: MenuLevel) => `\u0000open:${level.join("\u0000")}`;

export const SKILLS_GROUP = "skills";
export const FILES_GROUP = "files";
export const SESSIONS_GROUP = "sessions";
export const PULL_REQUESTS_GROUP = "pullRequests";
export const ARTIFACTS_GROUP = "artifacts";
export const PEOPLE_GROUP = "people";
export const ORCHESTRATORS_GROUP = "orchestrators";

function backRow(label: string, to: MenuLevel, detail?: string): Suggestion {
	return { value: BACK_VALUE, label, detail, back: to };
}

/** Whether a row only moves around the tree, so Enter must not insert its value. */
export function isTreeMove(item: Suggestion): boolean {
	return Boolean(item.back) || (Boolean(item.opens) && item.value.startsWith("\u0000"));
}

export function sameLevel(a: MenuLevel, b: MenuLevel): boolean {
	return a.length === b.length && a.every((part, index) => part === b[index]);
}

// ── `/` ─────────────────────────────────────────────────────────────────────

export type SlashMenuLabels = {
	skills: string;
	skillCount: (count: number) => string;
};

export type SlashMenuSource = {
	/** The agent's skills, and skills Orchestrator shares with it. */
	skills: readonly ChatSkill[];
	/** Orchestrator's own commands, such as /compact and /model. */
	commands: readonly ChatSkill[];
	features: readonly ComposerFeatureEntry[];
	/** The session's own agent, for the /model row's logo. */
	provider?: string;
};

function skillRow(skill: ChatSkill): Suggestion {
	return { value: skill.name, label: skillLabel(skill), detail: skillDetail(skill), icon: { kind: "skill" } };
}

function byLabel(a: Suggestion, b: Suggestion): number {
	return a.label.localeCompare(b.label, undefined, { sensitivity: "base" });
}

function commandRow(command: ChatSkill, provider: string | undefined): Suggestion {
	return {
		value: command.name,
		label: skillLabel(command),
		detail: skillDetail(command),
		icon: command.name === "compact"
			? { kind: "compact" }
			: provider ? { kind: "agent", provider } : { kind: "skill" },
	};
}

export function slashMenu(source: SlashMenuSource, level: MenuLevel, query: string, labels: SlashMenuLabels): Suggestion[] {
	if (query.trim() !== "") {
		const needle = query.trim().toLowerCase();
		const featureSkills: ChatSkill[] = source.features.map((feature) => ({
			name: feature.id,
			displayName: feature.label,
			description: feature.description,
			source: "AO",
		}));
		const byId = new Map(source.features.map((feature) => [feature.id as string, feature]));
		const features = rankSkills(featureSkills, query).flatMap((match) => {
			const feature = byId.get(match.value);
			return feature ? [featureRow(feature)] : [];
		});
		const commandNames = new Set(source.commands.map((command) => command.name));
		const rest = rankSkills([...source.commands, ...source.skills], query).map((match) => {
			const command = source.commands.find((candidate) => candidate.name === match.value);
			if (command && commandNames.has(match.value)) return commandRow(command, source.provider);
			return { ...match, badge: undefined, icon: { kind: "skill" as const } };
		});
		const shown = features.slice(0, MAX_SUGGESTIONS);
		const rows = [...rest.slice(0, MAX_SUGGESTIONS - shown.length), ...shown];
		const priority = (row: Suggestion) => {
			const id = row.feature?.id.toLowerCase();
			if (id === needle) return 0;
			if (row.value.toLowerCase() === needle) return 1;
			if (id?.startsWith(needle)) return 2;
			return 3;
		};
		return rows.sort((a, b) => priority(a) - priority(b));
	}

	const [group, plugin] = level;
	if (group === SKILLS_GROUP) {
		if (plugin !== undefined) {
			const inPlugin = source.skills.filter((skill) => skillNamespace(skill.name) === plugin).map(skillRow).sort(byLabel);
			return [backRow(pluginLabel(plugin), [SKILLS_GROUP]), ...inPlugin];
		}
		const plugins = new Map<string, number>();
		const loose: Suggestion[] = [];
		for (const skill of source.skills) {
			const namespace = skillNamespace(skill.name);
			if (namespace) plugins.set(namespace, (plugins.get(namespace) ?? 0) + 1);
			else loose.push(skillRow(skill));
		}
		const folders = [...plugins.entries()]
			.map(([name, count]): Suggestion => ({
				value: openValue([SKILLS_GROUP, name]),
				label: pluginLabel(name),
				detail: labels.skillCount(count),
				opens: [SKILLS_GROUP, name],
				icon: { kind: "group", group: "plugin" },
			}))
			.sort(byLabel);
		return [backRow(labels.skills, []), ...folders, ...loose.sort(byLabel)];
	}

	const rows: Suggestion[] = [];
	if (source.skills.length > 0) {
		rows.push({
			value: openValue([SKILLS_GROUP]),
			label: labels.skills,
			detail: labels.skillCount(source.skills.length),
			opens: [SKILLS_GROUP],
			icon: { kind: "group", group: "skills" },
		});
	}
	rows.push(...source.features.map(featureRow));
	rows.push(...source.commands.map((command) => commandRow(command, source.provider)));
	return rows;
}

function featureRow(feature: ComposerFeatureEntry): Suggestion {
	return {
		value: `\u0000feature:${feature.id}`,
		label: feature.label,
		detail: feature.description,
		feature: feature.chip,
		icon: { kind: "feature", id: feature.id },
	};
}

/** A plugin's folder reads as its name titled: `compound-engineering` is "Compound Engineering". */
function pluginLabel(namespace: string): string {
	return skillLabel({ name: namespace, displayName: namespace, source: "agent" });
}

// ── `@` ─────────────────────────────────────────────────────────────────────

export type ComposerArtifactCandidate = {
	/** The picker's key for the artifact. */
	key: string;
	name: string;
	/** Its project or session, said quietly after the name. */
	detail?: string;
	artifact: { kind: ArtifactKind; path: string };
};

export type MentionTreeLabels = {
	files: string;
	/** Said beside Files, and on each folder's back row, when the worktree's file list was capped. */
	filesDetail?: string;
	sessions: string;
	pullRequests: string;
	artifacts: string;
	people: string;
	orchestrators: string;
	sessionCount: (count: number) => string;
	artifactCount: (count: number) => string;
};

export type MentionTreeSource = {
	filePaths: readonly string[];
	sessions: readonly ComposerSessionCandidate[];
	pullRequests: readonly ComposerPullRequestCandidate[];
	artifacts: readonly ComposerArtifactCandidate[];
	/** People and teams, in a Cloud session; empty elsewhere. */
	people: readonly Suggestion[];
	/** The other orchestrators an orchestrator chat can mention, listed under Orchestrators. */
	bots?: readonly Suggestion[];
};

/**
 * The `@` menu's tree for a bare `@`. A typed query is the flat list the
 * composer ranks itself; this only draws the levels.
 */
export function mentionTree(source: MentionTreeSource, level: MenuLevel, labels: MentionTreeLabels): Suggestion[] {
	const [group, folder] = level;
	if (group === FILES_GROUP) return fileLevel(source.filePaths, folder ?? "", labels.files, labels.filesDetail);
	if (group === SESSIONS_GROUP) {
		return [backRow(labels.sessions, []), ...source.sessions.map((session): Suggestion => ({
			value: session.href,
			label: session.title,
			detail: session.detail,
			reference: sessionReference(session),
		}))];
	}
	if (group === PULL_REQUESTS_GROUP) {
		return [backRow(labels.pullRequests, []), ...source.pullRequests.map((pullRequest): Suggestion => ({
			value: pullRequest.url,
			label: `#${pullRequest.number}`,
			detail: pullRequest.detail,
			reference: { kind: "link", href: pullRequest.url },
		}))];
	}
	if (group === ARTIFACTS_GROUP) {
		return [backRow(labels.artifacts, []), ...source.artifacts.slice(0, MAX_SUGGESTIONS).map(artifactRow)];
	}
	if (group === PEOPLE_GROUP) return [backRow(labels.people, []), ...source.people];
	if (group === ORCHESTRATORS_GROUP) return [backRow(labels.orchestrators, []), ...(source.bots ?? [])];

	const rows: Suggestion[] = [];
	const top = (id: string, label: string, groupIcon: Extract<SuggestionIcon, { kind: "group" }>["group"], detail?: string) =>
		rows.push({ value: openValue([id]), label, detail, opens: [id], icon: { kind: "group", group: groupIcon } });
	if (source.bots?.length) top(ORCHESTRATORS_GROUP, labels.orchestrators, "orchestrators");
	if (source.people.length > 0) top(PEOPLE_GROUP, labels.people, "people");
	if (source.filePaths.length > 0) top(FILES_GROUP, labels.files, "files", labels.filesDetail);
	if (source.sessions.length > 0) top(SESSIONS_GROUP, labels.sessions, "sessions", labels.sessionCount(source.sessions.length));
	if (source.pullRequests.length > 0) top(PULL_REQUESTS_GROUP, labels.pullRequests, "pullRequests");
	if (source.artifacts.length > 0) top(ARTIFACTS_GROUP, labels.artifacts, "artifacts", labels.artifactCount(source.artifacts.length));
	return rows;
}

export function artifactRow(candidate: ComposerArtifactCandidate): Suggestion {
	return {
		value: `\u0000artifact:${candidate.key}`,
		label: candidate.name,
		detail: candidate.detail,
		artifact: candidate.key,
		icon: { kind: "artifact", artifact: candidate.artifact },
	};
}

/** Artifacts whose name has the query in it, for a typed `@`. */
export function matchArtifacts(artifacts: readonly ComposerArtifactCandidate[], query: string, limit: number): Suggestion[] {
	const needle = query.trimStart().toLowerCase();
	if (!needle) return [];
	return artifacts.filter((candidate) => candidate.name.toLowerCase().includes(needle)).slice(0, limit).map(artifactRow);
}

/**
 * One folder of the worktree: its folders first, then its files, each by name.
 * A folder row opens it, and Enter still attaches the folder itself.
 */
function fileLevel(paths: readonly string[], folder: string, filesLabel: string, cappedDetail?: string): Suggestion[] {
	const folders = new Set<string>();
	const files: string[] = [];
	for (const path of paths) {
		if (!path.startsWith(folder)) continue;
		const rest = path.slice(folder.length);
		if (rest === "") continue;
		const slash = rest.indexOf("/");
		if (slash < 0) files.push(path);
		else folders.add(rest.slice(0, slash));
	}
	const name = (value: string) => value.toLowerCase();
	const parent = folder.slice(0, folder.slice(0, -1).lastIndexOf("/") + 1);
	const here = folder ? folder.slice(parent.length, -1) : filesLabel;
	return [
		backRow(here, folder ? [FILES_GROUP, ...(parent ? [parent] : [])] : [], cappedDetail),
		...[...folders].sort((a, b) => name(a).localeCompare(name(b))).map((child): Suggestion => ({
			value: `${folder}${child}/`,
			label: child,
			opens: [FILES_GROUP, `${folder}${child}/`],
		})),
		...files.sort((a, b) => name(a).localeCompare(name(b))).map((path): Suggestion => ({
			value: path,
			label: path.slice(folder.length),
		})),
	];
}

/** A Cloud session's people and teams for the People level, without their section titles or badges. */
export function peopleRows(rows: readonly Suggestion[]): Suggestion[] {
	return rows.filter((row) => row.mention).map((row) => ({ ...row, section: undefined, badge: undefined }));
}

