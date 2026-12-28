import { Plus, RefreshCw, Trash2 } from "@/components/app-icons";
import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { accountLetters, type AccountColor } from "../../../lib/account-identity";
import { AccountBadge } from "../../AccountBadge";
import { ConfirmDialog } from "../../ConfirmDialog";
import { LiveStatus } from "../../LiveStatus";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../ui/tooltip";
import { AccountEditDialog } from "../AccountEditDialog";
import { takenAccountColors } from "../AccountColorPicker";
import { HarnessDetailGroup } from "./harness-ui";

type Identity = {
	id: string;
	provider: string;
	name?: string;
	email?: string;
	color?: AccountColor;
	kind?: string;
	device?: boolean;
};

export function accountBadges<T extends Identity>(accounts: T[], provider: string, label: (account: T) => string) {
	const letters = accountLetters(accounts);
	return {
		letters,
		takenBy: (id?: string) => takenAccountColors(accounts, { id, provider }, (account) => `${letters.get(account.id) ?? ""} · ${label(account)}`),
	};
}

export function useAccountOperation(onError?: (error: unknown) => string, onClear?: () => void) {
	// Terminal exit can start verification during a refresh. Track each call
	// independently so either can settle first without unlocking the rows.
	const [pending, setPending] = useState<{ key: string }[]>([]);
	const isPending = (key: string) => pending.some((call) => call.key === key);
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");
	useEffect(() => {
		if (!notice) return;
		const timeout = setTimeout(() => setNotice(""), 10_000);
		return () => clearTimeout(timeout);
	}, [notice]);
	const clear = () => {
		onClear?.();
		setError("");
		setNotice("");
	};
	const run = async (key: string, action: () => Promise<unknown>) => {
		const call = { key };
		setPending((calls) => [...calls, call]);
		clear();
		try {
			const result = await action();
			if (key === "refresh" && typeof result === "string") setNotice(result);
		} catch (err) {
			setError(onError ? onError(err) : err instanceof Error ? err.message : String(err));
		} finally {
			setPending((calls) => calls.filter((item) => item !== call));
		}
	};
	return { busy: pending.length > 0, isPending, run, error, setError, clear, notice };
}

type AccountRow = {
	account: Identity;
	label: string;
	badge?: string | null;
	meta: (string | null | undefined)[];
	tokens?: number;
	isDefault: boolean;
	usable: boolean;
	signIn?: { disabled?: boolean; start?: () => void };
	extraActions?: ReactNode;
	details?: ReactNode;
	canColor?: boolean;
};

type AccountActions = {
	update: (id: string, change: { name: string; color?: AccountColor | "" }) => Promise<unknown>;
	makeDefault: (id: string) => Promise<unknown>;
	remove: (id: string) => Promise<unknown>;
};

