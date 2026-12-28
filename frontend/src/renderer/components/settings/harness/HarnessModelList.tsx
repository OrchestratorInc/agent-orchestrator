import { ChevronLeft, ChevronRight, LoaderCircle, Search } from "@/components/app-icons";
import { useEffect, useId, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { AgentModelCatalog } from "../../../hooks/useAgentModelsQuery";
import { collapseModelVariants, listsModelVariants } from "../../../lib/model-variants";
import { agentModelDisplayLabel, splitClaudeModels } from "../../../lib/agent-model-choices";
import { agentLabel, type AgentId } from "../../../lib/agent-options";
import { normalizeModelSearch } from "../../../lib/model-search";
import { cn } from "../../../lib/utils";
import { Input } from "../../ui/input";
import { Button } from "../../ui/button";
import { HARNESS_CARD_CLASS, HARNESS_CARD_ROW_CLASS } from "./harness-ui";
import { modelFilterEscapeProps } from "./modelFilterEscape";

const MODELS_PAGE_SIZE = 10;
type Model = AgentModelCatalog["models"][number];

export function harnessModelRows(agentId: AgentId, models: Model[]) {
	if (agentId === "claude-code") {
		const { current, other } = splitClaudeModels(models);
		return { rows: [...current, ...other] };
	}
	if (!listsModelVariants(agentId)) return { rows: models };
	const families = collapseModelVariants(models);
	const byId = new Map(models.map((model) => [model.id, model]));
	const rows = families.map((family) => {
		const model = byId.get(family.defaultVariant.id)!;
		return {
			...model, id: family.id, label: family.label,
			isDefault: family.variants.some((variant) => byId.get(variant.id)?.isDefault),
			efforts: family.efforts.length ? family.efforts : model.efforts,
		};
	});
	return { rows, families };
}

export function ModelsAccountPrompt({ agentId, installed = true, onOpenAccount }: {
	agentId: AgentId;
	installed?: boolean;
	onOpenAccount: () => void;
}) {
	const { t } = useTranslation();
	const agent = agentLabel(agentId);
	return <div className="flex flex-col items-center gap-3 px-3 py-8 text-center">
		<p className="text-sm text-settings-muted">{t(installed ? "settings.harness.models.needsLogin" : "settings.harness.models.notInstalled", { agent })}</p>
		<Button type="button" size="sm" variant="secondary" onClick={onOpenAccount}>{t("settings.harness.tabAccount")}</Button>
	</div>;
}

export function HarnessModelList({ agentId, models: providerModels, scope, loading, error, empty, toolbar, notes, actions, toggle, footer, endpoint }: {
	agentId: AgentId;
	models: Model[];
	scope?: string;
	loading?: boolean;
	error?: string;
	empty?: string | null;
	toolbar?: (filtered: Model[], searching: boolean) => ReactNode;
	notes?: ReactNode;
	actions?: (model: Model) => ReactNode;
	toggle?: (model: Model) => ReactNode;
	footer?: ReactNode;
	endpoint?: boolean;
}) {
	const { t, i18n } = useTranslation();
	const agent = agentLabel(agentId);
	const [page, setPage] = useState(0);
	const [modelSearch, setModelSearch] = useState("");
	const searchable = providerModels.length > MODELS_PAGE_SIZE;
	useEffect(() => { setPage(0); setModelSearch(""); }, [agentId, scope, searchable]);
	const title = t(endpoint ? "settings.harness.endpoint.method" : "settings.harness.models.title");
	const normalizedModelSearch = searchable ? normalizeModelSearch(modelSearch) : "";
	const models = normalizedModelSearch
		? providerModels.filter((model) => normalizeModelSearch(`${model.label} ${model.id}`).includes(normalizedModelSearch))
		: providerModels;
	const pageCount = Math.max(1, Math.ceil(models.length / MODELS_PAGE_SIZE));
	const currentPage = Math.min(page, pageCount - 1);
	const pageStart = currentPage * MODELS_PAGE_SIZE;
	const visibleModels = models.slice(pageStart, pageStart + MODELS_PAGE_SIZE);
	return <>
		{!endpoint ? <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1">
			<h3 className="text-xs font-medium leading-4 text-settings-muted">{title}</h3>
			{toolbar?.(models, Boolean(normalizedModelSearch))}
		</div> : null}
		{notes}
		{searchable ? <label data-field="search" className="flex h-8 shrink-0 items-center gap-2 rounded-md border border-(--color-border-settings-input) bg-(--color-bg-settings-input) px-2.5">
			<Search aria-hidden="true" className="size-icon-sm shrink-0 text-settings-muted" />
			<input type="search" dir="auto" aria-label={t("settings.models.searchAria", { label: title.toLocaleLowerCase() })}
				className="min-w-0 flex-1 bg-transparent text-sm text-settings-label outline-none placeholder:text-settings-muted"
				placeholder={t("settings.models.searchPlaceholder")} value={modelSearch} onChange={(event) => { setModelSearch(event.target.value); setPage(0); }}
				{...modelFilterEscapeProps(modelSearch, () => { setModelSearch(""); setPage(0); })} />
		</label> : null}
		{error ? <p role="alert" className="text-xs text-error">{error}</p> : null}
		{loading ? <p role="status" className="flex items-center justify-center gap-2 px-3 py-6 text-sm text-settings-muted"><LoaderCircle className="size-icon-sm shrink-0 animate-spin" aria-hidden="true" />{t("settings.models.loading")}</p>
			: !models.length && !normalizedModelSearch && empty === null ? null
			: !models.length ? <p className="px-3 py-6 text-center text-sm text-settings-muted">{normalizedModelSearch ? t("settings.options.noMatches") : empty ?? t("settings.harness.models.empty", { agent })}</p>
			: <ul className={cn(HARNESS_CARD_CLASS, "settings-thin-scrollbar min-h-0 flex-initial overflow-y-auto overscroll-contain")} tabIndex={0} aria-label={title}>
				{visibleModels.map((model) => <li key={model.id} data-endpoint-model={endpoint ? model.id : undefined} className={cn(HARNESS_CARD_ROW_CLASS, "shrink-0 flex-wrap gap-x-3 gap-y-1")}>
					<span className="min-w-24 flex-1 wrap-anywhere">
						<span className="flex flex-wrap items-center gap-2 text-sm leading-5 text-settings-label">
							<span dir="auto">{agentModelDisplayLabel(agentId, model.label)}</span>
							{model.isDefault ? <span className="rounded-sm bg-(--color-bg-settings-input) px-1.5 py-0.5 text-caption text-settings-label">{t("settings.harness.models.default")}</span> : null}
						</span>
						{model.contextWindow ? <span className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-settings-muted">
							{t("settings.harness.models.context")}: {new Intl.NumberFormat(i18n.resolvedLanguage).format(model.contextWindow)}
						</span> : null}
					</span>
					{actions?.(model)}
					{model.efforts?.length ? <span className="min-w-0 text-right wrap-anywhere text-xs text-settings-muted">
						{t("settings.harness.models.efforts", { levels: model.efforts.join(" · ") })}
					</span> : null}
					{toggle?.(model)}
				</li>)}
			</ul>}
		{footer}
		{pageCount > 1 ? <nav className="flex shrink-0 items-center justify-end gap-2 text-xs text-settings-muted" aria-label={t("settings.harness.models.pagination")}>
			<span className="tabular-nums">{t("settings.harness.models.pageRange", { start: pageStart + 1, end: pageStart + visibleModels.length, total: models.length })}</span>
			<Button type="button" size="icon-sm" variant="ghost" aria-label={t("settings.harness.models.previousPage")} disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>
				<ChevronLeft aria-hidden="true" />
			</Button>
			<Button type="button" size="icon-sm" variant="ghost" aria-label={t("settings.harness.models.nextPage")} disabled={currentPage >= pageCount - 1} onClick={() => setPage(currentPage + 1)}>
				<ChevronRight aria-hidden="true" />
			</Button>
		</nav> : null}
	</>;
}

export function EndpointModelActions({ agentId, model, pending, makeDefault, removeModel }: {
	agentId: AgentId;
	model: Model;
	pending?: string | null;
	makeDefault?: (id: string) => void;
	removeModel?: (id: string) => void;
}) {
	const { t } = useTranslation();
	if (model.isDefault) return null;
	const label = agentModelDisplayLabel(agentId, model.label);
	return <>
		{makeDefault ? <Button loading={pending === model.id} loadingLabel={t("settings.agentAccounts.saving")} type="button" size="xs" variant="ghost" className="shrink-0"
			aria-label={t("settings.harness.models.makeDefaultFor", { model: label })}
			disabled={Boolean(pending)} onClick={() => makeDefault(model.id)}>
			{t("settings.harness.models.makeDefault")}
		</Button> : null}
		{removeModel ? <Button loading={pending === `remove:${model.id}`} loadingLabel={t("settings.agentAccounts.removing")} type="button" size="xs" variant="destructive-ghost" className="shrink-0"
			aria-label={t("settings.harness.models.removeModelFor", { model: label })}
			disabled={Boolean(pending)} onClick={() => removeModel(model.id)}>
			{t("settings.harness.models.removeModel")}
		</Button> : null}
	</>;
}

export function EndpointModelEntry({ draft, pending, canAdd, onChange, onAdd, maxLength, children }: {
	draft: string;
	pending?: string | null;
	canAdd: boolean;
	onChange: (value: string) => void;
	onAdd: () => void;
	maxLength: number;
	children?: ReactNode;
}) {
	const { t } = useTranslation();
	const addModelFieldId = useId();
	return <form className="flex shrink-0 flex-col gap-1.5" data-endpoint-model-entry=""
		onSubmit={(event) => { event.preventDefault(); onAdd(); }}>
		<label htmlFor={addModelFieldId} className="block text-xs leading-4 text-settings-muted">{t("settings.harness.models.addModelLabel")}</label>
		<div className="flex min-w-0 items-center gap-2">
			<Input id={addModelFieldId} className="flex-1" value={draft} disabled={Boolean(pending)}
				autoComplete="off" spellCheck={false} maxLength={maxLength}
				onChange={(event) => onChange(event.target.value)} />
			<Button loading={pending?.startsWith("add:")} loadingLabel={t("issueArtifact.adding")} type="submit" variant="secondary" disabled={!canAdd}>
				{t("settings.harness.models.addModel")}
			</Button>
		</div>
		{children}
	</form>;
}
