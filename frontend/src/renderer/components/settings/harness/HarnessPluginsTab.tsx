import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { components } from "../../../../api/schema";
import { connectorsApi, connectorsQueryKey, type Connector } from "../../../hooks/useConnectors";
import { apiClient, apiErrorMessage } from "../../../lib/api-client";
import { apiErrorException } from "../../../lib/api-error-exception";
import { aoBridge } from "../../../lib/bridge";
import { Loader2 } from "@/components/app-icons";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { HarnessDetailGroup, HarnessDetailRow, HarnessStateText } from "./harness-ui";

type CodexPlugin = components["schemas"]["ControllersCodexPluginDTO"];
type CodexPluginApp = components["schemas"]["ControllersCodexPluginAppDTO"];

const overviewKey = ["codex-plugins", "overview"] as const;
const searchKey = (query: string) => ["codex-plugins", "search", query] as const;
/** Typing settles before the catalog is searched. */
const SEARCH_DEBOUNCE_MS = 250;
const SEARCH_LIMIT = 30;

export const codexPluginsApi = {
	async overview(refresh: boolean) {
		const { data, error } = await apiClient.GET("/api/v1/agents/codex/plugins", { params: { query: { refresh } } });
		if (error || !data) throw apiErrorException(error);
		return data;
	},
	async search(q: string) {
		const { data, error } = await apiClient.GET("/api/v1/agents/codex/plugins/search", { params: { query: { q, limit: SEARCH_LIMIT } } });
		if (error || !data) throw apiErrorException(error);
		return data;
	},
	async install(id: string) {
		const { data, error } = await apiClient.POST("/api/v1/agents/codex/plugins/install", { body: { id } });
		if (error || !data) throw apiErrorException(error);
		return data;
	},
	async uninstall(id: string) {
		const { error } = await apiClient.POST("/api/v1/agents/codex/plugins/uninstall", { body: { id } });
		if (error) throw apiErrorException(error);
	},
	async addMarketplace(source: string) {
		const { data, error } = await apiClient.POST("/api/v1/agents/codex/marketplaces", { body: { source } });
		if (error || !data) throw apiErrorException(error);
		return data;
	},
	async removeMarketplace(name: string) {
		const { error } = await apiClient.POST("/api/v1/agents/codex/marketplaces/remove", { body: { name } });
		if (error) throw apiErrorException(error);
	},
	async upgradeMarketplaces() {
		const { data, error } = await apiClient.POST("/api/v1/agents/codex/marketplaces/upgrade", { body: {} });
		if (error || !data) throw apiErrorException(error);
		return data;
	},
};

const serviceKey = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");

function connectorServices(connectors: Connector[]): Set<string> {
	const services = new Set<string>();
	for (const connector of connectors) {
		services.add(serviceKey(connector.key));
		services.add(serviceKey(connector.name));
		const host = connector.url && URL.canParse(connector.url) ? new URL(connector.url).hostname.split(".") : [];
		const domain = host.length >= 2 ? host[host.length - 2] : undefined;
		if (domain && /[a-z]/.test(domain)) services.add(serviceKey(domain));
	}
	services.delete("");
	return services;
}

function ErrorLine({ error }: { error: unknown }) {
	if (!error) return null;
	return <p role="alert" className="px-1 text-xs leading-4 text-error">{apiErrorMessage(error)}</p>;
}

/**
 * Codex › Plugins: the plugins Codex loads into every chat on this computer,
 * OpenAI's catalog and any marketplace the user added, all through Codex's own
 * app-server so Codex's config stays the source of truth.
 */
