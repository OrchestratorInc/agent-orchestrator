import { Search } from "@/components/app-icons";
import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { useCloudGate } from "../../hooks/useCloudGate";
import { useCloudAutoUpdate, useCloudHarnessVersions, type CloudAutoUpdate } from "../../hooks/useCloudHarnessVersions";
import { useConnectedHosts } from "../../hooks/useHostConnection";
import { agentLabel, type AgentId } from "../../lib/agent-options";
import { labelForHost } from "../../lib/host-clients";
import { LOCAL_HOST } from "../../lib/hosts";
import { useHarnessAutoUpdateStore } from "../../stores/harness-auto-update-store";
import { useUiStore, type HarnessDiagnosticsRequest } from "../../stores/ui-store";
import { Switch } from "../ui/switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { CloudHarnessContent } from "./harness/CloudHarnessContent";
import { LocalHarnessContent } from "./harness/LocalHarnessContent";
import { SettingsOptionMenu } from "./SettingsOptionMenu";
import { SettingsSection } from "./SettingsSection";

export type HarnessView = "local" | "cloud";

/** The picker's value for Cloud; daemon host ids (`h_…`) never take this form. */
const CLOUD_WHERE = "ao:cloud";

export function HarnessSettingsSection({
	focusAgentId,
	hostId,
	initialView = "local",
	onViewChange,
	startLogin = false,
	showDiagnostics,
	titleHidden = false,
}: {
	focusAgentId?: string;
	hostId?: string;
	initialView?: HarnessView;
	/** The user picked a view, so a default that settles later leaves it alone. */
	onViewChange?: (view: HarnessView) => void;
	/** Start focusAgentId's local login flow once its row is ready (a shortcut from a login error elsewhere). */
	startLogin?: boolean;
	/** Open focusAgentId's local install or update diagnostics (a shortcut from a failed update notice). */
	showDiagnostics?: HarnessDiagnosticsRequest;
	titleHidden?: boolean;
}) {
	const { t } = useTranslation();
	const { cloudEnabled } = useCloudGate();
	const [view, setView] = useState<HarnessView>(initialView);
	const [search, setSearch] = useState("");
	useEffect(() => setView(initialView), [initialView]);
	const cloudView = cloudEnabled && view === "cloud";
	const connected = useConnectedHosts();
	const [selectedHostId, setSelectedHostId] = useState(hostId ?? LOCAL_HOST);
	useEffect(() => setSelectedHostId(hostId ?? LOCAL_HOST), [hostId]);
	const remoteOffline = selectedHostId !== LOCAL_HOST && !connected.includes(selectedHostId);
	// An open harness page replaces the list, so its search and filters step aside.
	const [detailOpen, setDetailOpen] = useState(false);
	const showToolbar = !detailOpen;
	const developerMode = useUiStore((state) => state.developerMode);
	const cloudAutoUpdate = useCloudAutoUpdate();
	const showCloudAutoUpdate = cloudView && developerMode;
	// One picker for where the harnesses run: this computer, Cloud, or a
	// connected remote machine.
	const whereOptions = [
		{ value: LOCAL_HOST, label: t("settings.harness.thisComputer") },
		...(cloudEnabled ? [{ value: CLOUD_WHERE, label: t("settings.harness.viewCloud") }] : []),
		...connected.map((id) => ({ value: id, label: labelForHost(id) ?? id, group: t("remote.hosts") })),
		...(remoteOffline ? [{ value: selectedHostId, label: t("remote.hostLabel", { hostId: selectedHostId }), group: t("remote.hosts") }] : []),
	];
	const pickWhere = (value: string) => {
		const next: HarnessView = value === CLOUD_WHERE ? "cloud" : "local";
		if (next === "local") setSelectedHostId(value);
		setView(next);
		if (next !== (cloudView ? "cloud" : "local")) onViewChange?.(next);
	};
	return <SettingsSection
		title={t("settings.harness")}
		titleHidden={titleHidden}
		sectionId="harness"
		toolbar={showToolbar ? (<div className="flex shrink-0 flex-col gap-2 pb-3"><div className="flex items-center gap-2">
			<label data-field="search" className="flex h-(--size-control-form) min-w-0 flex-1 items-center gap-2 rounded-(--radius-control) border border-(--color-border-settings-input) bg-(--color-bg-settings-input) px-3">
				<Search aria-hidden="true" className="size-icon-md shrink-0 text-muted-foreground" />
				<span className="sr-only">{t("settings.harness.search")}</span>
				<input aria-label={t("settings.harness.search")} className="min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground" placeholder={t("settings.harness.searchPlaceholder")} value={search} onChange={(event) => setSearch(event.target.value)} />
			</label>
			{whereOptions.length > 1 ? <SettingsOptionMenu
				aria-label={t("settings.harness.runsOn")}
				value={cloudView ? CLOUD_WHERE : selectedHostId}
				options={whereOptions}
				onChange={pickWhere}
				triggerClassName="w-fit max-w-60 shrink-0"
			/> : null}
			{!cloudView && selectedHostId === LOCAL_HOST ? <LocalAutoUpdateToggle /> : null}
			{showCloudAutoUpdate ? <CloudAutoUpdateToggle save={cloudAutoUpdate} /> : null}
		</div>{showCloudAutoUpdate ? <CloudAutoUpdateFailure save={cloudAutoUpdate} /> : null}</div>) : null}
	>
		{showToolbar && !cloudView && selectedHostId !== LOCAL_HOST && !remoteOffline ? <p className="text-xs text-muted-foreground">{t("settings.harness.remoteBrowserAuthNote")}</p> : null}
		{cloudView ? <CloudHarnessContent focusAgentId={focusAgentId} search={search} onDetailChange={setDetailOpen} /> : remoteOffline ? <p className="text-xs text-error" role="alert">{t("remote.hostOffline")}</p> : <LocalHarnessContent key={selectedHostId} focusAgentId={focusAgentId} hostId={selectedHostId === LOCAL_HOST ? undefined : selectedHostId} search={search} onDetailChange={setDetailOpen} startLogin={startLogin && selectedHostId === (hostId ?? LOCAL_HOST)} showDiagnostics={selectedHostId === (hostId ?? LOCAL_HOST) ? showDiagnostics : undefined} />}
	</SettingsSection>;
}

