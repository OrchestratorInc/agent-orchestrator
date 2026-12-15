import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Trash2 } from "@/components/app-icons";
import { useCloudCp } from "../../hooks/useCloudCp";
import { useCloudOrg } from "../../hooks/useCloudOrg";
import { cloudSkillLibraryQueryKey, cloudSkillSyncQueryKey, useSyncPersonalSkillsToCloud, type SkillSyncSkip } from "../../hooks/useSyncPersonalSkillsToCloud";
import { apiClient } from "../../lib/api-client";
import type { CloudCpClient, CloudCpPersonalSkill } from "../../lib/cloud-cp";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./SettingsRow";

/**
 * Turns Cloud skills off: removes the skills this computer uploaded, then
 * stops giving sessions any. Skills added in Cloud or by another computer
 * stay listed, for the person to remove here.
 */
export async function turnOffCloudSkills(cloud: Pick<CloudCpClient, "listPersonalSkills" | "deletePersonalSkill" | "putPersonalSkillSettings">) {
	const { data } = await apiClient.GET("/api/v1/settings/cloud-skills/local");
	const device = data?.device;
	const library = await cloud.listPersonalSkills();
	if (device) {
		for (const skill of library.skills) {
			if (skill.source === "laptop" && skill.device === device) await cloud.deletePersonalSkill(skill.folder, { source: "laptop", device });
		}
	}
	return cloud.putPersonalSkillSettings({ enabled: false });
}

function megabytes(bytes: number): string {
	return (bytes / (1 << 20)).toFixed(1);
}

/**
 * The person's own skills in their Cloud sessions: an explicit opt-in that
 * uploads the skills on this computer, an opt-in per team organization, and
 * the library itself, where a skill added in Cloud or by another computer can
 * be removed. Shown to a signed-in Cloud user.
 */
export function CloudSkillsRows() {
	const { t } = useTranslation();
	const { client, ready, baseUrl, userId } = useCloudCp();
	const { org } = useCloudOrg();
	const queryClient = useQueryClient();
	const sync = useSyncPersonalSkillsToCloud();
	const libraryKey = [...cloudSkillLibraryQueryKey, baseUrl, userId];
	const library = useQuery({ queryKey: libraryKey, enabled: ready, queryFn: ({ signal }) => client.listPersonalSkills({ signal }) });
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState(false);
	if (!ready || library.data === undefined) return null;
	const current = library.data;
	const device = sync.data?.device ?? "";
	const teamOrg = org && (org.kind === "team" || org.kind === "enterprise") ? org : undefined;

	const run = async (change: () => Promise<unknown>) => {
		setSaving(true);
		setError(false);
		try {
			await change();
		} catch {
			setError(true);
		} finally {
			setSaving(false);
			await queryClient.invalidateQueries({ queryKey: libraryKey });
			await queryClient.invalidateQueries({ queryKey: cloudSkillSyncQueryKey });
		}
	};
	const setEnabled = (enabled: boolean) => run(() => (enabled ? client.putPersonalSkillSettings({ enabled: true }) : turnOffCloudSkills(client)));
	const setTeamOrg = (on: boolean) => {
		if (!teamOrg) return;
		const others = current.orgIds.filter((id) => id !== teamOrg.id);
		void run(() => client.putPersonalSkillSettings({ orgIds: on ? [...others, teamOrg.id] : others }));
	};
	const remove = (skill: CloudCpPersonalSkill) => void run(() => client.deletePersonalSkill(skill.folder));

	return (
		<>
			<SettingsRow
				label={t("settings.cloudSkills.label")}
				description={
					<span className={cn(error && "text-error")} role={error ? "alert" : undefined}>
						{error ? t("settings.cloudSkills.saveFailed") : t("settings.cloudSkills.description")}
					</span>
				}
			>
				<Switch aria-label={t("settings.cloudSkills.label")} checked={current.enabled} disabled={saving} onCheckedChange={(on) => void setEnabled(on)} />
			</SettingsRow>
			{current.enabled && teamOrg ? (
				<SettingsRow label={t("settings.cloudSkills.teamOrg", { org: teamOrg.displayName })} description={t("settings.cloudSkills.teamOrgDescription")}>
					<Switch
						aria-label={t("settings.cloudSkills.teamOrg", { org: teamOrg.displayName })}
						checked={current.orgIds.includes(teamOrg.id)}
						disabled={saving}
						onCheckedChange={setTeamOrg}
					/>
				</SettingsRow>
			) : null}
			{current.enabled || current.skills.length > 0 ? (
				<SettingsRow
					label={t("settings.cloudSkills.library")}
					description={t("settings.cloudSkills.usage", {
						count: current.skills.length,
						used: megabytes(current.usedBytes),
						limit: megabytes(current.limitBytes),
					})}
				/>
			) : null}
			{current.skills.map((skill) => {
				const mine = skill.source === "laptop" && skill.device === device && device !== "";
				const origin = skill.source === "cloud" ? t("settings.cloudSkills.fromCloud") : mine ? t("settings.cloudSkills.fromThisComputer") : t("settings.cloudSkills.fromOtherComputer");
				return (
					<SettingsRow key={skill.folder} label={skill.name} description={origin}>
						{mine ? null : (
							<Button variant="ghost" size="icon-sm" disabled={saving} aria-label={t("settings.cloudSkills.remove", { name: skill.name })} onClick={() => remove(skill)}>
								<Trash2 className="size-icon-sm" aria-hidden="true" />
							</Button>
						)}
					</SettingsRow>
				);
			})}
			{current.enabled && sync.error ? (
				<SettingsRow label={t("settings.cloudSkills.syncFailed")} />
			) : null}
			{current.enabled && (sync.data?.skipped.length ?? 0) > 0 ? (
				<SettingsRow
					label={t("settings.cloudSkills.skipped")}
					description={<SkippedList skipped={sync.data?.skipped ?? []} />}
				/>
			) : null}
		</>
	);
}

function SkippedList({ skipped }: { skipped: SkillSyncSkip[] }) {
	const { t } = useTranslation();
	return (
		<span className="flex flex-col">
			{skipped.map((skip) => (
				<span key={skip.folder}>
					{skip.reason === "unreadable" && skip.message
						? t("settings.cloudSkills.skip.unreadableBecause", { folder: skip.folder, reason: skip.message })
						: skip.reason === "refused" && skip.message
							? t("settings.cloudSkills.skip.refusedBecause", { folder: skip.folder, reason: skip.message })
							: t(`settings.cloudSkills.skip.${skip.reason}`, { folder: skip.folder })}
				</span>
			))}
		</span>
	);
}