export function HarnessPluginsTab() {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const [typed, setTyped] = useState("");
	const [query, setQuery] = useState("");
	const [source, setSource] = useState("");
	const [needsSignIn, setNeedsSignIn] = useState<{ plugin: string; apps: CodexPluginApp[] } | null>(null);
	const [upgradeErrors, setUpgradeErrors] = useState<string[]>([]);
	useEffect(() => {
		const timer = setTimeout(() => setQuery(typed.trim()), SEARCH_DEBOUNCE_MS);
		return () => clearTimeout(timer);
	}, [typed]);

	const overview = useQuery({ queryKey: overviewKey, queryFn: () => codexPluginsApi.overview(false), retry: false });
	const connectors = useQuery({ queryKey: connectorsQueryKey, queryFn: connectorsApi.list });
	const search = useQuery({ queryKey: searchKey(query), queryFn: () => codexPluginsApi.search(query), enabled: overview.data !== undefined, retry: false, placeholderData: (previous) => previous });
	const changed = () => void queryClient.invalidateQueries({ queryKey: ["codex-plugins"] });
	const refresh = useMutation({
		mutationFn: () => codexPluginsApi.overview(true),
		onSuccess: (data) => {
			queryClient.setQueryData(overviewKey, data);
			void queryClient.invalidateQueries({ queryKey: ["codex-plugins", "search"] });
		},
	});
	const install = useMutation({
		mutationFn: (plugin: CodexPlugin) => codexPluginsApi.install(plugin.id),
		onSuccess: (data, plugin) => {
			setNeedsSignIn(data.appsNeedingAuth.length ? { plugin: plugin.displayName, apps: data.appsNeedingAuth } : null);
			changed();
		},
	});
	const uninstall = useMutation({ mutationFn: (plugin: CodexPlugin) => codexPluginsApi.uninstall(plugin.id), onSuccess: changed });
	const addMarketplace = useMutation({
		mutationFn: (value: string) => codexPluginsApi.addMarketplace(value),
		onSuccess: () => {
			setSource("");
			changed();
		},
	});
	const removeMarketplace = useMutation({ mutationFn: (name: string) => codexPluginsApi.removeMarketplace(name), onSuccess: changed });
	const upgrade = useMutation({
		mutationFn: () => codexPluginsApi.upgradeMarketplaces(),
		onSuccess: (data) => {
			setUpgradeErrors(data.errors);
			changed();
		},
	});
	const busy = install.isPending || uninstall.isPending || addMarketplace.isPending || removeMarketplace.isPending || upgrade.isPending;

	if (!overview.data) {
		return <HarnessDetailGroup title={t("settings.codexPlugins.installed")}>
			<HarnessDetailRow label={overview.error ? <span role="alert" className="text-error">{apiErrorMessage(overview.error)}</span> : (
				<span className="flex items-center gap-2 text-settings-muted" role="status">
					<Loader2 className="size-icon-md animate-spin" aria-hidden="true" />
					{t("settings.codexPlugins.loading")}
				</span>
			)}>
				{overview.error ? <Button type="button" variant="secondary" size="sm" onClick={() => void overview.refetch()}>{t("settings.codexPlugins.retry")}</Button> : null}
			</HarnessDetailRow>
		</HarnessDetailGroup>;
	}

	const { installed, marketplaces, loadErrors } = overview.data;
	const services = connectorServices(connectors.data ?? []);
	const alsoConnector = (plugin: CodexPlugin) => services.has(serviceKey(plugin.name)) || services.has(serviceKey(plugin.displayName));
	const pluginDescription = (plugin: CodexPlugin) =>
		[plugin.shortDescription, plugin.developer, alsoConnector(plugin) ? t("settings.codexPlugins.alsoConnector") : undefined].filter(Boolean).join(" · ") || undefined;
	const marketplaceLabels = new Map(marketplaces.map((marketplace) => [marketplace.name, marketplace.displayName || marketplace.name]));
	const sharedNames = new Set(installed.map((plugin) => plugin.displayName).filter((name, index, names) => names.indexOf(name) !== index));
	const installedDescription = (plugin: CodexPlugin) => sharedNames.has(plugin.displayName)
		? [pluginDescription(plugin), marketplaceLabels.get(plugin.marketplace) ?? plugin.marketplace].filter(Boolean).join(" · ")
		: pluginDescription(plugin);

	return <div className="flex min-w-0 flex-col gap-5">
		<p className="px-1 text-xs leading-4 text-settings-muted">{t("settings.codexPlugins.codexOnly")}</p>
		<HarnessDetailGroup
			title={t("settings.codexPlugins.installed")}
			action={<Button type="button" variant="quiet" size="sm" disabled={refresh.isPending} onClick={() => refresh.mutate()}>
				{t(refresh.isPending ? "settings.codexPlugins.refreshing" : "settings.codexPlugins.refresh")}
			</Button>}
		>
			{installed.length === 0 ? <HarnessDetailRow label={<span className="text-settings-muted">{t("settings.codexPlugins.noneInstalled")}</span>} /> : null}
			{installed.map((plugin) => (
				<HarnessDetailRow key={plugin.id} label={plugin.displayName} description={installedDescription(plugin)}>
					<Button type="button" variant="quiet" size="sm" disabled={busy} onClick={() => uninstall.mutate(plugin)}>
						{t("settings.codexPlugins.uninstall")}
					</Button>
				</HarnessDetailRow>
			))}
		</HarnessDetailGroup>
		<ErrorLine error={uninstall.error ?? refresh.error} />

		{needsSignIn ? <div role="status" className="flex flex-col gap-2 rounded-lg border border-border-strong bg-surface p-3 text-sm">
			<p className="text-foreground">{t("settings.codexPlugins.signInNeeded", { plugin: needsSignIn.plugin })}</p>
			<div className="flex flex-wrap gap-2">
				{needsSignIn.apps.map((app) => app.installUrl ? (
					<Button key={app.name} type="button" variant="secondary" size="sm" onClick={() => void aoBridge.app.openExternal(app.installUrl as string)}>
						{t("settings.codexPlugins.connectApp", { app: app.name })}
					</Button>
				) : <span key={app.name} className="text-xs text-muted-foreground">{app.name}</span>)}
				<Button type="button" variant="quiet" size="sm" onClick={() => setNeedsSignIn(null)}>{t("settings.codexPlugins.done")}</Button>
			</div>
		</div> : null}

		<HarnessDetailGroup title={t("settings.codexPlugins.find")}>
			<div className="px-3 py-2">
				<Input
					type="search"
					value={typed}
					onChange={(event) => setTyped(event.target.value)}
					placeholder={t("settings.codexPlugins.searchPlaceholder")}
					aria-label={t("settings.codexPlugins.searchPlaceholder")}
				/>
			</div>
			{search.data?.plugins.map((plugin) => (
				<HarnessDetailRow key={plugin.id} label={plugin.displayName} description={pluginDescription(plugin)}>
					{plugin.installed ? (
						<HarnessStateText tone="ok">{t("settings.codexPlugins.isInstalled")}</HarnessStateText>
					) : plugin.installPolicy === "NOT_AVAILABLE" || plugin.availability === "DISABLED_BY_ADMIN" ? (
						<span className="text-xs text-muted-foreground">{t("settings.codexPlugins.unavailable")}</span>
					) : (
						<Button type="button" variant="secondary" size="sm" disabled={busy} onClick={() => install.mutate(plugin)}>
							{t(install.isPending && install.variables?.id === plugin.id ? "settings.codexPlugins.installing" : "settings.codexPlugins.install")}
						</Button>
					)}
				</HarnessDetailRow>
			))}
			{search.data && search.data.total === 0 ? <HarnessDetailRow label={<span className="text-settings-muted">{t("settings.codexPlugins.noMatches")}</span>} /> : null}
			{search.data && search.data.total > search.data.plugins.length ? (
				<HarnessDetailRow label={<span className="text-xs text-settings-muted">{t("settings.codexPlugins.more", { shown: search.data.plugins.length, total: search.data.total })}</span>} />
			) : null}
			{search.error ? (
				<HarnessDetailRow label={<ErrorLine error={search.error} />}>
					<Button type="button" variant="secondary" size="sm" disabled={search.isFetching} onClick={() => void search.refetch()}>
						{t("settings.codexPlugins.retry")}
					</Button>
				</HarnessDetailRow>
			) : null}
		</HarnessDetailGroup>
		<ErrorLine error={install.error} />

		<HarnessDetailGroup
			title={t("settings.codexPlugins.marketplaces")}
			action={<Button type="button" variant="quiet" size="sm" disabled={busy} onClick={() => upgrade.mutate()}>
				{t(upgrade.isPending ? "settings.codexPlugins.updating" : "settings.codexPlugins.updateAll")}
			</Button>}
		>
			{marketplaces.map((marketplace) => (
				<HarnessDetailRow
					key={marketplace.name}
					label={marketplace.displayName || marketplace.name}
					description={t("settings.codexPlugins.marketplaceCounts", { plugins: marketplace.pluginCount, installed: marketplace.installed })}
				>
					{marketplace.remote ? null : (
						<Button type="button" variant="quiet" size="sm" disabled={busy} onClick={() => removeMarketplace.mutate(marketplace.name)}>
							{t("settings.codexPlugins.remove")}
						</Button>
					)}
				</HarnessDetailRow>
			))}
			<form
				className="flex items-center gap-2 px-3 py-2"
				onSubmit={(event) => {
					event.preventDefault();
					if (source.trim()) addMarketplace.mutate(source.trim());
				}}
			>
				<Input
					value={source}
					onChange={(event) => setSource(event.target.value)}
					placeholder={t("settings.codexPlugins.addPlaceholder")}
					aria-label={t("settings.codexPlugins.addPlaceholder")}
				/>
				<Button type="submit" variant="secondary" size="sm" disabled={busy || !source.trim()}>
					{t(addMarketplace.isPending ? "settings.codexPlugins.adding" : "settings.codexPlugins.add")}
				</Button>
			</form>
		</HarnessDetailGroup>
		<ErrorLine error={addMarketplace.error ?? removeMarketplace.error ?? upgrade.error} />
		{[...loadErrors, ...upgradeErrors].map((message) => <p key={message} role="alert" className="px-1 text-xs leading-4 text-error">{message}</p>)}
	</div>;
}
