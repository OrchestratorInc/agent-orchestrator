import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useCloudCp } from "../hooks/useCloudCp";
import { useCloudOffering } from "../hooks/useCloudOffering";
import { useComputeChoices } from "../hooks/useCompute";
import type { CloudCpProject } from "../lib/cloud-cp";
import { computeConnectionReady, projectDefaultComputeConnectionId } from "../lib/compute";
import { SettingsOptionMenu, type SettingsOption } from "./settings/SettingsOptionMenu";
import { SettingsRow } from "./settings/SettingsRow";

const AO_CLOUD = "";

/**
 * Project settings > Sandbox > Compute: where the project's new sessions run
 * when nobody picks (config.defaultComputeConnectionId), AO Cloud or one of
 * the org's own compute connections. Its orchestrator is created there and the
 * workers it spawns follow it. Saves on change; only connections that can run
 * sessions now can be picked. Shown only while the offering lists byo_compute.
 */
export function ProjectComputeRow({ project, onSaved }: {
	project: CloudCpProject;
	/** The project as the control plane saved it, for the settings caches. */
	onSaved: (project: CloudCpProject) => void;
}) {
	const { t } = useTranslation();
	const offering = useCloudOffering();
	const choices = useComputeChoices(offering.byoCompute);
	const { client } = useCloudCp();
	const [saved, setSaved] = useState(() => projectDefaultComputeConnectionId(project.config) ?? AO_CLOUD);
	const save = useMutation({
		mutationFn: (connectionId: string) =>
			client.updateProjectSettings(project.orgId, project.id, { config: { defaultComputeConnectionId: connectionId === AO_CLOUD ? null : connectionId } }),
		onSuccess: (response) => {
			setSaved(projectDefaultComputeConnectionId(response.project.config) ?? AO_CLOUD);
			onSaved(response.project);
		},
	});
	if (!offering.byoCompute) return null;
	const shown = save.isPending && save.variables !== undefined ? save.variables : saved;
	const label = t("settings.project.compute.label");
	const options: SettingsOption<string>[] = [
		{ value: AO_CLOUD, label: t("compute.aoCloud") },
		...choices.connections.map((connection) => {
			const ready = computeConnectionReady(connection, choices.providers);
			return {
				value: connection.id,
				label: ready ? connection.label : t("settings.project.compute.notReady", { label: connection.label }),
				disabled: !ready,
			};
		}),
	];
	// A default that is no longer listed (removed meanwhile) still reads as itself until changed.
	if (shown !== AO_CLOUD && !options.some((option) => option.value === shown)) {
		options.push({ value: shown, label: t("settings.project.compute.missing"), disabled: true });
	}
	const description = save.isError ? (
		<span className="text-error" role="alert">
			{save.error instanceof Error ? save.error.message : t("settings.project.saveFailed")}
		</span>
	) : t("settings.project.compute.description");
	return (
		<SettingsRow label={label} description={description} data-project-compute="">
			<SettingsOptionMenu<string>
				aria-label={label}
				value={shown}
				disabled={save.isPending}
				options={options}
				onChange={(next) => { if (next !== shown) save.mutate(next); }}
			/>
		</SettingsRow>
	);
}
