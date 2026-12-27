import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronRight } from "@/components/app-icons";
import { useCloudCp } from "../../hooks/useCloudCp";
import { useCloudOrg } from "../../hooks/useCloudOrg";
import { cloudSkillLibraryQueryKey, cloudSkillSyncQueryKey, useSyncPersonalSkillsToCloud } from "../../hooks/useSyncPersonalSkillsToCloud";
import { apiClient } from "../../lib/api-client";
import type { CloudCpClient } from "../../lib/cloud-cp";
import { cn } from "../../lib/utils";
import { Pressable } from "../ui/pressable";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./SettingsRow";
import { isWebApp } from "../../lib/web-app";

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

/**
 * The person's own skills in their Cloud sessions: an explicit opt-in that
 * uploads the skills on this computer, an opt-in per team organization, and a
 * row that opens the Skills page (CloudSkillsPage) listing them. Shown to a
 * signed-in Cloud user.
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

	return (
		<>
			{isWebApp ? null : <SettingsRow
				label={t("settings.cloudSkills.label")}
				description={
					<span className={cn(error && "text-error")} role={error ? "alert" : undefined}>
						{error ? t("settings.cloudSkills.saveFailed") : t("settings.cloudSkills.description")}
					</span>
				}
			>
				<Switch aria-label={t("settings.cloudSkills.label")} checked={current.enabled} disabled={saving} onCheckedChange={(on) => void setEnabled(on)} />
			</SettingsRow>}
			{isWebApp && error ? <SettingsRow label={<span className="text-error" role="alert">{t("settings.cloudSkills.saveFailed")}</span>} /> : null}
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
			<CheckAllSkillsRow count={current.skills.length} />
			{current.enabled && sync.error ? (
				<SettingsRow label={t("settings.cloudSkills.syncFailed")} />
			) : null}
		</>
	);
}

/** Opens the Skills page from General's Cloud section; null where there is no page to open. */
export const CloudSkillsPageContext = createContext<{ open: () => void; returning: boolean } | null>(null);

function CheckAllSkillsRow({ count }: { count: number }) {
	const { t } = useTranslation();
	const page = useContext(CloudSkillsPageContext);
	const rowRef = useRef<HTMLButtonElement>(null);
	const returning = page?.returning ?? false;
	useEffect(() => {
		if (returning) rowRef.current?.focus();
	}, [returning]);
	if (!page) return null;
	return (
		<Pressable
			ref={rowRef}
			className="settings-row-bar flex w-full items-center gap-3 transition-colors duration-(--duration-fast) hover:bg-(--color-bg-settings-row-hover) focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
			onClick={page.open}
			data-cloud-skills-open=""
		>
			<span className="min-w-0 flex-1 truncate text-left text-sm leading-5 text-settings-label">{t("settings.cloudSkills.checkAll")}</span>
			<span className="shrink-0 text-control tabular-nums text-settings-muted">{t("settings.cloudSkills.count", { count })}</span>
			<ChevronRight className="size-icon-sm shrink-0 text-passive" aria-hidden="true" />
		</Pressable>
	);
}
