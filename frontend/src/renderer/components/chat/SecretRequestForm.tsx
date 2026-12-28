import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { ExternalLink, KeyRound } from "@/components/app-icons";
import { useSecretSources } from "../../hooks/useSecretAccounts";
import { aoBridge } from "../../lib/bridge";
import { secretRequest, type ConversationActivity } from "../../types/conversation";
import { SECRET_REFERENCE_PLACEHOLDER, SecretInput, SecretSourceMenu } from "../SecretFields";
import { Button } from "../ui/button";
import { Label } from "../ui/label";
import type { InputAction } from "./ElicitationDock";

/** An agent's request_secret card. Nothing typed here is kept as a draft. */
export function SecretRequestForm({ activity, hostId, cloud, submitting, disabled, onResolve }: {
	activity: ConversationActivity;
	hostId?: string;
	cloud?: boolean;
	submitting: boolean;
	disabled: boolean;
	onResolve: (action: InputAction, content?: Record<string, unknown>) => Promise<void>;
}) {
	const { t } = useTranslation();
	const id = useId();
	const card = secretRequest(activity);
	const schema = activity.detail?.schema;
	const fields = Object.entries(schema?.properties ?? {});
	const required = new Set(schema?.required ?? []);
	const single = fields.length === 1;
	const accounts = useSecretSources(hostId, single && !cloud);
	const [accountId, setAccountId] = useState("");
	const [reference, setReference] = useState("");
	const [values, setValues] = useState<Record<string, string>>({});
	const page = card?.url && URL.canParse(card.url) ? new URL(card.url) : undefined;
	const complete = accountId ? reference.trim() !== "" : fields.every(([name]) => !required.has(name) || values[name]?.trim()) && Object.values(values).some((value) => value.trim());

	return (
		<form
			autoComplete="off"
			className="flex min-h-0 flex-1 flex-col"
			onSubmit={(event) => {
				event.preventDefault();
				if (complete && !disabled) void onResolve("accept", accountId ? { onePassword: { accountId, reference: reference.trim() } } : values);
			}}
		>
			<div className="chat-composer-scrollbar flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain px-4 pb-2 pt-3">
				<div className="flex min-w-0 flex-col gap-1">
					<Label className="min-w-0" htmlFor={`${id}-0`}>
						<KeyRound aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />
						<span className="min-w-0 break-words">{activity.detail?.message}</span>
					</Label>
					<p className="whitespace-pre-line break-words text-xs leading-relaxed text-muted-foreground">{card?.reason}</p>
					{page ? (
						<Button type="button" size="none" variant="link" className="w-fit" title={page.href} onClick={() => void aoBridge.app.openExternal(page.href)}>
							{page.host}
							<ExternalLink aria-hidden="true" className="size-icon-xs" />
						</Button>
					) : null}
				</div>
				{fields.map(([name, property], index) => (
					<div key={name} className="grid gap-1.5">
						{single && property.title === activity.detail?.message ? null : (
							<label className="text-xs text-muted-foreground" htmlFor={`${id}-${index}`}>
								{required.has(name) ? String(property.title) : t("secret.optional", { label: String(property.title) })}
							</label>
						)}
						<div className="flex min-w-0 flex-wrap items-center gap-2">
							{accounts.length > 0 ? <SecretSourceMenu value={accountId} sources={accounts} onChange={setAccountId} disabled={disabled} /> : null}
							<SecretInput
								key={accountId}
								id={`${id}-${index}`}
								aria-describedby={`${id}-privacy`}
								disabled={disabled}
								masked={!accountId && property.writeOnly === true}
								placeholder={accountId ? SECRET_REFERENCE_PLACEHOLDER : String(property.description ?? t("secret.paste"))}
								value={accountId ? reference : values[name] ?? ""}
								onChange={(event) => {
									const { value } = event.target;
									if (accountId) setReference(value);
									else setValues((current) => ({ ...current, [name]: value }));
								}}
							/>
						</div>
					</div>
				))}
				<p id={`${id}-privacy`} className="text-caption leading-snug text-muted-foreground">{t(single ? "secret.privacy" : "secret.privacyMany")}</p>
			</div>
			<div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5 px-4 pb-3 pt-1.5">
				<Button type="button" size="sm" shape="pill" variant="quiet" disabled={disabled} onClick={() => void onResolve("decline")}>{t("chat.connectorProposal.decline")}</Button>
				<Button type="submit" size="sm" shape="pill" variant="primary" disabled={disabled || !complete} loading={submitting} loadingLabel={t("settings.agentAccounts.saving")}>{t("secret.save")}</Button>
			</div>
		</form>
	);
}

/** How a request_secret card ended. The value was never in the chat. */
export function SecretRequestHistory({ activity }: { activity: ConversationActivity }) {
	const { t } = useTranslation();
	const action = activity.status === "resolved" ? activity.inputResponse?.action : undefined;
	return (
		<p className="flex min-w-0 items-center gap-2 text-xs leading-relaxed text-muted-foreground">
			<KeyRound aria-hidden="true" className="size-icon-sm shrink-0" />
			<span className="min-w-0 break-words">
				{activity.detail?.message} · {t(action === "accept" ? "secret.saved" : action === "decline" ? "secret.declined" : "secret.ended")}
			</span>
		</p>
	);
}
