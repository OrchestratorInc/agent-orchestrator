import { CircleCheck, CircleX, LoaderCircle, Plus, RefreshCw, Trash2 } from "@/components/app-icons";
import { useId, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { cleanCustomModelId, customConnectionModels, useCloudCustomModels } from "../../../hooks/useCloudCustomModels";
import type { CloudCpCustomModelConnection, CloudCpCustomModelProtocol } from "../../../lib/cloud-cp";
import { ConfirmDialog } from "../../ConfirmDialog";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../ui/tooltip";
import { HarnessDetailGroup } from "./harness-ui";

type Hook = ReturnType<typeof useCloudCustomModels>;

const errorText = (cause: unknown, fallback: string) => cause instanceof Error && cause.message ? cause.message : fallback;

/** The user's custom model endpoints in this Cloud organization: each one's
 * models, the model IDs added by hand, its default model, and a check that
 * the endpoint runs a model. An endpoint that lists no models (an Anthropic
 * gateway with no /v1/models, such as Kimi's) offers the IDs added here. */
export function CloudCustomModelsPanel({ orgId }: { orgId: string }) {
	const { t } = useTranslation();
	const custom = useCloudCustomModels(orgId);
	const [adding, setAdding] = useState(false);
	const connections = custom.data?.connections ?? [];
	return <HarnessDetailGroup
		title={t("settings.cloudCustomModels.title")}
		action={<Tooltip><TooltipTrigger asChild><Button type="button" size="icon-sm" variant="secondary" aria-label={t("settings.cloudCustomModels.add")} disabled={adding} onClick={() => setAdding(true)}><Plus aria-hidden="true" /></Button></TooltipTrigger><TooltipContent>{t("settings.cloudCustomModels.add")}</TooltipContent></Tooltip>}
	>
		<p className="px-3 py-2.5 text-xs text-muted-foreground">{t("settings.cloudCustomModels.hint")}</p>
		{adding ? <NewConnectionForm custom={custom} onDone={() => setAdding(false)} /> : null}
		{custom.isError ? <p role="alert" className="px-3 py-2.5 text-xs text-error">{errorText(custom.error, t("settings.cloudCustomModels.saveFailed"))}</p> : null}
		{custom.isSuccess && connections.length === 0 && !adding ? <p className="px-3 py-2.5 text-xs text-muted-foreground">{t("settings.cloudCustomModels.empty")}</p> : null}
		{connections.map((connection) => <ConnectionCard key={connection.id} connection={connection} custom={custom} />)}
	</HarnessDetailGroup>;
}

function NewConnectionForm({ custom, onDone }: { custom: Hook; onDone: () => void }) {
	const { t } = useTranslation();
	const id = useId();
	const [name, setName] = useState("");
	const [baseUrl, setBaseUrl] = useState("");
	const [protocol, setProtocol] = useState<CloudCpCustomModelProtocol>("anthropic");
	const [apiKey, setApiKey] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const submit = async (event: FormEvent) => {
		event.preventDefault();
		if (busy || !name.trim() || !baseUrl.trim()) return;
		setBusy(true);
		setError("");
		try {
			await custom.create({ name: name.trim(), baseUrl: baseUrl.trim(), protocol, authStyle: "auto", ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}) });
			onDone();
		} catch (cause) {
			setError(errorText(cause, t("settings.cloudCustomModels.saveFailed")));
		} finally {
			setBusy(false);
		}
	};
	const protocols: { value: CloudCpCustomModelProtocol; label: string }[] = [
		{ value: "anthropic", label: t("settings.cloudCustomModels.protocolAnthropic") },
		{ value: "openai", label: t("settings.cloudCustomModels.protocolOpenai") },
	];
	return <form className="flex flex-col gap-2 px-3 py-2.5" data-custom-model-new="" onSubmit={(event) => void submit(event)}>
		<label className="flex flex-col gap-1 text-xs text-muted-foreground" htmlFor={`${id}-name`}>{t("settings.cloudCustomModels.name")}
			<Input id={`${id}-name`} value={name} placeholder={t("settings.cloudCustomModels.namePlaceholder")} onChange={(event) => setName(event.target.value)} />
		</label>
		<label className="flex flex-col gap-1 text-xs text-muted-foreground" htmlFor={`${id}-url`}>{t("settings.cloudCustomModels.baseUrl")}
			<Input id={`${id}-url`} type="url" inputMode="url" value={baseUrl} placeholder={t("settings.cloudCustomModels.baseUrlPlaceholder")} onChange={(event) => setBaseUrl(event.target.value)} />
		</label>
		<div className="flex flex-col gap-1 text-xs text-muted-foreground">
			<span id={`${id}-protocol`}>{t("settings.cloudCustomModels.protocol")}</span>
			<div role="radiogroup" aria-labelledby={`${id}-protocol`} className="flex flex-wrap gap-1.5">
				{protocols.map((option) => <Button key={option.value} type="button" size="sm" role="radio" aria-checked={protocol === option.value}
					variant={protocol === option.value ? "secondary" : "ghost"} onClick={() => setProtocol(option.value)}>{option.label}</Button>)}
			</div>
		</div>
		<label className="flex flex-col gap-1 text-xs text-muted-foreground" htmlFor={`${id}-key`}>{t("settings.cloudCustomModels.apiKey")}
			<Input id={`${id}-key`} type="password" autoComplete="off" value={apiKey} placeholder={t("settings.cloudCustomModels.apiKeyPlaceholder")} onChange={(event) => setApiKey(event.target.value)} />
		</label>
		{error ? <p role="alert" className="text-xs text-error">{error}</p> : null}
		<div className="flex justify-end gap-2">
			<Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onDone}>{t("settings.cloudCustomModels.cancel")}</Button>
			<Button type="submit" size="sm" disabled={busy || !name.trim() || !baseUrl.trim()}>{t(busy ? "settings.cloudCustomModels.saving" : "settings.cloudCustomModels.save")}</Button>
		</div>
	</form>;
}