export function HarnessAccounts({ harness, cloud = false, rows, badges, actions, operation, loading, readError, loginOpen, adding, addBlocked, onAdd, refresh, children, panels = [], footer }: {
	harness: string;
	cloud?: boolean;
	rows: AccountRow[];
	badges: ReturnType<typeof accountBadges>;
	actions: AccountActions;
	operation: ReturnType<typeof useAccountOperation>;
	loading: boolean;
	readError?: Error | null;
	loginOpen: boolean;
	adding: boolean;
	addBlocked?: boolean;
	onAdd?: () => void;
	refresh: () => Promise<unknown>;
	children?: ReactNode;
	panels?: { id?: string; node: ReactNode }[];
	footer?: ReactNode;
}) {
	const { t, i18n } = useTranslation();
	const [editing, setEditing] = useState<AccountRow | null>(null);
	const [removing, setRemoving] = useState<AccountRow | null>(null);
	const { busy, isPending, error, notice, clear, run } = operation;
	const refreshing = isPending("refresh");
	const disabled = busy || (cloud && loginOpen);
	const loadingLabel = loading ? t("settings.agentAccounts.loading") : "";
	const refreshLabel = t(cloud ? "usage.refresh" : "settings.agentAccounts.refresh");
	const under = (id?: string) => panels.filter((item) => item.id === id).map((item) => item.node);
	const number = new Intl.NumberFormat(i18n.language, { notation: "compact", maximumFractionDigits: 1 });
	return <>
		{loadingLabel && !refreshing && !notice ? <LiveStatus text={loadingLabel} /> : null}
		<HarnessDetailGroup title={t("settings.codexAccounts.title")} action={<div className="flex items-center gap-1">
			<Tooltip><TooltipTrigger asChild><Button loading={refreshing} type="button" size="icon-sm" variant="ghost" aria-label={refreshLabel} disabled={disabled} onClick={() => void run("refresh", refresh)}><RefreshCw aria-hidden="true" /></Button></TooltipTrigger><TooltipContent>{refreshLabel}</TooltipContent></Tooltip>
			{onAdd ? <Tooltip><TooltipTrigger asChild><Button type="button" size="icon-sm" variant="secondary" aria-label={t("settings.codexAccounts.add")} aria-expanded={adding} data-terminal-focus-handoff="true" disabled={disabled || loginOpen || addBlocked} onClick={() => { clear(); onAdd(); }}><Plus aria-hidden="true" /></Button></TooltipTrigger><TooltipContent>{t("settings.codexAccounts.add")}</TooltipContent></Tooltip> : null}
		</div>}>
			<div aria-live="polite" aria-atomic="true" role={notice || refreshing ? "status" : undefined} className={notice || refreshing ? "px-3 py-2 text-xs text-muted-foreground" : "sr-only"}>{refreshing ? t("settings.codexPlugins.refreshing") : notice}</div>
			{children}
			{readError ? <p role="alert" className="px-3 py-2.5 text-xs text-error">{readError.message}</p> : null}
			{loadingLabel ? <p aria-hidden="true" className="px-3 py-2.5 text-xs text-muted-foreground">{loadingLabel}</p> : null}
			{[...under(), ...rows.flatMap((row) => {
				const { account, label, badge, signIn, tokens } = row;
				const { id } = account;
				const meta = [...row.meta, tokens != null ? t("settings.agentAccounts.aoUsage", { tokens: number.format(tokens) }) : null].filter(Boolean).join(" · ");
				return [<div key={id} className="px-3 py-2.5" data-agent-account={id} role="group" aria-label={rows.length > 1 ? `${badges.letters.get(id)} · ${label}` : label}>
					<div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
						<div className="min-w-0 flex-auto">
							<p className="flex min-w-0 items-center gap-1.5 text-sm font-medium text-foreground">
								{rows.length > 1 ? <AccountBadge provider={harness} accountProvider={account.provider} name={account.name} email={account.email} color={account.color} letters={badges.letters.get(id)} /> : null}
								<span className="min-w-0 wrap-anywhere">{label}</span>
								{badge ? <Badge>{badge}</Badge> : null}
							</p>
							{meta ? <p className="mt-0.5 wrap-anywhere text-xs text-muted-foreground">{meta}</p> : null}
						</div>
						<div className="flex flex-wrap items-center gap-x-2 gap-y-1">
							{signIn ? <Button type="button" size="sm" variant="ghost" data-terminal-focus-handoff="true" disabled={disabled || signIn.disabled || !signIn.start} onClick={() => { clear(); signIn.start?.(); }}>{t("settings.agentAccounts.signInAgain")}</Button> : null}
							{row.isDefault ? <span className="text-xs text-muted-foreground">{t("settings.agentAccounts.default")}</span>
								: row.usable ? <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={() => void run(`default:${id}`, () => actions.makeDefault(id))}>{t("settings.agentAccounts.makeDefault")}</Button> : null}
							<Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={() => { clear(); setEditing(row); }}>{t("settings.agentAccounts.edit")}</Button>
							{row.extraActions}
							{!account.device ? <Tooltip><TooltipTrigger asChild><Button type="button" size="icon-sm" variant="destructive-ghost" aria-label={t("settings.agentAccounts.remove")} disabled={disabled} onClick={() => { clear(); setRemoving(row); }}><Trash2 aria-hidden="true" /></Button></TooltipTrigger><TooltipContent>{t("settings.agentAccounts.remove")}</TooltipContent></Tooltip> : null}
						</div>
					</div>
					{row.details}
				</div>, ...under(id)];
			})]}
			{footer}
		</HarnessDetailGroup>
		{editing ? <AccountEditDialog account={editing.account} label={editing.label}
			takenColors={editing.canColor === false ? undefined : badges.takenBy(editing.account.id)}
			onSave={(change) => actions.update(editing.account.id, change)} onClose={() => setEditing(null)} /> : null}
		{removing ? <ConfirmDialog open destructive
			title={t("settings.agentAccounts.remove")}
			description={t(cloud ? "settings.agentAccounts.cloudRemoveDescription" : removing.account.kind === "api_key" ? "settings.agentAccounts.removeApiKeyDescription" : "settings.agentAccounts.removeDescription", { email: removing.label })}
			busyLabel={t("settings.agentAccounts.removing")}
			confirmLabel={t("settings.agentAccounts.remove")}
			busy={isPending(`remove:${removing.account.id}`)}
			error={error || undefined}
			onConfirm={() => void run(`remove:${removing.account.id}`, async () => { await actions.remove(removing.account.id); setRemoving(null); })}
			onOpenChange={(open) => { if (!open) setRemoving(null); }}
		/> : null}
	</>;
}
