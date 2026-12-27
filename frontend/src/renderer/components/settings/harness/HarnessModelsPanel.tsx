import { useQuery } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, Search } from "@/components/app-icons";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { setAgentEndpoint, useRefreshAfterEndpointChange, type AgentEndpointStatus } from "../../../hooks/useAgentEndpoint";
import { agentModelsQueryOptions } from "../../../hooks/useAgentModelsQuery";
import { useSettings, useUpdateHarnessDefault } from "../../../hooks/useSettings";
import { acceptsLocalModelID, agentModelDisplayLabel, isConcreteModelID, splitClaudeModels, withFoldedDisabledModels } from "../../../lib/agent-model-choices";
import { agentLabel, type AgentId } from "../../../lib/agent-options";
import { LOCAL_HOST } from "../../../lib/hosts";
import { normalizeModelSearch } from "../../../lib/model-search";
import { groupModelProviders } from "../../../lib/model-providers";
import { collapseModelVariants, listsModelVariants, splitVariantEffort } from "../../../lib/model-variants";
import { cn } from "../../../lib/utils";
import { modelFilterEscapeProps } from "./modelFilterEscape";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Switch } from "../../ui/switch";
import { KEY_FIELD_CLASS } from "../providerKeyUi";
import { SettingsOptionMenu } from "../SettingsOptionMenu";
import { HARNESS_CARD_CLASS, HARNESS_CARD_ROW_CLASS, HarnessStatusDot } from "./harness-ui";
import { HarnessDefaultModelRow } from "./DefaultModelSettings";

const MODELS_PAGE_SIZE = 10;

// Multi-provider catalogs can be browsed before credentials are configured.
// Account-scoped harnesses retain their sign-in gate.
export const MULTI_PROVIDER_HARNESSES = new Set<string>([
	"opencode", "opencode-v2", "kilocode", "pi", "omp", "kimchi", "prime-agent",
	"crush", "mimo-code", "command-code", "aider", "kimi", "codewhale",
	"continue", "goose", "vibe", "cline", "autohand", "qwen", "fx",
]);

/** The harness catalog, browsed by provider. With a custom endpoint saved,
 * the catalog is the endpoint's own model list, and any model in it can be
 * made the default every session of the harness starts with. An endpoint that
 * lists no models offers the model IDs the user adds here instead. */
