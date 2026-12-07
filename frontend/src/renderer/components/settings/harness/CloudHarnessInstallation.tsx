import { ChevronDown, LoaderCircle } from "@/components/app-icons";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import type { CloudHarnessDetails } from "../../../hooks/useCloudHarnessVersions";
import { versionLabel } from "../../../hooks/useHarnessUpdates";
import { stripAnsi } from "../../../lib/ansi";
import { cn } from "../../../lib/utils";
import { MiddleTruncatedText } from "../../MiddleTruncatedText";
import { Button } from "../../ui/button";
import { Pressable } from "../../ui/pressable";
import { HarnessDetailGroup, HarnessDetailRow, HarnessStatusDot } from "./harness-ui";

/** AO Cloud's side of one harness, as the Cloud view shows it. */
export interface HarnessCloudState {
	/** Undefined while loading, or when the control plane could not say. */
	details?: CloudHarnessDetails;
	loading: boolean;
	/** An update or a return to the AO-tested release is being saved. */
	pending: boolean;
	/** Why the last update or return failed to save. */
	error?: string;
}

/** Whether AO Cloud's side of a harness reads as a problem the caller can act on. */
export function cloudNeedsAttention(cloud?: HarnessCloudState): boolean {
	return Boolean(cloud?.details?.editable && (cloud.details.failed || cloud.error));
}

/**
 * The Cloud view's Installation card for a harness whose release AO Cloud
 * manages: the release new Cloud sessions run, with its own Update for someone
 * who may change it. The AO-tested release, the Chat adapter, a failure's
 * output and the way back to the AO-tested release open beneath it on demand.
 */
export function CloudHarnessInstallation({ state, onUpdate, onReset }: {
	state: HarnessCloudState;
	onUpdate: () => void;
	onReset: () => void;
}) {
	const { t } = useTranslation();
	const [expanded, setExpanded] = useState(false);
	const detailsId = useId();
	const { details, pending, error } = state;
	const job = details?.entry.job;
	const jobOutput = job?.output ? stripAnsi(job.output).trim() : "";
	const failed = !pending && Boolean(details?.editable && (details.failed || error));
	const upToDate = Boolean(details && !details.updateExists && !failed && !pending);
	const open = expanded;
	const action = pending ? <span role="status"><Button type="button" size="default" variant="secondary" className="min-w-20 disabled:opacity-100" aria-busy="true" disabled>
			<LoaderCircle className="animate-spin" aria-hidden="true" />{t("settings.harness.updating")}
		</Button></span>
		: details?.actionable ? <Button type="button" data-harness-primary-action="" size="default" className="min-w-20" onClick={onUpdate}>
			{t(error ? "settings.harness.retryUpdate" : "settings.harness.update")}
		</Button>
		: null;
	return <HarnessDetailGroup title={t("settings.harness.installation")}>
		<div data-cloud-harness-installation="" className="contents">
			<HarnessDetailRow
				label={t("settings.harness.installedVersion")}
				description={details ? (details.editable ? t("settings.harness.cloud.usedBy") : t("settings.harness.cloud.readOnly")) : undefined}
				secondary={details ? <div className="flex basis-full flex-col gap-2">
					<Pressable
						className="inline-flex w-fit items-center gap-1 rounded-sm text-xs text-settings-muted outline-none hover:text-settings-label focus-visible:ring-2 focus-visible:ring-ring"
						aria-expanded={open}
						aria-controls={detailsId}
						onClick={() => setExpanded(!open)}
					>
						{t("settings.harness.cloud.details")}
						<ChevronDown className={cn("size-icon-xs transition-transform duration-moderate motion-reduce:transition-none", open && "rotate-180")} aria-hidden="true" />
					</Pressable>
					{open ? <div id={detailsId} className="flex flex-col gap-1.5 rounded-md border border-(--color-border-settings-input) bg-(--color-bg-settings-input) p-2.5 text-xs text-settings-muted">
						<p>{details.onDefault ? t("settings.harness.cloud.runsTested", { version: versionLabel(details.currentVersion) })
							: t("settings.harness.cloud.runsNewer", { version: versionLabel(details.currentVersion), tested: versionLabel(details.defaultVersion) })}</p>
						{details.adapterVersion ? <p>{t("settings.harness.cloud.chatAdapter", { version: versionLabel(details.adapterVersion) })}</p> : null}
						{job?.status === "failed" ? <>
							<p className="text-error">{t("settings.harness.cloud.installFailed", { tested: versionLabel(details.defaultVersion) })}</p>
							{job.error ? <p className="whitespace-pre-wrap break-words text-error">{job.error}</p> : null}
							{jobOutput ? <pre className="settings-thin-scrollbar max-h-40 overflow-auto overscroll-contain whitespace-pre-wrap break-words font-mono">{jobOutput}</pre> : null}
						</> : null}
						{details.editable && !details.onDefault ? <div>
							<Button type="button" size="sm" variant="secondary" disabled={pending} onClick={onReset}>{t("settings.harness.cloud.useTested")}</Button>
						</div> : null}
					</div> : null}
				</div> : undefined}
			>
				{details ? <MiddleTruncatedText className="whitespace-nowrap font-mono text-xs text-settings-label" text={versionLabel(details.currentVersion)} />
					: <span className="text-xs text-settings-muted">{state.loading ? t("settings.harness.cloud.loading") : t("settings.harness.versionUnavailable")}</span>}
				{!pending && details?.actionable ? <MiddleTruncatedText className="whitespace-nowrap text-xs font-medium text-settings-accent" text={versionLabel(details.latestVersion!)} format={(version) => t("settings.harness.versionAvailable", { version })} /> : null}
				{failed ? <span className="inline-flex items-center gap-1.5 text-xs text-error"><HarnessStatusDot tone="error" />{t("settings.harness.cloud.updateFailed")}</span>
					: upToDate ? <span className="text-xs text-settings-muted">{t("settings.harness.latest")}</span> : null}
				{action}
			</HarnessDetailRow>
		</div>
		{error && !pending ? <p role="alert" className="break-words px-3 py-2.5 text-xs text-error">{error}</p> : null}
	</HarnessDetailGroup>;
}
