import { useMutation } from "@tanstack/react-query";
import { Search } from "@/components/app-icons";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useCloudGate } from "../../hooks/useCloudGate";
import { useCloudHarnessVersions } from "../../hooks/useCloudHarnessVersions";
import { useConnectedHosts } from "../../hooks/useHostConnection";
import type { AgentId } from "../../lib/agent-options";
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
	const [cloudAutoUpdateError, setCloudAutoUpdateError] = useState<string>();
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
		toolbar={showToolbar ? (<div className="flex shrink-0 items-center gap-2 pb-3">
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
			{cloudView && developerMode ? <CloudAutoUpdateToggle onError={setCloudAutoUpdateError} /> : null}
		</div>) : null}
	>
		{showToolbar && !cloudView && selectedHostId !== LOCAL_HOST && !remoteOffline ? <p className="text-xs text-muted-foreground">{t("settings.harness.remoteBrowserAuthNote")}</p> : null}
		{cloudView && developerMode && cloudAutoUpdateError ? <p className="pb-3 text-xs text-error" role="alert">{cloudAutoUpdateError}</p> : null}
		{cloudView ? <CloudHarnessContent focusAgentId={focusAgentId} search={search} onDetailChange={setDetailOpen} /> : remoteOffline ? <p className="text-xs text-error" role="alert">{t("remote.hostOffline")}</p> : <LocalHarnessContent key={selectedHostId} focusAgentId={focusAgentId} hostId={selectedHostId === LOCAL_HOST ? undefined : selectedHostId} search={search} onDetailChange={setDetailOpen} startLogin={startLogin && selectedHostId === (hostId ?? LOCAL_HOST)} showDiagnostics={selectedHostId === (hostId ?? LOCAL_HOST) ? showDiagnostics : undefined} />}
	</SettingsSection>;
}

function LocalAutoUpdateToggle() {
	const { t } = useTranslation();
	const enabled = useHarnessAutoUpdateStore((state) => state.enabled);
	const setEnabled = useHarnessAutoUpdateStore((state) => state.setEnabled);
	return <HarnessAutoUpdateToggle checked={enabled} help={t("settings.harness.autoUpdateHelp")} onCheckedChange={setEnabled} />;
}

function CloudAutoUpdateToggle({ onError }: { onError: (error: string | undefined) => void }) {
	const { t } = useTranslation();
	const versions = useCloudHarnessVersions();
	const agents = versions.data?.agents.filter((entry) => entry.autoUpdate !== undefined) ?? [];
	const save = useMutation({
		mutationFn: async (enabled: boolean) => {
			const results = await Promise.all(agents.filter((entry) => entry.autoUpdate !== enabled)
				.map((entry) => versions.setAutoUpdate(entry.agentId as AgentId, enabled)));
			onError(results.find((result) => result.error)?.error);
		},
	});
	if (!versions.data || agents.length === 0) return null;
	const { editable } = versions.data;
	const hint = t("settings.harness.cloud.autoUpdateHint");
	return <HarnessAutoUpdateToggle
		checked={save.isPending ? save.variables : agents.every((entry) => entry.autoUpdate)}
		disabled={!editable || save.isPending}
		help={editable ? hint : `${hint} ${t("settings.harness.cloud.autoUpdateReadOnly")}`}
		onCheckedChange={(enabled) => save.mutate(enabled)}
	/>;
}

function HarnessAutoUpdateToggle({ checked, disabled, help, onCheckedChange }: { checked: boolean; disabled?: boolean; help: string; onCheckedChange: (enabled: boolean) => void }) {
	const { t } = useTranslation();
	return <Tooltip>
		<TooltipTrigger asChild>
			<label className="flex h-(--size-control-form) shrink-0 items-center gap-2 rounded-(--radius-control) border border-(--color-border-settings-input) bg-(--color-bg-settings-input) px-3 text-sm text-foreground">
				<span aria-hidden="true">{t("settings.harness.autoUpdateShort")}</span>
				<Switch aria-label={t("settings.harness.autoUpdate")} checked={checked} disabled={disabled} onCheckedChange={onCheckedChange} />
			</label>
		</TooltipTrigger>
		<TooltipContent className="max-w-xs">{help}</TooltipContent>
	</Tooltip>;
}
