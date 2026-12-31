import { ChevronLeft, ChevronRight, Search } from "@/components/app-icons";
import { useEffect, useId, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { components } from "../../../../api/schema";
import { agentModelDisplayLabel } from "../../../lib/agent-model-choices";
import type { AgentId } from "../../../lib/agent-options";
import { normalizeModelSearch } from "../../../lib/model-search";
import { cn } from "../../../lib/utils";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { KEY_FIELD_CLASS } from "../providerKeyUi";
import { HARNESS_CARD_CLASS, HARNESS_CARD_ROW_CLASS } from "./harness-ui";
import { modelFilterEscapeProps } from "./modelFilterEscape";

const MODELS_PAGE_SIZE = 10;

type ListedModel = Pick<components["schemas"]["AgentModelInfo"], "id" | "label"> & Partial<components["schemas"]["AgentModelInfo"]>;

export function useModelFilter(scope: string) {
	const [page, setPage] = useState(0);
	const [search, setSearchText] = useState("");
	useEffect(() => { setPage(0); setSearchText(""); }, [scope]);
	const query = normalizeModelSearch(search);
	return {
		page, setPage, search, query,
		setSearch: (value: string) => { setSearchText(value); setPage(0); },
		matching: <Model extends ListedModel>(models: Model[]) => query
			? models.filter((model) => normalizeModelSearch(`${model.label} ${model.id}`).includes(query))
			: models,
	};
}

export function HarnessModelList<Model extends ListedModel>({ filter, total, models, error, empty, row, children }: {
	filter: ReturnType<typeof useModelFilter>;
	total: number;
	models: Model[];
	error?: string;
	empty: string | null;
	row: (model: Model) => ReactNode;
	children?: ReactNode;
}) {
	const { t } = useTranslation();
	const { page, setPage, search, setSearch, query } = filter;
	const pageCount = Math.max(1, Math.ceil(models.length / MODELS_PAGE_SIZE));
	const currentPage = Math.min(page, pageCount - 1);
	const pageStart = currentPage * MODELS_PAGE_SIZE;
	const visibleModels = models.slice(pageStart, pageStart + MODELS_PAGE_SIZE);
	const emptyText = query && total ? t("settings.options.noMatches") : empty;
	return <>
		{total > MODELS_PAGE_SIZE ? <label data-field="search" className="flex h-8 shrink-0 items-center gap-2 rounded-md border border-(--color-border-settings-input) bg-(--color-bg-settings-input) px-2.5">
			<Search aria-hidden="true" className="size-icon-sm shrink-0 text-settings-muted" />
			<input type="search" dir="auto" aria-label={t("settings.models.searchAria", { label: t("settings.harness.models.title").toLocaleLowerCase() })}
				className="min-w-0 flex-1 bg-transparent text-sm text-settings-label outline-none placeholder:text-settings-muted"
				placeholder={t("settings.models.searchPlaceholder")} value={search} onChange={(event) => setSearch(event.target.value)}
				{...modelFilterEscapeProps(search, () => setSearch(""))} />
		</label> : null}
		{error ? <p role="alert" className="text-xs text-error">{error}</p> : null}
		{models.length ? <ul className={cn(HARNESS_CARD_CLASS, "settings-thin-scrollbar min-h-0 flex-initial overflow-y-auto overscroll-contain")} tabIndex={0} aria-label={t("settings.harness.models.title")}>
			{visibleModels.map(row)}
		</ul> : emptyText ? <p className="px-3 py-6 text-center text-sm text-settings-muted">{emptyText}</p> : null}
		{children}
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

export function HarnessModelRow({ agentId, model, toggle, endpoint }: {
	agentId: AgentId;
	model: ListedModel;
	toggle?: ReactNode;
	endpoint?: { pending?: string | null; onMakeDefault?: (id: string) => void; onRemove?: (id: string) => void };
}) {
	const { i18n, t } = useTranslation();
	const label = agentModelDisplayLabel(agentId, model.label);
	const { pending, onMakeDefault, onRemove } = endpoint ?? {};
	return <li className={cn(HARNESS_CARD_ROW_CLASS, "shrink-0 gap-4")} data-endpoint-model={endpoint && model.id}>
		<span className="min-w-0 flex-1">
			<span className="flex flex-wrap items-center gap-2 text-sm leading-5 text-settings-label">
				<span dir="auto">{label}</span>
				{model.isDefault ? <span className="rounded-sm bg-(--color-bg-settings-input) px-1.5 py-0.5 text-caption text-settings-muted">{t("settings.harness.models.default")}</span> : null}
			</span>
			{/* Only facts the harness reports; nothing is shown in place of a missing value. */}
			{model.contextWindow ? <span className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-settings-muted">
				<span>{t("settings.harness.models.context")}: {new Intl.NumberFormat(i18n.resolvedLanguage).format(model.contextWindow)}</span>
			</span> : null}
		</span>
		{onMakeDefault && !model.isDefault ? <Button loading={pending === model.id} loadingLabel={t("settings.agentAccounts.saving")} type="button" size="xs" variant="ghost" className="shrink-0"
			aria-label={t("settings.harness.models.makeDefaultFor", { model: label })}
			disabled={Boolean(pending)} onClick={() => onMakeDefault(model.id)}>
			{t("settings.harness.models.makeDefault")}
		</Button> : null}
		{onRemove && !model.isDefault ? <Button loading={pending === `remove:${model.id}`} loadingLabel={t("settings.agentAccounts.removing")} type="button" size="xs" variant="destructive-ghost" className="shrink-0"
			aria-label={t("settings.harness.models.removeModelFor", { model: label })}
			disabled={Boolean(pending)} onClick={() => onRemove(model.id)}>
			{t("settings.harness.models.removeModel")}
		</Button> : null}
		{model.efforts?.length ? <span className="shrink-0 text-right text-xs text-settings-muted">
			{t("settings.harness.models.efforts", { levels: model.efforts.join(" · ") })}
		</span> : null}
		{toggle}
	</li>;
}

// Model IDs are one word: spaces and commas never reach the field.
export function AddEndpointModelForm({ value, onChange, pending, canAdd, maxLength, onAdd, children }: {
	value: string;
	onChange: (value: string) => void;
	pending?: string | null;
	canAdd: boolean;
	maxLength: number;
	onAdd: () => void;
	children?: ReactNode;
}) {
	const { t } = useTranslation();
	const fieldId = useId();
	return <form className="flex shrink-0 flex-col gap-1.5" data-endpoint-model-entry=""
		onSubmit={(event) => { event.preventDefault(); onAdd(); }}>
		<label htmlFor={fieldId} className="block text-xs leading-4 text-settings-muted">{t("settings.harness.models.addModelLabel")}</label>
		<div className="flex min-w-0 items-center gap-2">
			{/* oxlint-disable-next-line shadcn/require-static-classes -- the look every settings key and model field shares, from providerKeyUi */}
			<Input id={fieldId} className={`${KEY_FIELD_CLASS} min-w-0 flex-1`} value={value} disabled={Boolean(pending)}
				autoComplete="off" spellCheck={false} maxLength={maxLength}
				onChange={(event) => onChange(event.target.value.replace(/[\s,]/g, ""))} />
			<Button loading={pending?.startsWith("add:")} loadingLabel={t("issueArtifact.adding")} type="submit" variant="secondary" disabled={!canAdd}>
				{t("settings.harness.models.addModel")}
			</Button>
		</div>
		{children}
	</form>;
}

export function ModelsNeedAccount({ text, onOpenAccount }: { text: string; onOpenAccount: () => void }) {
	const { t } = useTranslation();
	return <div className="flex flex-col items-center gap-3 px-3 py-8 text-center">
		<p className="text-sm text-settings-muted">{text}</p>
		<Button type="button" size="sm" variant="secondary" onClick={onOpenAccount}>{t("settings.harness.tabAccount")}</Button>
	</div>;
}
