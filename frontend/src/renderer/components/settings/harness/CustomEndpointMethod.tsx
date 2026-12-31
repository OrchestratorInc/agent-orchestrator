import { ChevronDown, Globe, LoaderCircle } from "@/components/app-icons";
import { useEffect, useEffectEvent, useId, useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { clearAgentEndpoint, setAgentEndpoint, type AgentEndpointStatus, type SetAgentEndpointRequest } from "../../../hooks/useAgentEndpoint";
import { Button } from "../../ui/button";
import { Checkbox } from "../../ui/checkbox";
import { Input } from "../../ui/input";
import { Pressable } from "../../ui/pressable";
import { KEY_FIELD_CLASS, KeyWarning } from "../providerKeyUi";

/** Hostname for compact summaries; falls back to the raw value. */
export function endpointHost(baseUrl: string | undefined): string {
	if (!baseUrl) return "";
	try {
		return new URL(baseUrl).host;
	} catch {
		return baseUrl;
	}
}

/** The scheme, host and port a key is sent to, or the trimmed value when it
 * is not a URL yet. */
export function endpointOrigin(baseUrl: string | undefined): string {
	const value = baseUrl?.trim() ?? "";
	try {
		return new URL(value).origin;
	} catch {
		return value;
	}
}

/** Whether agentId has a saved custom endpoint, usable or not. */
export function endpointSaved(endpoint: AgentEndpointStatus | undefined): boolean {
	return Boolean(endpoint && (endpoint.configured || endpoint.error));
}

export function endpointProblem(endpoint: AgentEndpointStatus) {
	if (endpoint.errorReason === "protected-cleanup") return "settings.harness.endpoint.cleanup";
	if (endpoint.errorReason === "memory-key-missing") return "settings.harness.endpoint.reenter";
	if (endpoint.errorReason === "protected-store") return "settings.harness.endpoint.unlock";
	if (endpoint.errorReason === "migration-required") return "settings.harness.endpoint.migrate";
	if (endpoint.errorReason) return "settings.harness.endpoint.unusableSummary";
	if (endpoint.keyStorage === "legacy") return "settings.harness.endpoint.migrate";
	if (endpoint.keyStorage === "memory") return "settings.harness.endpoint.reenter";
	if (endpoint.keyStorage === "protected" && endpoint.configured && !endpoint.hasApiKey) return "settings.harness.endpoint.unlock";
	return "settings.harness.endpoint.unusableSummary";
}

/** One sign-in option beside the API keys: the harness sends its requests to
 * the user's own base URL and key. It expands in place like a key row; the
 * saved key is never shown, and leaving the key field empty keeps it. How the
 * key is sent (Bearer or x-api-key) is not asked: the daemon tries each with
 * the endpoint on save and keeps the one it accepts. The model is not asked
 * either: the endpoint's models appear in the Models section, where one can be
 * made the default; until then the first model the endpoint lists is used.
 * AO Cloud passes onSave and onRemove to keep the endpoint in the control
 * plane instead of the daemon; the row is otherwise the same. */
export function CustomEndpointMethod({ agentId, endpoint, hostId, open, disabled, onToggle, onChanged, onRefresh, onSave, onRemove, storageNote, keyOptional = false }: {
	agentId: string;
	endpoint: AgentEndpointStatus;
	hostId?: string;
	open: boolean;
	disabled?: boolean;
	onToggle: () => void;
	onChanged: () => void | Promise<void>;
	onRefresh?: () => Promise<void>;
	/** Saves somewhere other than the daemon (AO Cloud). An omitted apiKey keeps the saved key. */
	onSave?: (body: SetAgentEndpointRequest) => Promise<unknown>;
	onRemove?: () => Promise<unknown>;
	/** Where the key is kept, when not in the daemon's data folder. */
	storageNote?: string;
	/** The endpoint may run without a key (AO Cloud takes a keyless endpoint).
	 * Only while none is saved: a saved key is kept, or entered again for a
	 * new host, as without this. */
	keyOptional?: boolean;
}) {
	const { t } = useTranslation();
	const id = useId();
	const rowRef = useRef<HTMLDivElement>(null);
	const [pending, setPending] = useState<"save" | "remove" | "refresh" | null>(null);
	const [baseUrl, setBaseUrl] = useState("");
	const [memoryOnly, setMemoryOnly] = useState(endpoint.keyStorage === "memory");
	const [apiKey, setApiKey] = useState("");
	const [error, setError] = useState("");
	const busy = pending !== null;
	const locked = busy || Boolean(disabled);
	const unusable = Boolean(endpoint.error);
	const saved = endpointSaved(endpoint);

	// Each opening starts from the saved, display-safe status. The key field
	// always starts empty: the daemon never returns the stored key.
	const startEditing = useEffectEvent(() => {
		setBaseUrl(endpoint.baseUrl ?? "");
		setMemoryOnly(endpoint.keyStorage === "memory");
		setError("");
		rowRef.current?.querySelector("input")?.focus({ preventScroll: true });
	});
	useEffect(() => {
		setApiKey("");
		if (open) startEditing();
	}, [open, agentId, hostId]);

	// The saved key belongs to the saved host: moving to another scheme, host or
	// port needs the key entered again, so it is never sent anywhere else.
	const newHost = Boolean(endpoint.baseUrl) && baseUrl.trim() !== "" && endpointOrigin(baseUrl) !== endpointOrigin(endpoint.baseUrl);
	const pendingCleanup = endpoint.errorReason === "protected-cleanup";
	const keepsKey = endpoint.hasApiKey && (!unusable || endpoint.keyStorage === "legacy") && !newHost;
	const canSave = baseUrl.trim() !== "" && (keepsKey || apiKey.trim() !== "" || (keyOptional && !endpoint.hasApiKey)) && !locked;

	const refresh = async () => {
		setPending("refresh");
		try {
			await onRefresh?.();
		} catch {
			setError((current) => current || t("settings.harness.health.checkFailed"));
		} finally {
			setPending(null);
		}
	};

	const save = async () => {
		if (!canSave) return;
		setError("");
		const body: SetAgentEndpointRequest = { baseUrl: baseUrl.trim() };
		if (!onSave) body.keyStorage = memoryOnly ? "memory" : "protected";
		if (apiKey.trim()) body.apiKey = apiKey.trim();
		setPending("save");
		try {
			await (onSave ? onSave(body) : setAgentEndpoint(agentId, body, hostId));
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : t("settings.harness.endpoint.saveFailed"));
			await refresh();
			return;
		}
		setPending(null);
		setApiKey("");
		await onChanged();
	};

	const remove = async () => {
		setError("");
		setPending("remove");
		try {
			await (onRemove ? onRemove() : clearAgentEndpoint(agentId, hostId));
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : t("settings.harness.endpoint.removeFailed"));
			await refresh();
			return;
		}
		setPending(null);
		await onChanged();
	};

	// The row sits inside the sign-in panel's form: Enter saves this endpoint,
	// never the panel's selected method, and Escape collapses the row.
	const onFieldKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.key === "Escape") {
			event.stopPropagation();
			onToggle();
		} else if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
			event.preventDefault();
			void save();
		}
	};

	const label = t("settings.harness.endpoint.method");
	const trailing = unusable ? t("settings.harness.endpoint.unusable")
		: endpoint.configured ? t("settings.harness.endpoint.active", { host: endpointHost(endpoint.baseUrl) })
		: t("settings.harness.endpoint.notSet");
	const fieldLabelClass = "block text-xs leading-4 text-settings-muted";

	return <div data-custom-endpoint-method="">
		<Pressable aria-label={label} aria-expanded={open} aria-describedby={id + "-status"} data-login-method="" disabled={locked} onClick={onToggle} className="group/method relative flex min-h-9 w-full items-center gap-2.5 px-3 py-2 transition-colors hover:bg-(--color-interactive-hover) aria-expanded:hover:bg-transparent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-60">
			<Globe className="size-icon-sm shrink-0 text-settings-muted group-aria-expanded/method:text-settings-label" aria-hidden="true" />
			<span className="min-w-0 flex-1 truncate text-control leading-5 text-settings-label">{label}</span>
			<span id={id + "-status"} className={unusable ? "shrink-0 truncate text-xs leading-4 text-error" : "shrink-0 truncate text-xs leading-4 text-settings-muted"}>{trailing}</span>
			{busy ? <LoaderCircle className="size-icon-sm shrink-0 animate-spin text-settings-muted" aria-hidden="true" />
				: <ChevronDown className="size-icon-sm shrink-0 text-settings-muted transition-transform group-aria-expanded/method:rotate-180" aria-hidden="true" />}
		</Pressable>
		{open ? <div ref={rowRef} className="grid scroll-mb-4 grid-cols-[5.5rem_minmax(0,1fr)] items-center gap-x-3 gap-y-2.5 pt-0.5 pr-3 pb-3.5 pl-9" onKeyDown={onFieldKeyDown}>
			{unusable ? <div className="col-start-2 flex items-center justify-between gap-2">
				<KeyWarning>{t(endpointProblem(endpoint))}</KeyWarning>
				{onRefresh && (pendingCleanup || endpoint.errorReason === "protected-store") ? <Button type="button" size="sm" variant="ghost" disabled={locked} onClick={() => void refresh()}>
					{t("settings.harness.retry")}
				</Button> : null}
			</div> : null}
			<label htmlFor={id + "-url"} className={fieldLabelClass}>{t("settings.harness.endpoint.baseUrl")}</label>
			<Input id={id + "-url"} className={`${KEY_FIELD_CLASS} placeholder:font-sans`} type="url" inputMode="url" value={baseUrl} disabled={locked} autoComplete="off" spellCheck={false} maxLength={2048} placeholder={t("settings.harness.endpoint.baseUrlPlaceholder")} onChange={(event) => { setBaseUrl(event.target.value); setError(""); }} />
			<label htmlFor={id + "-key"} className={fieldLabelClass}>{t("settings.harness.endpoint.apiKey")}</label>
			<div className="flex min-w-0 items-center gap-2">
				<Input id={id + "-key"} className={`${KEY_FIELD_CLASS} min-w-0 flex-1`} type="password" value={apiKey} disabled={locked} autoComplete="off" spellCheck={false} maxLength={16384} aria-invalid={error ? true : undefined} placeholder={keepsKey ? t("settings.harness.endpoint.apiKeyKeep") : endpoint.hasApiKey && newHost ? t("settings.harness.endpoint.apiKeyNewHost") : t("settings.harness.endpoint.apiKeyPlaceholder")} onChange={(event) => { setApiKey(event.target.value); setError(""); }} />
				<Button loading={pending === "save"} loadingLabel={t("settings.agentAccounts.saving")} type="button" disabled={!canSave} onClick={() => void save()}>
					{t("settings.harness.endpoint.save")}
				</Button>
			</div>
			{error ? <p role="alert" className="col-start-2 text-xs leading-4 text-error">{error}</p> : null}
			{!onSave ? <div className="col-start-2 space-y-1">
				<div className="flex items-center gap-2">
					<Checkbox id={id + "-memory"} checked={memoryOnly} disabled={locked} aria-describedby={pendingCleanup ? undefined : id + "-storage"} onCheckedChange={(checked) => { setMemoryOnly(checked === true); setError(""); }} />
					<label htmlFor={id + "-memory"} className="text-xs leading-4 text-foreground">{t("settings.harness.endpoint.memoryOnly")}</label>
				</div>
				{!pendingCleanup ? <p id={id + "-storage"} className="text-xs leading-4 text-muted-foreground">{memoryOnly
					? t("settings.harness.endpoint.memoryNote")
					: t("settings.harness.endpoint.protectedNote")}</p> : null}
			</div> : <p className="col-start-2 text-xs leading-4 text-settings-muted">{storageNote}</p>}
			{saved ? <div className="col-start-2 flex justify-end">
				<Button loading={pending === "remove"} loadingLabel={t("settings.agentAccounts.removing")} type="button" size="sm" variant="destructive-ghost" disabled={locked} onClick={() => void remove()}>
					{t("settings.harness.endpoint.remove")}
				</Button>
			</div> : null}
		</div> : null}
	</div>;
}
