import { useEffect } from "react";
import { apiClient } from "../lib/api-client";
import { CloudCpError } from "../lib/cloud-cp/errors";
import type { CloudCpClient } from "../lib/cloud-cp/client";
import { useCloudCp } from "./useCloudCp";
import { useSettings } from "./useSettings";

const SYNC_INTERVAL_MS = 10 * 60_000;

export async function syncPersonalSkillsToCloud(cloud: CloudCpClient, signal?: AbortSignal): Promise<void> {
	const { data, error } = await apiClient.GET("/api/v1/settings/skill-sharing/skills", { signal });
	if (error || !data) return;
	if (!data.enabled) {
		await cloud.putPersonalSkillSettings({ enabled: false }, { signal });
		return;
	}
	const library = await cloud.listPersonalSkills({ signal });
	const stored = new Map(library.skills.map((skill) => [skill.folder, skill]));
	const here = new Set<string>();
	for (const skill of data.skills) {
		here.add(skill.folder);
		const current = stored.get(skill.folder);
		if (current && (current.source === "cloud" || current.hash === skill.hash)) continue;
		const bundle = await apiClient.GET("/api/v1/settings/skill-sharing/skills/{folder}/bundle", {
			params: { path: { folder: skill.folder } },
			parseAs: "blob",
			signal,
		});
		if (bundle.error || !(bundle.data instanceof Blob)) continue;
		try {
			await cloud.putPersonalSkill(skill.folder, bundle.data, skill.hash, { signal });
		} catch (failure) {
			if (failure instanceof CloudCpError && failure.code === "skill_library_full") break;
			if (!(failure instanceof CloudCpError) || failure.status === 0 || failure.status >= 500) throw failure;
		}
	}
	for (const skill of library.skills) {
		if (skill.source === "laptop" && !here.has(skill.folder)) await cloud.deletePersonalSkill(skill.folder, { signal });
	}
	if (!library.enabled) await cloud.putPersonalSkillSettings({ enabled: true }, { signal });
}

export function useSyncPersonalSkillsToCloud(): void {
	const { client, ready, userId } = useCloudCp();
	const { settings } = useSettings();
	const sharing = settings?.skillSharing;
	useEffect(() => {
		if (!ready || sharing === undefined) return;
		const controller = new AbortController();
		const sync = () => void syncPersonalSkillsToCloud(client, controller.signal).catch(() => undefined);
		sync();
		const timer = setInterval(sync, SYNC_INTERVAL_MS);
		return () => {
			controller.abort();
			clearInterval(timer);
		};
	}, [client, ready, sharing, userId]);
}
