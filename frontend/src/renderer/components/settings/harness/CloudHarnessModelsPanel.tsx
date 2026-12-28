import { useTranslation } from "react-i18next";
import { cloudCatalogAsAgentCatalog, REFRESHED_CATALOG_READS_AFTER_OPEN_MS, useCloudModelCatalog } from "../../../hooks/useCloudModelCatalog";
import { agentLabel, type AgentId } from "../../../lib/agent-options";
import { formatEffortLabel } from "../EffortPicker";
import { HarnessDetailGroup, HarnessDetailRow } from "./harness-ui";
import { HarnessModelList, harnessModelRows, ModelsAccountPrompt } from "./HarnessModelList";

/** The models Cloud runs for a harness, laid out like the local Models tab.
 * Cloud pickers list them all, so there is nothing to switch off here. */
export function CloudHarnessModelsPanel({ agentId, orgId, connected, multiAccount = false, onOpenAccount }: {
	agentId: AgentId;
	orgId: string;
	connected: boolean;
	/** The harness holds several Cloud accounts: the list is its default account's. */
	multiAccount?: boolean;
	onOpenAccount: () => void;
}) {
	const { t } = useTranslation();
	// Always asked once logged in: Cloud's answer, not a fixed list, says whether
	// it keeps a list for this harness, so a harness it starts listing shows up.
	const { catalog, gap, loading } = useCloudModelCatalog({
		orgId, agent: agentId, enabled: connected,
		readAgainAfterMs: agentId === "agy" ? REFRESHED_CATALOG_READS_AFTER_OPEN_MS : undefined,
	});
	const agent = agentLabel(agentId);
	const defaultModel = catalog?.newSessionDefault;
	const allModels = catalog ? cloudCatalogAsAgentCatalog(agentId, catalog).models : [];
	// Cloud lists its release models for any account, so the list waits for a login.
	if (!connected) return <ModelsAccountPrompt agentId={agentId} onOpenAccount={onOpenAccount} />;
	// No Cloud list for this harness, said plainly: New Task offers its models
	// from the connected provider instead.
	if (gap === "unavailable") {
		return <p className="px-3 py-8 text-center text-sm text-settings-muted">{t("settings.harness.cloud.modelsUnavailable", { agent })}</p>;
	}
	return <div className="flex min-h-0 flex-1 flex-col gap-3">
		{defaultModel ? <HarnessDetailGroup title={t("settings.models.defaultModel")}>
			<HarnessDetailRow label={agent}>
				<span className="text-sm wrap-anywhere">{[allModels.find((model) => model.id === defaultModel.model)?.label ?? defaultModel.model, defaultModel.reasoningEffort && formatEffortLabel(defaultModel.reasoningEffort, t)].filter(Boolean).join(" · ")}</span>
			</HarnessDetailRow>
		</HarnessDetailGroup> : null}
		<HarnessModelList scope={orgId} agentId={agentId} models={harnessModelRows(agentId, allModels).rows}
			loading={loading}
			error={gap ? t("settings.harness.models.loadFailed") : undefined}
			empty={gap ? null : undefined}
			notes={<>
				{catalog?.source === "release" ? <p className="text-xs leading-4 text-settings-muted">{t("settings.harness.cloud.modelsReleaseList", { agent })}</p> : null}
				{multiAccount && catalog ? <p className="text-xs leading-4 text-settings-muted">{t("settings.harness.cloud.modelsDefaultAccount")}</p> : null}
			</>}
		/>
	</div>;
}