export function HarnessModelsPanel({ agentId, hostId, installed, needsLogin, onOpenAccount, customEndpoint: endpointProp }: {
	agentId: AgentId;
	hostId?: string;
	installed: boolean;
	needsLogin: boolean;
	onOpenAccount: () => void;
	customEndpoint?: AgentEndpointStatus;
}) {
	const { i18n, t } = useTranslation();
	const options = agentModelsQueryOptions(agentId, "", hostId, true);
	const loginBlocksCatalog = needsLogin && !MULTI_PROVIDER_HARNESSES.has(agentId);
	// The saved catalog lists without waiting on readiness; only its refresh
	// (refreshModelsOnOpen) and the daemon's discovery wait for readiness.
	const catalog = useQuery(options);
	const [page, setPage] = useState(0);
	const [modelSearch, setModelSearch] = useState("");
	const scope = `${hostId ?? LOCAL_HOST}:${agentId}`;
	const [providerChoice, setProviderChoice] = useState<{ scope: string; id: string }>();
	const { settings } = useSettings(hostId);
	const allModels = catalog.data?.models;
	const providers = useMemo(() => groupModelProviders(allModels ?? [], catalog.data?.configuredProviders), [allModels, catalog.data?.configuredProviders]);
	const showProviders = providers.some((provider) => provider.id !== "");
	// Switched-off models leave the project, New Task, and chat pickers; models the
	// catalog adds later are offered.
	const { update: updateHarnessDefault, error: disabledModelsError } = useUpdateHarnessDefault(hostId);
	// The list being saved shows at once; the saved settings replace it once no save is left waiting.
	const [disabledDraft, setDisabledDraft] = useState<{ scope: string; ids: string[] }>();
	const saveQueue = useRef<Promise<unknown>>(Promise.resolve());
	const queuedSaves = useRef(0);
	const savedDisabledIds = disabledDraft?.scope === scope ? disabledDraft.ids : settings?.harnessDefaults?.[agentId]?.disabledModels ?? [];
	const allModelIds = useMemo(() => (allModels ?? []).map((model) => model.id).filter(isConcreteModelID), [allModels]);
	// A list that switches off every catalog model filters nothing, like the pickers.
	const savedDisabledSet = new Set(withFoldedDisabledModels(allModels ?? [], savedDisabledIds));
	const allDisabled = allModelIds.length > 0 && allModelIds.every((id) => savedDisabledSet.has(id));
	const disabledIds = allDisabled ? [] : savedDisabledIds;
	const disabledSet = allDisabled ? new Set<string>() : savedDisabledSet;
	const isModelEnabled = (id: string) => !disabledSet.has(id);
	const enabledCount = allModelIds.filter(isModelEnabled).length;
	// `keepOn` stays switched on, so Disable all leaves the pickers one model.
	const setModelsEnabled = (ids: string[], on: boolean, keepOn?: string) => {
		// Ids the catalog no longer lists stay saved in case it lists them again.
		const next = new Set(disabledIds);
		for (const id of ids) {
			if (on) next.delete(id); else next.add(id);
			// A folded model switched back on clears the per-effort ids saved before it was folded.
			if (on && listsModelVariants(agentId)) {
				for (const saved of next) if (splitVariantEffort(saved).base === id && saved !== id) next.delete(saved);
			}
		}
		if (keepOn) next.delete(keepOn);
		// Pickers need a model, so keep at least one on.
		if (allModelIds.every((id) => next.has(id))) return;
		const saved = [...next];
		setDisabledDraft({ scope, ids: saved });
		queuedSaves.current += 1;
		// One request at a time, in click order, so an older list never lands last.
		saveQueue.current = saveQueue.current
			.then(() => updateHarnessDefault({ agentId, disabledModels: saved }))
			.catch(() => undefined)
			.finally(() => {
				queuedSaves.current -= 1;
				if (queuedSaves.current === 0) setDisabledDraft(undefined);
			});
	};
	// The endpoint's default model is saved with the endpoint, so changing it
	// reuses the saved URL and key; the daemon keeps the auth style that works.
	const refreshEndpoint = useRefreshAfterEndpointChange(hostId);
	// The status a save returns holds until the endpoint status changes, so a
	// refresh that fails cannot bring back the list from before the save. Kept
	// per agent: the panel stays mounted while the agent changes.
	const [savedEndpoints, setSavedEndpoints] = useState<Record<string, { from?: AgentEndpointStatus; status: AgentEndpointStatus }>>({});
	const savedEndpoint = savedEndpoints[scope];
	const customEndpoint = savedEndpoint && savedEndpoint.from === endpointProp
		? { ...endpointProp, ...savedEndpoint.status } : endpointProp;
	const endpointDefaults = Boolean(customEndpoint?.configured && !customEndpoint.error && customEndpoint.supportsModel && customEndpoint.baseUrl);
	// One save at a time per agent. Each save owns its entry through a token,
	// so a save that ends never clears or replaces another save's guard.
	const [defaultChanges, setDefaultChanges] = useState<Record<string, { token: number; id?: string; error?: string }>>({});
	const saveTokens = useRef(0);
	const pendingDefault = defaultChanges[scope]?.id;
	const defaultError = defaultChanges[scope]?.error;
	// An endpoint that lists no models offers the models saved with it: its
	// default, then the IDs the user added. Each change saves that whole list,
	// so a new default never drops the previous one.
	const endpointUnlisted = endpointDefaults && (catalog.data?.source === "configured" || (!catalog.isPending && !catalog.data?.models?.length));
	const endpointModelIds = useMemo(() => [...new Set([customEndpoint?.model, ...(customEndpoint?.models ?? [])]
		.map((id) => id?.trim() ?? "").filter(Boolean))], [customEndpoint?.model, customEndpoint?.models]);
	const saveEndpointModels = async (pending: string, change: { model?: string; models?: string[] }, failed: string): Promise<boolean> => {
		if (!customEndpoint?.baseUrl || pendingDefault) return false;
		const saveScope = scope;
		const token = ++saveTokens.current;
		const settle = (next?: { error: string }) => setDefaultChanges((changes) => {
			if (changes[saveScope]?.token !== token) return changes;
			const rest = { ...changes };
			delete rest[saveScope];
			return next ? { ...rest, [saveScope]: { token, ...next } } : rest;
		});
		setDefaultChanges((changes) => ({ ...changes, [saveScope]: { token, id: pending } }));
		try {
			const status = await setAgentEndpoint(agentId, { baseUrl: customEndpoint.baseUrl, ...change }, hostId);
			setSavedEndpoints((saved) => ({ ...saved, [saveScope]: { from: endpointProp, status } }));
			await refreshEndpoint(agentId);
			settle();
			return true;
		} catch (cause) {
			settle({ error: cause instanceof Error ? cause.message : failed });
			return false;
		}
	};
	const makeDefault = (id: string) => saveEndpointModels(id,
		endpointUnlisted ? { model: id, models: endpointModelIds } : { model: id }, t("settings.harness.models.makeDefaultFailed"));
	const removeEndpointModel = (id: string) => saveEndpointModels(`remove:${id}`,
		{ models: endpointModelIds.filter((model) => model !== id) }, t("settings.harness.models.saveModelsFailed"));
	// Model IDs are one word: spaces and commas never reach the field.
	const addModelFieldId = useId();
	const [modelDraft, setModelDraft] = useState<{ scope: string; value: string }>();
	const typedModel = modelDraft?.scope === scope ? modelDraft.value : "";
	const canAddModel = !pendingDefault && typedModel !== "" && !endpointModelIds.includes(typedModel);
	const addEndpointModel = async () => {
		if (!canAddModel) return;
		const added = typedModel;
		if (await saveEndpointModels(`add:${added}`, { models: [...endpointModelIds, added] }, t("settings.harness.models.saveModelsFailed"))) {
			// Clear only the draft this save added; another may have been typed since.
			setModelDraft((draft) => draft?.scope === scope && draft.value === added ? undefined : draft);
		}
	};
	const initialModel = allModels?.find((model) => model.isDefault);
	const initialProviderID = initialModel ? initialModel.provider?.trim() ?? "" : undefined;
	const initialProvider = providers.find((provider) => provider.id === initialProviderID) ?? providers[0];
	const selectedProvider = (providerChoice?.scope === scope ? providers.find((provider) => provider.id === providerChoice.id) : undefined) ?? initialProvider;
	useEffect(() => { setPage(0); setModelSearch(""); }, [scope, selectedProvider?.id]);
	const agent = agentLabel(agentId);
	// Readiness explains an empty list; a saved list still shows while it runs.
	if ((!installed || loginBlocksCatalog) && !catalog.data?.models?.length) {
		return <div className="space-y-3">
			<div className="flex flex-col items-center gap-3 px-3 py-8 text-center">
			<p className="text-sm text-settings-muted">{t(installed ? "settings.harness.models.needsLogin" : "settings.harness.models.notInstalled", { agent })}</p>
			<Button type="button" size="sm" variant="secondary" onClick={onOpenAccount}>{t("settings.harness.tabAccount")}</Button>
		</div></div>;
	}
	const data = catalog.data;
	const acceptsDirectModel = acceptsLocalModelID(agentId, data);
	// Claude uses the New Task family order, with older models included in the same paginated list.
	const listedModels = (showProviders ? selectedProvider?.models : allModels) ?? [];
	// An unlisted endpoint offers its saved IDs: one saved but not yet in the
	// catalog (its refresh failed) still gets a row, to make it the default or remove it.
	const savedOnly = endpointUnlisted ? endpointModelIds.filter((id) => !listedModels.some((model) => model.id === id)) : [];
	const catalogModels: typeof listedModels = savedOnly.length
		? [...listedModels, ...savedOnly.map((id) => ({ id, label: id, isDefault: id === customEndpoint?.model } as (typeof listedModels)[number]))]
		: listedModels;
	const claude = agentId === "claude-code" ? splitClaudeModels(catalogModels.filter((model) => isConcreteModelID(model.id))) : undefined;
	// Cursor lists one id per model setting; each model shows once and switches all its variants.
	const families = listsModelVariants(agentId) ? collapseModelVariants(catalogModels.filter((model) => isConcreteModelID(model.id))) : undefined;
	const familyIds = new Map(families?.map((family) => [family.id, [...new Set(family.variants.map((variant) => variant.source))]]));
	const idsOf = (id: string) => familyIds.get(id) ?? [id];
	const providerModels = families
		? families.map((family) => ({ ...catalogModels.find((model) => model.id === family.defaultVariant.source)!, id: family.id, label: family.label, efforts: family.efforts }))
		: claude ? [...claude.current, ...claude.other] : catalogModels;
	const normalizedModelSearch = normalizeModelSearch(modelSearch);
	const models = normalizedModelSearch
		? providerModels.filter((model) => normalizeModelSearch(`${model.label} ${model.id}`).includes(normalizedModelSearch))
		: providerModels;
	const switchableModels = models.filter((model) => isConcreteModelID(model.id));
	// Enable all and Disable all cover every provider's models, or only the search results.
	const bulkModelIds = normalizedModelSearch ? switchableModels.flatMap((model) => idsOf(model.id)) : allModelIds;
	const bulkModelIdSet = new Set(bulkModelIds);
	// Pickers need at least one model, so Disable all keeps one on when nothing it leaves
	// alone is: the one already on in view, else the default.
	const keptOnDisable = allModelIds.some((id) => isModelEnabled(id) && !bulkModelIdSet.has(id))
		? undefined
		: (switchableModels.find((model) => model.isDefault && isModelEnabled(model.id))
			?? switchableModels.find((model) => isModelEnabled(model.id))
			?? switchableModels.find((model) => model.isDefault) ?? switchableModels[0])?.id;
	const keptOnId = keptOnDisable && idsOf(keptOnDisable)[0];
	const pageCount = Math.max(1, Math.ceil(models.length / MODELS_PAGE_SIZE));
	const currentPage = Math.min(page, pageCount - 1);
	const pageStart = currentPage * MODELS_PAGE_SIZE;
	const visibleModels = models.slice(pageStart, pageStart + MODELS_PAGE_SIZE);
	const error = (catalog.error instanceof Error ? catalog.error.message : undefined) ?? data?.refreshError;
	const showConfiguredGroups = !data?.stale && providers.some((provider) => provider.configured);
	const renderProviderOption = (id: string, label: string, inMenu: boolean) => {
		const provider = providers.find((candidate) => candidate.id === id);
		const count = provider?.models.length ?? 0;
		const configured = provider?.configured && !data?.stale;
		const configuredLabel = t("settings.harness.models.configuredProvider");
		// Configured providers get only the status slot's dot and full-strength text so
		// the few with credentials stand out among hundreds of catalog providers.
		return <span className="flex min-w-0 flex-1 items-center gap-2">
			<span className="sr-only">{`${label} · ${count}${configured ? ` · ${configuredLabel}` : ""}`}</span>
			<span aria-hidden="true" className="flex size-1.5 shrink-0">{configured ? <HarnessStatusDot tone="ok" /> : null}</span>
			<span aria-hidden="true" className={cn("min-w-0 truncate", inMenu && !configured && "text-settings-muted")}>{label}</span>
			<span aria-hidden="true" className="ml-auto shrink-0 pl-2 text-xs tabular-nums text-settings-muted">{count}</span>
		</span>;
	};
	return <div className="flex min-h-0 flex-1 flex-col gap-3">
		{/* A custom endpoint saves its own default model with Make default; a default
		    saved here still wins over it, so it stays shown until it is cleared. */}
		{!endpointDefaults || settings?.harnessDefaults?.[agentId]?.defaultModel || settings?.harnessDefaults?.[agentId]?.defaultEffort
			? <HarnessDefaultModelRow agentId={agentId} hostId={hostId} /> : null}
		{showProviders ? <div className="shrink-0 space-y-2">
			<h3 className="text-sm font-medium text-settings-label">{t("settings.harness.models.provider")}</h3>
			<SettingsOptionMenu
				aria-label={t("settings.harness.models.provider")} value={selectedProvider?.id ?? ""}
				options={providers.map((provider) => ({ value: provider.id, label: provider.id || t("settings.harness.models.unknownProvider"),
					// Configured providers sort first; head both runs only when there are some.
					group: showConfiguredGroups ? t(provider.configured ? "settings.harness.models.configuredProvider" : "settings.harness.models.otherProviders") : undefined }))}
				onChange={(id) => { setProviderChoice({ scope, id }); setPage(0); }}
				renderTrigger={(option) => option ? renderProviderOption(option.value, option.label, false) : null}
				renderMenuItem={(option) => renderProviderOption(option.value, option.label, true)}
				searchable={providers.length > 5} searchPlaceholder={t("settings.harness.models.searchProviders")} menuAlign="start"
				triggerClassName="w-full max-w-(--size-settings-menu-width) justify-between"
				menuClassName="w-(--radix-dropdown-menu-trigger-width)" menuItemClassName="w-full"
			/>
			{providers.some((provider) => provider.configured) && !data?.stale ? <p className="text-xs text-settings-muted">{t("settings.harness.models.configuredProviderHint")}</p> : null}
		</div> : null}
		<div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1">
			<h3 className="text-xs font-medium leading-4 text-settings-muted">{t("settings.harness.models.title")}</h3>
			{allModelIds.length ? <span className="text-xs tabular-nums text-settings-muted">{t("settings.harness.models.enabledSummary", families
				? { enabled: families.filter((family) => idsOf(family.id).some(isModelEnabled)).length, total: families.length }
				: { enabled: enabledCount, total: allModelIds.length })}</span> : null}
			{bulkModelIds.length > 1 ? <span className="ml-auto flex items-center gap-1">
				<Button type="button" size="xs" variant="ghost"
					disabled={bulkModelIds.every(isModelEnabled)}
					onClick={() => setModelsEnabled(bulkModelIds, true)}>{t("settings.harness.models.enableAll")}</Button>
				<Button type="button" size="xs" variant="ghost"
					disabled={!bulkModelIds.some((id) => id !== keptOnId && isModelEnabled(id))}
					onClick={() => setModelsEnabled(bulkModelIds, false, keptOnId)}>{t("settings.harness.models.disableAll")}</Button>
			</span> : null}
		</div>
		{endpointUnlisted && !error ? <p className="shrink-0 text-xs text-settings-muted">{t("settings.harness.models.endpointUnlisted")}</p> : null}
		{disabledModelsError ? <p role="alert" className="text-xs text-error">{disabledModelsError}</p> : null}
		{defaultError ? <p role="alert" className="text-xs text-error">{defaultError}</p> : null}
		{providerModels.length > MODELS_PAGE_SIZE ? <label data-field="search" className="flex h-8 shrink-0 items-center gap-2 rounded-md border border-(--color-border-settings-input) bg-(--color-bg-settings-input) px-2.5">
			<Search aria-hidden="true" className="size-icon-sm shrink-0 text-settings-muted" />
			<input type="search" dir="auto" aria-label={t("settings.models.searchAria", { label: t("settings.harness.models.title").toLocaleLowerCase() })}
				className="min-w-0 flex-1 bg-transparent text-sm text-settings-label outline-none placeholder:text-settings-muted"
				placeholder={t("settings.models.searchPlaceholder")} value={modelSearch} onChange={(event) => { setModelSearch(event.target.value); setPage(0); }}
				{...modelFilterEscapeProps(modelSearch, () => { setModelSearch(""); setPage(0); })} />
		</label> : null}
		{error ? <p role="alert" className="text-xs text-error">{error}</p> : null}
		{catalog.isPending ? null
			: !models.length && endpointUnlisted && !normalizedModelSearch ? null
			: !models.length ? <p className="px-3 py-6 text-center text-sm text-settings-muted">{t(normalizedModelSearch ? "settings.options.noMatches" : acceptsDirectModel ? "settings.harness.models.directEntry" : "settings.harness.models.empty", { agent })}</p>
			: <ul className={cn(HARNESS_CARD_CLASS, "settings-thin-scrollbar min-h-0 flex-initial overflow-y-auto overscroll-contain")} tabIndex={0} aria-label={t("settings.harness.models.title")}>
				{visibleModels.map((model) => <li key={model.id} className={cn(HARNESS_CARD_ROW_CLASS, "shrink-0 gap-4")}>
					<span className="min-w-0 flex-1">
						<span className="flex flex-wrap items-center gap-2 text-sm leading-5 text-settings-label">
							<span dir="auto">{agentModelDisplayLabel(agentId, model.label)}</span>
							{model.isDefault ? <span className="rounded-sm bg-(--color-bg-settings-input) px-1.5 py-0.5 text-caption text-settings-muted">{t("settings.harness.models.default")}</span> : null}
						</span>
						{/* Only facts the harness reports; nothing is shown in place of a missing value. */}
						{model.contextWindow ? <span className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-settings-muted">
							{model.contextWindow ? <span>{t("settings.harness.models.context")}: {new Intl.NumberFormat(i18n.resolvedLanguage).format(model.contextWindow)}</span> : null}
						</span> : null}
					</span>
					{endpointDefaults && !model.isDefault && isConcreteModelID(model.id) && idsOf(model.id).some(isModelEnabled) ? <Button loading={pendingDefault === model.id} loadingLabel={t("settings.agentAccounts.saving")} type="button" size="xs" variant="ghost"
						className="shrink-0"
						aria-label={t("settings.harness.models.makeDefaultFor", { model: agentModelDisplayLabel(agentId, model.label) })}
						disabled={Boolean(pendingDefault)}
						onClick={() => void makeDefault(model.id)}>
						{t("settings.harness.models.makeDefault")}
					</Button> : null}
					{endpointUnlisted && !model.isDefault && endpointModelIds.includes(model.id) ? <Button loading={pendingDefault === `remove:${model.id}`} loadingLabel={t("settings.agentAccounts.removing")} type="button" size="xs" variant="destructive-ghost"
						className="shrink-0"
						aria-label={t("settings.harness.models.removeModelFor", { model: agentModelDisplayLabel(agentId, model.label) })}
						disabled={Boolean(pendingDefault)}
						onClick={() => void removeEndpointModel(model.id)}>
						{t("settings.harness.models.removeModel")}
					</Button> : null}
					{model.efforts?.length ? <span className="shrink-0 text-right text-xs text-settings-muted">
						{t("settings.harness.models.efforts", { levels: model.efforts.join(" · ") })}
					</span> : null}
					{isConcreteModelID(model.id) ? <Switch
						aria-label={t("settings.harness.models.toggleModel", { model: agentModelDisplayLabel(agentId, model.label) })}
						checked={idsOf(model.id).some(isModelEnabled)}
						disabled={idsOf(model.id).some(isModelEnabled) && enabledCount <= idsOf(model.id).filter(isModelEnabled).length}
						onCheckedChange={(on) => setModelsEnabled(idsOf(model.id), on)}
					/> : null}
				</li>)}
			</ul>}
		{endpointUnlisted ? <form className="flex shrink-0 flex-col gap-1.5" data-endpoint-model-entry=""
			onSubmit={(event) => { event.preventDefault(); void addEndpointModel(); }}>
			<label htmlFor={addModelFieldId} className="block text-xs leading-4 text-settings-muted">{t("settings.harness.models.addModelLabel")}</label>
			<div className="flex min-w-0 items-center gap-2">
				<Input id={addModelFieldId} className={`${KEY_FIELD_CLASS} min-w-0 flex-1`} value={typedModel} disabled={Boolean(pendingDefault)}
					autoComplete="off" spellCheck={false} maxLength={256}
					onChange={(event) => setModelDraft({ scope, value: event.target.value.replace(/[\s,]/g, "") })} />
				<Button loading={pendingDefault?.startsWith("add:")} loadingLabel={t("issueArtifact.adding")} type="submit" variant="secondary" disabled={!canAddModel}>
					{t("settings.harness.models.addModel")}
				</Button>
			</div>
		</form> : null}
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
