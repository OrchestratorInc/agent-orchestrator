import { CircleCheck, CircleX, LoaderCircle, RefreshCw } from "@/components/app-icons";
import { useId, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { cleanCustomModelId, customConnectionModels, customModelSuggestions, useCloudHarnessEndpoint } from "../../../hooks/useCloudCustomModels";
import type { CloudCpCustomModelConnection } from "../../../lib/cloud-cp";
import { agentModelDisplayLabel } from "../../../lib/agent-model-choices";
import type { AgentId } from "../../../lib/agent-options";
import { cn } from "../../../lib/utils";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../ui/tooltip";
import { KEY_FIELD_CLASS } from "../providerKeyUi";
import { EndpointRow } from "../AgentAccountsSection";
import { CustomEndpointMethod, endpointHost, endpointSaved } from "./CustomEndpointMethod";
import { HARNESS_CARD_CLASS, HARNESS_CARD_ROW_CLASS } from "./harness-ui";

const errorText = (cause: unknown, fallback: string) => cause instanceof Error && cause.message ? cause.message : fallback;

/** The "Custom base URL" row of a cloud harness's sign-in options, the same
 * row the local sign-in panel ends its API keys with. It is kept in the
 * control plane instead of the daemon. */
export function CloudEndpointMethod({ agentId, orgId, open, disabled, onToggle, onChanged }: {
	agentId: AgentId;
	orgId: string;
	open: boolean;
	disabled?: boolean;
	onToggle: () => void;
	onChanged: () => void;
}) {
	const { t } = useTranslation();
	const endpoint = useCloudHarnessEndpoint(orgId, agentId);
	if (!endpoint.protocol || endpoint.custom.isPending) return null;
	return <>
		<CustomEndpointMethod
			agentId={agentId}
			endpoint={endpoint.status}
			open={open}
			disabled={disabled}
			onToggle={onToggle}
			onChanged={onChanged}
			onSave={endpoint.save}
			onRemove={endpoint.remove}
			storageNote={t("settings.cloudCustomModels.storageNote")}
		/>
		{endpoint.custom.isError ? <p role="alert" className="px-3 py-2 text-xs leading-4 text-error">{errorText(endpoint.custom.error, t("settings.harness.endpoint.saveFailed"))}</p> : null}
	</>;
}

/** The saved custom base URL, leading the harness's account card as on the
 * local side; Edit reopens it in the sign-in options, where it is also removed. */
export function CloudEndpointSavedRow({ agentId, orgId, disabled, onEdit }: { agentId: AgentId; orgId: string; disabled: boolean; onEdit: () => void }) {
	const endpoint = useCloudHarnessEndpoint(orgId, agentId);
	return endpoint.protocol && endpointSaved(endpoint.status)
		? <EndpointRow endpoint={endpoint.status} agent={agentId} disabled={disabled} onEdit={onEdit} />
		: null;
}

/** The Models tab's part for a cloud harness with a custom base URL, laid out
 * like the local Models tab with an endpoint saved: the model IDs the user
 * added, which are the ones sessions offer, and their default. The endpoint's
 * own list, when it has one, is suggested as an ID is typed. Each added ID is
 * checked with one short request (for Codex, on the Responses API it needs),
 * so a typo, or an endpoint Codex cannot use, shows at once. */
export function CloudEndpointModels({ agentId, orgId, fallback }: {
	agentId: AgentId;
	orgId: string;
	/** Cloud's own list, shown only when the harness has no endpoint: a saved
	 * endpoint replaces it, so its login prompt never asks for a login the
	 * endpoint makes unnecessary. */
	fallback: ReactNode;
}) {
	const endpoint = useCloudHarnessEndpoint(orgId, agentId);
	// Wait for the endpoints before choosing, so the login prompt never flashes first.
	if (endpoint.custom.isLoading) return null;
	return endpoint.connection ? <EndpointModels key={endpoint.connection.id} agentId={agentId} connection={endpoint.connection} custom={endpoint.custom} /> : <>{fallback}</>;
}

function EndpointModels({ agentId, connection, custom }: {
	agentId: AgentId;
	connection: CloudCpCustomModelConnection;
	custom: ReturnType<typeof useCloudHarnessEndpoint>["custom"];
}) {
	const { t } = useTranslation();
	const addModelFieldId = useId();
	// One change at a time: "refresh", "<id>" (default), "remove:<id>", "add:<id>" or "check:<id>".
	const [pending, setPending] = useState<string | null>(null);
	const [error, setError] = useState("");
	const [draft, setDraft] = useState("");
	const models = customConnectionModels(connection);
	const manualIds = connection.manualModels.map((model) => model.id);
	const suggestions = customModelSuggestions(connection);
	const blocked = connection.listStatus === "blocked";
	const unlisted = !blocked && connection.listStatus !== "pending" && connection.models.length === 0;
	const statusText: Partial<Record<CloudCpCustomModelConnection["listStatus"], string>> = {
		pending: t("settings.cloudCustomModels.status.pending"),
		auth_failed: t("settings.cloudCustomModels.status.authFailed"),
		unreachable: t("settings.cloudCustomModels.status.unreachable"),
		blocked: t("settings.cloudCustomModels.status.blocked"),
		invalid_response: t("settings.cloudCustomModels.status.invalidResponse"),
	};
	const problem = statusText[connection.listStatus];
	const run = async (key: string, action: () => Promise<unknown>, failed: string): Promise<boolean> => {
		if (pending) return false;
		setPending(key);
		setError("");
		try {
			await action();
			return true;
		} catch (cause) {
			setError(errorText(cause, failed));
			return false;
		} finally {
			setPending(null);
		}
	};
	// Codex runs on the Responses API, so its check asks for that: only a check
	// that found it makes the endpoint usable for a Codex session.
	const probe = agentId === "codex" ? "responses" : "chat";
	const check = (id: string) => run(`check:${id}`, () => custom.verify(connection.id, id, probe), t("settings.harness.models.saveModelsFailed"));
	const makeDefault = (id: string) => run(id, () => custom.update(connection.id, { defaultModelId: id }), t("settings.harness.models.makeDefaultFailed"));
	const removeModel = (id: string) => run(`remove:${id}`, () => custom.update(connection.id, { manualModels: manualIds.filter((model) => model !== id).map((model) => ({ id: model })) }), t("settings.harness.models.saveModelsFailed"));
	const typed = cleanCustomModelId(draft);
	const canAdd = !pending && typed !== "" && !models.some((model) => model.id === typed);
	// The endpoint's listed models matching what is typed, as buttons rather
	// than a native suggestion list, whose popup takes the Enter that adds
	// the typed ID.
	const needle = typed.toLowerCase();
	const matches = needle ? suggestions.filter((model) => model.id.toLowerCase().includes(needle) && model.id !== typed).slice(0, 8) : [];
	const addModel = async (id: string = typed) => {
		if (pending || id === "" || models.some((model) => model.id === id)) return;
		const added = id;
		const typedAtStart = typed;
		// The whole list is saved, so earlier IDs stay. With no default yet, the first ID added becomes it.
		const saved = await run(`add:${added}`, () => custom.update(connection.id, {
			manualModels: [...manualIds, added].map((id) => ({ id })),
			...(connection.defaultModelId ? {} : { defaultModelId: added }),
		}), t("settings.harness.models.saveModelsFailed"));
		if (!saved) return;
		setDraft((value) => cleanCustomModelId(value) === typedAtStart ? "" : value);
		await check(added);
	};

	return <div className="flex shrink-0 flex-col gap-3" data-cloud-endpoint-models="">
		<div className="flex min-h-7 items-center justify-between gap-3">
			<div className="min-w-0 space-y-0.5">
				<h3 className="text-xs font-medium leading-4 text-settings-muted">{t("settings.harness.endpoint.method")}</h3>
				<p className="truncate text-xs leading-4 text-settings-muted">{t("settings.harness.endpoint.active", { host: endpointHost(connection.baseUrl) })}</p>
			</div>
			{blocked ? null : <Tooltip><TooltipTrigger asChild><Button type="button" size="icon-sm" variant="ghost" aria-label={t("settings.cloudCustomModels.refresh")} disabled={Boolean(pending)}
				onClick={() => void run("refresh", () => custom.refresh(connection.id), t("settings.harness.models.saveModelsFailed"))}>
				{pending === "refresh" ? <LoaderCircle className="animate-spin" aria-hidden="true" /> : <RefreshCw aria-hidden="true" />}
			</Button></TooltipTrigger><TooltipContent>{t("settings.cloudCustomModels.refresh")}</TooltipContent></Tooltip>}
		</div>
		{problem ? <p role={connection.listStatus === "pending" ? "status" : "alert"} className={cn("text-xs leading-4", connection.listStatus === "pending" ? "text-settings-muted" : "text-error")} data-list-status={connection.listStatus}>
			{connection.listError && connection.listStatus !== "pending" ? `${problem}: ${connection.listError}` : problem}
		</p> : null}
		{unlisted ? <p className="text-xs leading-4 text-settings-muted">{t("settings.harness.models.endpointUnlisted")}</p>
			: suggestions.length && !blocked ? <p className="text-xs leading-4 text-settings-muted" data-endpoint-suggestions="">{t("settings.cloudCustomModels.suggestionsHint")}</p>
			: null}
		{error ? <p role="alert" className="text-xs leading-4 text-error">{error}</p> : null}
		{models.length ? <ul className={cn(HARNESS_CARD_CLASS, "settings-thin-scrollbar max-h-80 overflow-y-auto overscroll-contain")} aria-label={t("settings.harness.endpoint.method")}>
			{models.map((model) => {
				const label = agentModelDisplayLabel(agentId, model.displayName || model.id);
				const isDefault = connection.defaultModelId === model.id;
				return <li key={model.id} className={cn(HARNESS_CARD_ROW_CLASS, "shrink-0 gap-4")} data-endpoint-model={model.id}>
					<span className="min-w-0 flex-1">
						<span className="flex flex-wrap items-center gap-2 text-sm leading-5 text-settings-label">
							{label}
							{isDefault ? <span className="rounded-sm bg-(--color-bg-settings-input) px-1.5 py-0.5 text-caption text-settings-muted">{t("settings.harness.models.default")}</span> : null}
						</span>
						{model.check === "ok" ? <span className="mt-1 flex items-center gap-1 text-xs text-success" data-check="ok"><CircleCheck aria-hidden="true" className="size-3" />{t("settings.cloudCustomModels.checkOk")}</span>
							: model.check === "failed" ? <span className="mt-1 flex items-center gap-1 text-xs text-error" data-check="failed"><CircleX aria-hidden="true" className="size-3" />{model.checkError || t("settings.cloudCustomModels.checkFailed")}</span>
							: null}
					</span>
					{blocked ? null : <Button type="button" size="xs" variant="ghost" className="shrink-0" disabled={Boolean(pending)} onClick={() => void check(model.id)}>
						{pending === `check:${model.id}` ? <LoaderCircle className="animate-spin" aria-hidden="true" /> : null}
						{t(pending === `check:${model.id}` ? "settings.cloudCustomModels.checking" : "settings.cloudCustomModels.check")}
					</Button>}
					{isDefault ? null : <Button type="button" size="xs" variant="ghost" className="shrink-0"
						aria-label={t("settings.harness.models.makeDefaultFor", { model: label })}
						disabled={Boolean(pending)} onClick={() => void makeDefault(model.id)}>
						{pending === model.id ? <LoaderCircle className="animate-spin" aria-hidden="true" /> : null}
						{t("settings.harness.models.makeDefault")}
					</Button>}
					{isDefault ? null : <Button type="button" size="xs" variant="destructive-ghost" className="shrink-0"
						aria-label={t("settings.harness.models.removeModelFor", { model: label })}
						disabled={Boolean(pending)} onClick={() => void removeModel(model.id)}>
						{pending === `remove:${model.id}` ? <LoaderCircle className="animate-spin" aria-hidden="true" /> : null}
						{t("settings.harness.models.removeModel")}
					</Button>}
				</li>;
			})}
		</ul> : null}
		{blocked ? null : <form className="flex shrink-0 flex-col gap-1.5" data-endpoint-model-entry=""
			onSubmit={(event) => { event.preventDefault(); void addModel(); }}>
			<label htmlFor={addModelFieldId} className="block text-xs leading-4 text-settings-muted">{t("settings.harness.models.addModelLabel")}</label>
			<div className="flex min-w-0 items-center gap-2">
				<Input id={addModelFieldId} className={`${KEY_FIELD_CLASS} min-w-0 flex-1`} value={draft} disabled={Boolean(pending)}
					autoComplete="off" spellCheck={false} maxLength={200}
					onChange={(event) => setDraft(cleanCustomModelId(event.target.value))} />
				<Button type="submit" variant="secondary" disabled={!canAdd}>
					{pending?.startsWith("add:") ? <LoaderCircle className="animate-spin" aria-hidden="true" /> : null}
					{t("settings.harness.models.addModel")}
				</Button>
			</div>
			{matches.length ? <ul className="flex flex-wrap gap-1.5" aria-label={t("settings.cloudCustomModels.suggestions")} data-endpoint-suggestion-list="">
				{matches.map((model) => <li key={model.id}>
					<Button type="button" size="xs" variant="ghost" disabled={Boolean(pending)} onClick={() => void addModel(model.id)}>
						{model.displayName && model.displayName !== model.id ? `${model.displayName} (${model.id})` : model.id}
					</Button>
				</li>)}
			</ul> : null}
		</form>}
	</div>;
}
