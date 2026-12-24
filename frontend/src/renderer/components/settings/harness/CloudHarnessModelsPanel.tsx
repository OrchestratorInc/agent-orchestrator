import { ChevronLeft, ChevronRight, LoaderCircle, RefreshCw, Search } from "@/components/app-icons";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cloudCatalogAsAgentCatalog, REFRESHED_CATALOG_READS_AFTER_OPEN_MS, useCloudModelCatalog } from "../../../hooks/useCloudModelCatalog";
import { agentModelDisplayLabel } from "../../../lib/agent-model-choices";
import { agentLabel, type AgentId } from "../../../lib/agent-options";
import { cn } from "../../../lib/utils";
import { modelFilterEscapeProps } from "./modelFilterEscape";
import { Button } from "../../ui/button";
import { HARNESS_CARD_CLASS, HARNESS_CARD_ROW_CLASS } from "./harness-ui";

const MODELS_PAGE_SIZE = 10;
// A list read this recently is not read again when the tab opens.
const OPEN_REFRESH_AFTER_MS = 5_000;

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
	const { catalog, gap, loading, isFetching, query } = useCloudModelCatalog({
		orgId, agent: agentId, enabled: connected,
		readAgainAfterMs: agentId === "agy" ? REFRESHED_CATALOG_READS_AFTER_OPEN_MS : undefined,
	});
	const refetch = query.refetch;
	// Opening the tab reads a list held from earlier again (the warmer's, or one
	// read before a provider released models), not one that has just arrived.
	const hasCatalog = catalog !== undefined;
	const fetchedAt = useRef(query.dataUpdatedAt);
	fetchedAt.current = query.dataUpdatedAt;
	useEffect(() => {
		if (hasCatalog && Date.now() - fetchedAt.current > OPEN_REFRESH_AFTER_MS) void refetch({ cancelRefetch: false });
	}, [agentId, hasCatalog, refetch]);
	const [page, setPage] = useState(0);
	const [modelSearch, setModelSearch] = useState("");
	useEffect(() => { setPage(0); setModelSearch(""); }, [agentId]);
	const agent = agentLabel(agentId);
	const allModels = catalog ? cloudCatalogAsAgentCatalog(agentId, catalog).models : [];
	// Cloud lists its release models for any account, so the list waits for a login.
	if (!connected) {
		return <div className="flex flex-col items-center gap-3 px-3 py-8 text-center">
			<p className="text-sm text-settings-muted">{t("settings.harness.models.needsLogin", { agent })}</p>
			<Button type="button" size="sm" variant="secondary" onClick={onOpenAccount}>{t("settings.harness.tabAccount")}</Button>
		</div>;
	}
	// No Cloud list for this harness, said plainly: New Task offers its models
	// from the connected provider instead.
	if (gap === "unavailable") {
		return <p className="px-3 py-8 text-center text-sm text-settings-muted">{t("settings.harness.cloud.modelsUnavailable", { agent })}</p>;
	}
	const normalizedModelSearch = modelSearch.trim().toLocaleLowerCase();
	const models = normalizedModelSearch
		? allModels.filter((model) => `${model.label} ${model.id}`.toLocaleLowerCase().includes(normalizedModelSearch))
		: allModels;
	const pageCount = Math.max(1, Math.ceil(models.length / MODELS_PAGE_SIZE));
	const currentPage = Math.min(page, pageCount - 1);
	const pageStart = currentPage * MODELS_PAGE_SIZE;
	const visibleModels = models.slice(pageStart, pageStart + MODELS_PAGE_SIZE);
	return <div className="flex min-h-0 flex-1 flex-col gap-3">
		<div className="shrink-0 space-y-0.5">
			<div className="flex items-center justify-between gap-2">
				<h3 className="text-xs font-medium leading-4 text-settings-muted">{t("settings.harness.models.title")}</h3>
				<Button type="button" size="icon-sm" variant="ghost" disabled={isFetching}
					aria-label={isFetching ? t("settings.models.refreshing") : t("settings.models.refresh")}
					onClick={() => void refetch()}>
					{isFetching ? <LoaderCircle className="animate-spin" aria-hidden="true" /> : <RefreshCw aria-hidden="true" />}
				</Button>
			</div>
			{/* Whose list this is: Cloud's generic one until it has seen the account's, and the default account's among several. */}
			{catalog?.source === "release" ? <p className="text-xs leading-4 text-settings-muted">{t("settings.harness.cloud.modelsReleaseList", { agent })}</p> : null}
			{multiAccount && catalog ? <p className="text-xs leading-4 text-settings-muted">{t("settings.harness.cloud.modelsDefaultAccount")}</p> : null}
		</div>
		{allModels.length > MODELS_PAGE_SIZE ? <label className="flex h-8 shrink-0 items-center gap-2 rounded-md border border-(--color-border-settings-input) bg-(--color-bg-settings-input) px-2.5">
			<Search aria-hidden="true" className="size-icon-sm shrink-0 text-settings-muted" />
			<input type="search" dir="auto" aria-label={t("settings.models.searchAria", { label: t("settings.harness.models.title").toLocaleLowerCase() })}
				className="min-w-0 flex-1 bg-transparent text-sm text-settings-label outline-none placeholder:text-settings-muted"
				placeholder={t("settings.models.searchPlaceholder")} value={modelSearch} onChange={(event) => { setModelSearch(event.target.value); setPage(0); }}
				{...modelFilterEscapeProps(modelSearch, () => { setModelSearch(""); setPage(0); })} />
		</label> : null}
		{/* A 404/501 with no error envelope ("legacy") may not be an older control
		    plane at all, so it reads as a failure here. */}
		{/* A failed refresh keeps the list it had, so say the list was not read again. */}
		{gap || (catalog && query.isRefetchError) ? <p role="alert" className="text-xs text-error">{t("settings.harness.models.loadFailed")}</p> : null}
		{loading ? <p role="status" className="flex items-center justify-center gap-2 px-3 py-6 text-sm text-settings-muted"><LoaderCircle className="size-icon-sm shrink-0 animate-spin" aria-hidden="true" />{t("settings.models.loading")}</p>
			: gap ? null
			: !models.length ? <p className="px-3 py-6 text-center text-sm text-settings-muted">{t(normalizedModelSearch ? "settings.options.noMatches" : "settings.harness.models.empty", { agent })}</p>
			: <ul className={cn(HARNESS_CARD_CLASS, "settings-thin-scrollbar min-h-0 flex-initial overflow-y-auto overscroll-contain")} tabIndex={0} aria-label={t("settings.harness.models.title")}>
				{visibleModels.map((model) => <li key={model.id} className={cn(HARNESS_CARD_ROW_CLASS, "shrink-0 gap-4")}>
					<span className="flex min-w-0 flex-1 flex-wrap items-center gap-2 text-sm leading-5 text-settings-label">
						<span dir="auto">{agentModelDisplayLabel(agentId, model.label)}</span>
						{model.isDefault ? <span className="rounded-sm bg-(--color-bg-settings-input) px-1.5 py-0.5 text-caption text-settings-muted">{t("settings.harness.models.default")}</span> : null}
					</span>
					{model.efforts?.length ? <span className="shrink-0 text-right text-xs text-settings-muted">
						{t("settings.harness.models.efforts", { levels: model.efforts.join(" · ") })}
					</span> : null}
				</li>)}
			</ul>}
		{pageCount > 1 ? <nav className="flex shrink-0 items-center justify-end gap-2 text-xs text-settings-muted" aria-label={t("settings.harness.models.pagination")}>
			<span className="tabular-nums">{t("settings.harness.models.pageRange", { start: pageStart + 1, end: pageStart + visibleModels.length, total: models.length })}</span>
			<Button type="button" size="icon-sm" variant="ghost" aria-label={t("settings.harness.models.previousPage")} disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>
				<ChevronLeft aria-hidden="true" />
			</Button>
			<Button type="button" size="icon-sm" variant="ghost" aria-label={t("settings.harness.models.nextPage")} disabled={currentPage >= pageCount - 1} onClick={() => setPage(currentPage + 1)}>
				<ChevronRight aria-hidden="true" />
			</Button>
		</nav> : null}
	</div>;
}
