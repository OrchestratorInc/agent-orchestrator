import { useNavigate } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { ChevronsUpDown, LoaderCircle } from "@/components/app-icons";
import { agentAccountProviderFor, useAgentAccounts } from "../hooks/useAgentAccounts";
import { useNow } from "../hooks/useNow";
import { observationLabel, type LimitObservation } from "../lib/limit-observation";
import { limitWindowState, staleReading } from "../lib/usage-limits";
import { formatRelativeTime } from "../lib/usage-format";
import { LOCAL_HOST } from "../lib/hosts";
import { useUiStore } from "../stores/ui-store";
import type { WorkspaceSession } from "../types/workspace";
import { AccountBadge } from "./AccountBadge";
import { ProviderMark } from "./chat/ProviderMark";
import { LimitMeters } from "./settings/AgentAccountsSection";
import type { AccountChoice } from "./chat/AgentSwitchPicker";
import { useCloudSessionLimits, useCloudSessionAccountSwitch, useSessionAccountSwitch } from "./SessionAccountSummary";
import { QuickRowSkeleton } from "./SessionQuickRowSkeleton";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { Pressable } from "./ui/pressable";

type AccountOption = AccountChoice["options"][number];
type LimitWindow = LimitObservation & { id: string; label: string; usedPercent: number; resetsAt?: string | null };

function mostUsed(windows: readonly LimitWindow[]) {
	return windows.reduce<LimitWindow | undefined>((top, window) => (!top || window.usedPercent > top.usedPercent ? window : top), undefined);
}