function ConnectionCard({ connection, custom }: { connection: CloudCpCustomModelConnection; custom: Hook }) {
	const { t } = useTranslation();
	const addFieldId = useId();
	// One change at a time: "refresh", "remove", "default:<id>", "drop:<id>", "add:<id>" or "check:<id>".
	const [busy, setBusy] = useState<string | null>(null);
	const [error, setError] = useState("");
	const [removing, setRemoving] = useState(false);
	const [draft, setDraft] = useState("");
	const models = customConnectionModels(connection);
	const manualIds = connection.manualModels.map((model) => model.id);
	const blocked = connection.listStatus === "blocked";
	const unlisted = !blocked && connection.listStatus !== "pending" && connection.models.length === 0;
	const statusLabel: Record<CloudCpCustomModelConnection["listStatus"], string> = {
		pending: t("settings.cloudCustomModels.status.pending"),
		ok: t("settings.cloudCustomModels.status.ok", { count: connection.models.length }),
		unsupported: t("settings.cloudCustomModels.status.unsupported"),
		auth_failed: t("settings.cloudCustomModels.status.authFailed"),
		unreachable: t("settings.cloudCustomModels.status.unreachable"),
		blocked: t("settings.cloudCustomModels.status.blocked"),
		invalid_response: t("settings.cloudCustomModels.status.invalidResponse"),
	};
	const run = async (key: string, action: () => Promise<unknown>): Promise<boolean> => {
		if (busy) return false;
		setBusy(key);
		setError("");
		try {
			await action();
			return true;
		} catch (cause) {
			setError(errorText(cause, t("settings.cloudCustomModels.saveFailed")));
			return false;
		} finally {
			setBusy(null);
		}
	};
	const check = (modelId: string) => run(`check:${modelId}`, () => custom.verify(connection.id, modelId));
	const typed = cleanCustomModelId(draft);
	const canAdd = !busy && !blocked && typed !== "" && !models.some((model) => model.id === typed);
	const addModel = async (event: FormEvent) => {
		event.preventDefault();
		if (!canAdd) return;
		const added = typed;
		// The whole list is saved, so earlier IDs stay. With no default yet, the first ID added becomes it.
		const saved = await run(`add:${added}`, () => custom.update(connection.id, {
			manualModels: [...manualIds, added].map((id) => ({ id })),
			...(connection.defaultModelId ? {} : { defaultModelId: added }),
		}));
		if (!saved) return;
		setDraft((value) => cleanCustomModelId(value) === added ? "" : value);
		// Then ask the endpoint whether it runs the model, so a mistyped ID shows at once.
		await check(added);
	};
	return <div className="flex flex-col gap-2 px-3 py-2.5" data-custom-model-connection={connection.id}>
		<div className="flex items-start justify-between gap-3">
			<div className="min-w-0">
				<p className="truncate text-sm font-medium text-foreground">{connection.name}</p>
				<p className="mt-0.5 truncate text-xs text-muted-foreground">{connection.baseUrl}</p>
				<p className="mt-0.5 text-xs text-muted-foreground" data-list-status={connection.listStatus}>{statusLabel[connection.listStatus]}</p>
			</div>
			<div className="flex shrink-0 items-center gap-1">
				<Tooltip><TooltipTrigger asChild><Button type="button" size="icon-sm" variant="ghost" aria-label={t("settings.cloudCustomModels.refresh")} disabled={busy !== null || blocked} onClick={() => void run("refresh", () => custom.refresh(connection.id))}>
					{busy === "refresh" ? <LoaderCircle aria-hidden="true" className="animate-spin" /> : <RefreshCw aria-hidden="true" />}
				</Button></TooltipTrigger><TooltipContent>{t("settings.cloudCustomModels.refresh")}</TooltipContent></Tooltip>
				<Tooltip><TooltipTrigger asChild><Button type="button" size="icon-sm" variant="destructive-ghost" aria-label={t("settings.cloudCustomModels.remove")} disabled={busy !== null} onClick={() => { setError(""); setRemoving(true); }}><Trash2 aria-hidden="true" /></Button></TooltipTrigger><TooltipContent>{t("settings.cloudCustomModels.remove")}</TooltipContent></Tooltip>
			</div>
		</div>
		{connection.listError && connection.listStatus !== "ok" ? <p className="text-xs text-warning">{connection.listError}</p> : null}
		{unlisted ? <p className="text-xs text-muted-foreground">{t("settings.cloudCustomModels.unlisted")}</p> : null}
		{error ? <p role="alert" className="text-xs text-error">{error}</p> : null}
		{models.length ? <ul className="flex flex-col divide-y divide-border rounded-md border border-border" aria-label={t("settings.cloudCustomModels.models")}>
			{models.map((model) => {
				const isDefault = connection.defaultModelId === model.id;
				const checking = busy === `check:${model.id}`;
				return <li key={model.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-2.5 py-2" data-custom-model={model.id}>
					<span className="min-w-0 flex-1">
						<span className="block truncate text-sm text-foreground">{model.id}</span>
						<span className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
							{model.manual ? <span>{t("settings.cloudCustomModels.added")}</span> : null}
							{model.check === "ok" ? <span className="inline-flex items-center gap-1 text-success" data-check="ok"><CircleCheck aria-hidden="true" className="size-3" />{t("settings.cloudCustomModels.checkOk")}</span> : null}
							{model.check === "failed" ? <span className="inline-flex items-center gap-1 text-error" data-check="failed"><CircleX aria-hidden="true" className="size-3" />{model.checkError || t("settings.cloudCustomModels.checkFailed")}</span> : null}
						</span>
					</span>
					<span className="flex shrink-0 items-center gap-1">
						{blocked ? null : <Button type="button" size="sm" variant="ghost" disabled={busy !== null} onClick={() => void check(model.id)}>{t(checking ? "settings.cloudCustomModels.checking" : "settings.cloudCustomModels.check")}</Button>}
						{isDefault
							? <span className="px-2 text-xs text-muted-foreground">{t("settings.cloudCustomModels.default")}</span>
							: <Button type="button" size="sm" variant="ghost" disabled={busy !== null} onClick={() => void run(`default:${model.id}`, () => custom.update(connection.id, { defaultModelId: model.id }))}>{t("settings.cloudCustomModels.makeDefault")}</Button>}
						{model.manual && !isDefault ? <Tooltip><TooltipTrigger asChild><Button type="button" size="icon-sm" variant="destructive-ghost" aria-label={t("settings.cloudCustomModels.removeModel", { model: model.id })} disabled={busy !== null}
							onClick={() => void run(`drop:${model.id}`, () => custom.update(connection.id, { manualModels: manualIds.filter((id) => id !== model.id).map((id) => ({ id })) }))}><Trash2 aria-hidden="true" /></Button></TooltipTrigger><TooltipContent>{t("settings.cloudCustomModels.removeModel", { model: model.id })}</TooltipContent></Tooltip> : null}
					</span>
				</li>;
			})}
		</ul> : null}
		{blocked ? null : <form className="flex items-end gap-2" data-custom-model-add="" onSubmit={(event) => void addModel(event)}>
			<label className="flex min-w-0 flex-1 flex-col gap-1 text-xs text-muted-foreground" htmlFor={addFieldId}>{t("settings.cloudCustomModels.addModel")}
				<Input id={addFieldId} value={draft} placeholder={t("settings.cloudCustomModels.addModelPlaceholder")} autoComplete="off" spellCheck={false}
					onChange={(event) => setDraft(cleanCustomModelId(event.target.value))} />
			</label>
			<Button type="submit" size="sm" variant="secondary" disabled={!canAdd}>{busy?.startsWith("add:") ? t("settings.cloudCustomModels.saving") : t("settings.cloudCustomModels.addModelButton")}</Button>
		</form>}
		{removing ? <ConfirmDialog open destructive
			title={t("settings.cloudCustomModels.remove")}
			description={t("settings.cloudCustomModels.removeDescription", { name: connection.name })}
			confirmLabel={t(busy === "remove" ? "settings.cloudCustomModels.removing" : "settings.cloudCustomModels.remove")}
			busy={busy === "remove"}
			error={error || undefined}
			onConfirm={() => void run("remove", async () => { await custom.remove(connection.id); setRemoving(false); })}
			onOpenChange={(open) => { if (!open) setRemoving(false); }}
		/> : null}
	</div>;
}