function LocalAutoUpdateToggle() {
	const { t } = useTranslation();
	const enabled = useHarnessAutoUpdateStore((state) => state.enabled);
	const setEnabled = useHarnessAutoUpdateStore((state) => state.setEnabled);
	return <HarnessAutoUpdateToggle checked={enabled} help={t("settings.harness.autoUpdateHelp")} onCheckedChange={setEnabled} />;
}

function useAgentNames() {
	const { i18n } = useTranslation();
	return (agentIds: string[]) => new Intl.ListFormat(i18n.language, { type: "conjunction" }).format(agentIds.map(agentLabel));
}

/** On while any agent updates itself, so a partly applied change never looks off and one click turns every agent off. */
function CloudAutoUpdateToggle({ save }: { save: CloudAutoUpdate }) {
	const { t } = useTranslation();
	const names = useAgentNames();
	const versions = useCloudHarnessVersions();
	const agents = versions.data?.agents.filter((entry) => entry.autoUpdate !== undefined) ?? [];
	if (!versions.data || agents.length === 0) return null;
	const { editable } = versions.data;
	const on = agents.filter((entry) => entry.autoUpdate);
	const partial = !save.pending && on.length > 0 && on.length < agents.length
		? t("settings.harness.cloud.autoUpdatePartial", { agents: names(on.map((entry) => entry.agentId)) }) : undefined;
	const help = [
		partial ?? t("settings.harness.cloud.autoUpdateHint"),
		!editable ? t("settings.harness.cloud.autoUpdateReadOnly") : partial ? t("settings.harness.cloud.autoUpdateTurnOffAll") : undefined,
	].filter(Boolean).join(" ");
	return <HarnessAutoUpdateToggle
		checked={save.pending?.enabled ?? on.length > 0}
		disabled={!editable || save.pending !== undefined}
		help={help}
		partial={partial ? { count: t("settings.harness.cloud.autoUpdateCount", { on: on.length, total: agents.length }), description: partial } : undefined}
		onCheckedChange={(enabled) => save.change({ enabled, agentIds: agents.map((entry) => entry.agentId as AgentId) })}
	/>;
}

function CloudAutoUpdateFailure({ save: { failure } }: { save: CloudAutoUpdate }) {
	const { t } = useTranslation();
	const names = useAgentNames();
	const versions = useCloudHarnessVersions();
	const readSince = versions.updatedAt !== failure?.versionsUpdatedAt;
	const failed = failure?.agentIds.filter((agentId) => !readSince || versions.data?.agents.find((entry) => entry.agentId === agentId)?.autoUpdate !== failure.enabled) ?? [];
	if (failed.length === 0) return null;
	return <p className="text-xs text-error" role="alert">
		{[t("settings.harness.cloud.autoUpdateFailed", { agents: names(failed) }), failure?.reason].filter(Boolean).join(" ")}
	</p>;
}

function HarnessAutoUpdateToggle({ checked, disabled, help, partial, onCheckedChange }: {
	checked: boolean;
	disabled?: boolean;
	help: string;
	partial?: { count: string; description: string };
	onCheckedChange: (enabled: boolean) => void;
}) {
	const { t } = useTranslation();
	const descriptionId = useId();
	return <Tooltip>
		<TooltipTrigger asChild>
			<label className="flex h-(--size-control-form) shrink-0 items-center gap-2 rounded-(--radius-control) border border-(--color-border-settings-input) bg-(--color-bg-settings-input) px-3 text-sm text-foreground">
				<span aria-hidden="true">{t("settings.harness.autoUpdateShort")}</span>
				{partial ? <span aria-hidden="true" className="text-muted-foreground">{partial.count}</span> : null}
				{partial ? <span className="sr-only" id={descriptionId}>{partial.description}</span> : null}
				<Switch aria-label={t("settings.harness.autoUpdate")} aria-describedby={partial ? descriptionId : undefined} checked={checked} disabled={disabled} onCheckedChange={onCheckedChange} />
			</label>
		</TooltipTrigger>
		<TooltipContent className="max-w-xs">{help}</TooltipContent>
	</Tooltip>;
}