function resetText(value: string | null | undefined, locale: string) {
	if (!value) return undefined;
	const date = new Date(value);
	const sameDay = date.toDateString() === new Date().toDateString();
	return new Intl.DateTimeFormat(locale, sameDay ? { hour: "2-digit", minute: "2-digit" } : { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(date);
}

function usageClass(usedPercent: number) {
	if (usedPercent >= 100) return "text-error";
	if (usedPercent >= 75) return "text-warning";
	return "text-passive group-hover:text-muted-foreground";
}

/**
 * The account a session runs on, in its card: one number, the limit closest to
 * running out. Its menu shows every account's limits, switches accounts, and
 * opens the Usage page and the accounts in Settings.
 */
export function QuickAccountRow({ session, hostId }: { session: WorkspaceSession; hostId?: string }) {
	const { t, i18n } = useTranslation();
	const navigate = useNavigate();
	const openGlobalSettings = useUiStore((state) => state.openGlobalSettings);
	const sessionHostId = hostId ?? session.hostId;
	const local = useSessionAccountSwitch(session, sessionHostId);
	const cloud = useCloudSessionAccountSwitch(session);
	const cloudLimits = useCloudSessionLimits(cloud);
	const now = useNow(30_000);
	const localAccounts = useAgentAccounts(local.shown, sessionHostId === LOCAL_HOST ? undefined : sessionHostId);
	const accountSwitch = session.cloud ? cloud : local;
	const choice = accountSwitch.choice;
	const current = choice?.options.find((option) => option.id === choice.value);
	// Holds the row's height while the binding and a Cloud session's limits load, so nothing under it moves
	// and the menu opens on its final contents.
	if (cloud.ownerLoading || (accountSwitch.shown && (accountSwitch.loading || (session.cloud && cloudLimits.isLoading)))) return <QuickRowSkeleton />;
	// A bound account missing from the list keeps its row, so the menu can still move the session off it.
	if (!accountSwitch.shown || !choice || (!current && !choice.value)) return null;

	const limitsFor = (accountId: string) => {
		if (session.cloud) return cloudLimits.readingFor(accountId);
		const account = localAccounts.data?.find((row) => row.id === accountId);
		if (!account?.limits) return;
		return { observedAt: account.limits.fetchedAt, windows: account.limits.windows };
	};
	const age = (at?: string) => at && staleReading(at, now)
		? t("usage.limits.staleFrom", { value: formatRelativeTime(at, now, i18n.language) }) : undefined;
	const remoteHost = Boolean(sessionHostId && sessionHostId !== LOCAL_HOST);
	const usageTitle = (limits: readonly LimitWindow[]) => limits.map((window) => {
		const state = limitWindowState(window, now);
		if (state !== "reported") return `${window.label}: ${t(state === "reset" ? "usage.cloudLimits.resetSince" : "activity.unknown")}`;
		const reset = resetText(window.resetsAt, i18n.language);
		const used = t("settings.codexAccounts.percentUsed", { value: `${Math.round(window.usedPercent)}%` });
		const resetLabel = reset ? t("settings.codexAccounts.capacityResets", { value: reset }) : t("usage.limits.unknownReset");
		return [`${window.label}: ${used}`, resetLabel, observationLabel(window, now, t, i18n.language)].filter(Boolean).join(" · ");
	}).join("\n");
	const limits = current ? limitsFor(current.id) : undefined;
	const windows = limits?.windows ?? [];
	const previous = windows.length ? age(limits?.observedAt) : undefined;
	const description = windows.length ? [previous, usageTitle(windows)].filter(Boolean).join("\n") : undefined;
	const rowLabel = current ? current.name || current.label : t("quickDetails.accountUnavailable");
	const reported: LimitWindow[] = windows.filter((window) => limitWindowState(window, now) === "reported");
	const top = mostUsed(reported.filter((window) => window.previousObservation === undefined));
	// Only a name the user gave the account earns its letters; an unnamed one shows the agent's logo and its email.
	const badge = (option: AccountOption) => option.name ? (
		<AccountBadge
			accountProvider={agentAccountProviderFor(session.provider) ?? undefined}
			color={option.color}
			email={option.email}
			letters={option.letters}
			name={option.name}
			provider={session.provider ?? ""}
		/>
	) : <ProviderMark className="size-icon-sm shrink-0" provider={session.provider ?? ""} />;

	return (
		<>
			<DropdownMenu>
				<DropdownMenuTrigger asChild>
					<Pressable
						aria-label={`${t("settings.agentAccounts.sessionAccount")}: ${current?.label ?? rowLabel}`}
						className="group flex w-full min-w-0 items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-interactive-hover data-[state=open]:bg-interactive-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
						data-quick-details-row=""
						data-testid="quick-details-account-row"
						aria-description={description}
						title={description ?? current?.label ?? rowLabel}
						type="button"
					>
						<span className={`flex min-w-0 items-center gap-2 ${current ? "text-foreground" : "text-muted-foreground"}`}>
							{current ? badge(current) : <ProviderMark className="size-icon-sm shrink-0" provider={session.provider ?? ""} />}
							<span className="truncate font-medium">{rowLabel}</span>
						</span>
						<span className="flex shrink-0 items-center gap-1.5">
							{accountSwitch.moving ? <LoaderCircle aria-hidden="true" className="size-icon-sm animate-spin text-muted-foreground" /> : null}
							{previous || (!top && reported.length > 0) ? <span className="text-xs text-warning">{t("usage.cloudLimits.stale")}</span> : top ? <span className={`text-xs tabular-nums ${usageClass(top.usedPercent)}`}>{`${top.label} ${Math.round(top.usedPercent)}%`}</span> : null}
							<ChevronsUpDown aria-hidden="true" className="size-icon-xs shrink-0 text-muted-foreground group-hover:text-foreground" />
						</span>
					</Pressable>
				</DropdownMenuTrigger>
				<DropdownMenuContent align="end" className="min-w-80 max-h-(--radix-dropdown-menu-content-available-height)! overflow-y-auto!" collisionPadding={8}>
					{choice.progress ? <p role="status" className="px-2 py-1 text-xs text-muted-foreground">{choice.progress}</p> : null}
					<DropdownMenuRadioGroup onValueChange={(id) => choice.onPick(id)} value={choice.value ?? ""}>
						{choice.options.map((option) => {
							const reading = limitsFor(option.id);
							const stale = reading?.windows.length ? age(reading.observedAt) : undefined;
							return <DropdownMenuRadioItem
								data-testid="quick-details-account-option"
								disabled={option.disabled || (choice.disabled && option.id !== choice.value)}
								aria-description={option.id !== choice.value && !option.disabled ? choice.progress : undefined}
								key={option.id}
								selection="fill"
								textValue={option.name || option.label}
								value={option.id}
							>
								<span className="flex min-w-0 flex-1 flex-col">
									<span className="flex min-w-0 items-center gap-2">
										{badge(option)}
										<span className="min-w-0 truncate">{option.name || option.label}</span>
										{option.disabledReason ? <span className="shrink-0 text-xs text-muted-foreground">{option.disabledReason}</span> : null}
									</span>
									{stale ? <span className="mt-1.5 text-xs text-warning">{stale}</span> : null}
									<LimitMeters className="mt-1.5" windows={reading?.windows ?? []} now={now} />
								</span>
							</DropdownMenuRadioItem>;
						})}
					</DropdownMenuRadioGroup>
					<DropdownMenuSeparator />
					<DropdownMenuItem
						data-testid="quick-details-add-account"
						onSelect={() => openGlobalSettings("harness", {
							focusAgentId: session.provider,
							...(remoteHost ? { hostId: sessionHostId } : {}),
							harnessView: session.cloud ? "cloud" : "local",
							preserveProject: true,
						})}
					>
						{t("settings.codexAccounts.add")}
					</DropdownMenuItem>
					{remoteHost ? null : (
						<DropdownMenuItem
							data-testid="quick-details-view-usage"
							onSelect={() => void navigate({ to: "/usage", search: { scope: session.cloud ? "cloud" : "local", view: "limits" } })}
						>
							{t("quickDetails.viewUsage")}
						</DropdownMenuItem>
					)}
				</DropdownMenuContent>
			</DropdownMenu>
			{accountSwitch.error ? <p className="px-2 pb-1 text-xs text-muted-foreground" role="status">{accountSwitch.error}</p> : null}
			{accountSwitch.status ? <p className="px-2 pb-1 text-xs text-muted-foreground" role="status">{accountSwitch.status}</p> : null}
			{accountSwitch.dialog}
		</>
	);
}
