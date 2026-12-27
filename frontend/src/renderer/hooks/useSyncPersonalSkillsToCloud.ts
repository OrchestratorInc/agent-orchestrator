import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import { apiClient } from "../lib/api-client";
import type { CloudCpClient } from "../lib/cloud-cp/client";
import { CloudSkillUploadError, uploadCloudPersonalSkill } from "../lib/cloud-personal-skills";
import { useCloudCp } from "./useCloudCp";
import { cloudPoll } from "../lib/cloud-poll";

const SYNC_INTERVAL_MS = 10 * 60_000;
export const SKILL_FOLDER = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,127}$/;

export type SkillSyncSkipReason = "elsewhere" | "folder" | "unreadable" | "full" | "refused";

/** A local skill this computer did not upload, and why. */
export interface SkillSyncSkip {
	folder: string;
	reason: SkillSyncSkipReason;
	message?: string;
}

export interface SkillSyncResult {
	/** False while the person has Cloud skills off; nothing was read or sent. */
	enabled: boolean;
	device: string;
	skipped: SkillSyncSkip[];
}

export interface SkillSyncDeps {
	cloud: Pick<CloudCpClient, "listPersonalSkills" | "deletePersonalSkill">;
	upload: (folder: string, device: string, bundle: Uint8Array, sha256: string, signal?: AbortSignal) => Promise<void>;
}

/**
 * Brings this computer's own skills into the person's Cloud library while
 * they have Cloud skills on: uploads new and changed ones, and removes the
 * ones this computer uploaded that are gone from it. A skill added in Cloud
 * or uploaded by another computer is left alone, and a folder that exists but
 * cannot be read keeps its Cloud copy.
 */
export async function syncPersonalSkillsToCloud(deps: SkillSyncDeps, signal?: AbortSignal): Promise<SkillSyncResult> {
	const library = await deps.cloud.listPersonalSkills({ signal });
	if (!library.enabled) return { enabled: false, device: "", skipped: [] };
	const { data, error } = await apiClient.GET("/api/v1/settings/cloud-skills/local", { signal });
	if (error || !data) throw new AoError("CLOUD_SKILLS_LOCAL_UNREADABLE", "This computer's skills could not be read.");
	const { device } = data;
	const stored = new Map(library.skills.map((skill) => [skill.folder, skill]));
	const here = new Set([...data.skills.map((skill) => skill.folder), ...data.unreadable.map((skill) => skill.folder)]);
	const skipped: SkillSyncSkip[] = data.unreadable.map((skill) => ({ folder: skill.folder, reason: "unreadable", message: skill.reason }));
	let full = false;
	for (const skill of data.skills) {
		const current = stored.get(skill.folder);
		if (current && (current.source === "cloud" || (current.device !== null && current.device !== device))) {
			skipped.push({ folder: skill.folder, reason: "elsewhere" });
			continue;
		}
		if (current?.hash === skill.hash) continue;
		if (!SKILL_FOLDER.test(skill.folder)) {
			skipped.push({ folder: skill.folder, reason: "folder" });
			continue;
		}
		if (full) {
			skipped.push({ folder: skill.folder, reason: "full" });
			continue;
		}
		const bundle = await apiClient.GET("/api/v1/settings/cloud-skills/local/{folder}/bundle", {
			params: { path: { folder: skill.folder } },
			parseAs: "arrayBuffer",
			signal,
		});
		const sha256 = bundle.response.headers.get("X-AO-Skill-SHA256");
		if (bundle.error || !(bundle.data instanceof ArrayBuffer) || !sha256) {
			const message = bundle.error ? bundle.error.message || "the skill could not be packed" : "the skill was packed without its hash";
			skipped.push({ folder: skill.folder, reason: "unreadable", message });
			continue;
		}
		try {
			await deps.upload(skill.folder, device, new Uint8Array(bundle.data), sha256, signal);
		} catch (failure) {
			if (!(failure instanceof CloudSkillUploadError) || failure.status === 0 || failure.status >= 500) throw failure;
			if (failure.code === "skill_library_full") full = true;
			skipped.push({
				folder: skill.folder,
				reason: failure.code === "skill_library_full" ? "full" : failure.code === "skill_source_conflict" ? "elsewhere" : "refused",
				message: failure.message,
			});
		}
	}
	for (const skill of library.skills) {
		if (skill.source === "laptop" && skill.device === device && !here.has(skill.folder)) {
			await deps.cloud.deletePersonalSkill(skill.folder, { source: "laptop", device }, { signal });
		}
	}
	return { enabled: true, device, skipped };
}

export const cloudSkillSyncQueryKey = ["cloud-skills-sync"] as const;
export const cloudSkillLibraryQueryKey = ["cloud-skill-library"] as const;

/**
 * Keeps the Cloud library in step with this computer while the person has
 * Cloud skills on, every ten minutes; Settings reads the same query for what
 * was left out.
 */
export function useSyncPersonalSkillsToCloud() {
	const { client, ready, baseUrl, userId } = useCloudCp();
	const queryClient = useQueryClient();
	return useQuery({
		queryKey: [...cloudSkillSyncQueryKey, baseUrl, userId],
		enabled: ready,
		refetchOnWindowFocus: false,
		retry: false,
		queryFn: async ({ signal }) => {
			try {
				return await syncPersonalSkillsToCloud({
					cloud: client,
					upload: (folder, device, bundle, sha256, uploadSignal) => uploadCloudPersonalSkill(baseUrl, folder, { source: "laptop", device }, bundle, sha256, uploadSignal, userId),
				}, signal);
			} finally {
				const libraryKey = [...cloudSkillLibraryQueryKey, baseUrl, userId];
				await queryClient.cancelQueries({ queryKey: libraryKey });
				void queryClient.invalidateQueries({ queryKey: libraryKey });
			}
		},
		refetchInterval: (query) => cloudPoll(query, SYNC_INTERVAL_MS),
	});
}
