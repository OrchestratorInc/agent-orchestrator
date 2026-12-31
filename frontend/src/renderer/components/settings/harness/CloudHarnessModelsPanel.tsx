import { LoaderCircle } from "@/components/app-icons";
import { useTranslation } from "react-i18next";
import { cloudCatalogAsAgentCatalog, REFRESHED_CATALOG_READS_AFTER_OPEN_MS, useCloudModelCatalog } from "../../../hooks/useCloudModelCatalog";
import { agentLabel, type AgentId } from "../../../lib/agent-options";
import { HarnessModelList, HarnessModelRow, ModelsNeedAccount, useModelFilter } from "./HarnessModelList";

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
	const filter = useModelFilter(agentId);
	const agent = agentLabel(agentId);
	const allModels = catalog ? cloudCatalogAsAgentCatalog(agentId, catalog).models : [];
	// Cloud lists its release models for any account, so the list waits for a login.
	if (!connected) {
		return <ModelsNeedAccount text={t("settings.harness.models.needsLogin", { agent })} onOpenAccount={onOpenAccount} />;
	}
	// No Cloud list for this harness, said plainly: New Task offers its models
	// from the connected provider instead.
	if (gap === "unavailable") {
		return <p className="px-3 py-8 text-center text-sm text-settings-muted">{t("settings.harness.cloud.modelsUnavailable", { agent })}</p>;
	}
	return <div className="flex min-h-0 flex-1 flex-col gap-3">
		<div className="shrink-0 space-y-0.5">
			<h3 className="text-xs font-medium leading-4 text-settings-muted">{t("settings.harness.models.title")}</h3>
			{/* Whose list this is: Cloud's generic one until it has seen the account's, and the default account's among several. */}
			{catalog?.source === "release" ? <p className="text-xs leading-4 text-settings-muted">{t("settings.harness.cloud.modelsReleaseList", { agent })}</p> : null}
			{multiAccount && catalog ? <p className="text-xs leading-4 text-settings-muted">{t("settings.harness.cloud.modelsDefaultAccount")}</p> : null}
		</div>
		{/* A 404/501 with no error envelope ("legacy") may not be an older control
		    plane at all, so it reads as a failure here. */}
		<HarnessModelList filter={filter} total={allModels.length} models={filter.matching(allModels)}
			error={gap ? t("settings.harness.models.loadFailed") : undefined}
			empty={loading || gap ? null : t("settings.harness.models.empty", { agent })}
			row={(model) => <HarnessModelRow key={model.id} agentId={agentId} model={model} />}>
			{loading ? <p role="status" className="flex items-center justify-center gap-2 px-3 py-6 text-sm text-settings-muted"><LoaderCircle className="size-icon-sm shrink-0 animate-spin" aria-hidden="true" />{t("settings.models.loading")}</p> : null}
		</HarnessModelList>
	</div>;
}
