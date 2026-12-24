import { useNavigate } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { ChevronsUpDown, LoaderCircle } from "@/components/app-icons";
import { agentAccountProviderFor, useAgentAccounts } from "../hooks/useAgentAccounts";
import { useCloudAgentAccountLimits } from "../hooks/useCloudAgentAccounts";
import { LOCAL_HOST } from "../lib/hosts";
import type { WorkspaceSession } from "../types/workspace";
import { AccountBadge } from "./AccountBadge";
import type { AccountChoice } from "./chat/AgentSwitchPicker";
import { useCloudSessionAccountSwitch, useSessionAccountSwitch } from "./SessionAccountSummary";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
	DropdownMenuShortcut,
	DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { Pressable } from "./ui/pressable";
import { cloudWindowLabel } from "./usage/CloudUsageLimits";

type AccountOption = AccountChoice["options"][number];
type LimitWindow = { id: string; label: string; usedPercent: number; resetsAt?: string | null };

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
 * running out, with every limit and its reset on hover. Its menu switches
 * accounts and opens the Usage page.
 */
export function QuickAccountRow({ session, hostId }: { session: WorkspaceSession; hostId?: string }) {
	const { t, i18n } = useTranslation();
	const navigate = useNavigate();
	const sessionHostId = hostId ?? session.hostId;
	const local = useSessionAccountSwitch(session, sessionHostId);
	const cloud = useCloudSessionAccountSwitch(session);
	const cloudLimits = useCloudAgentAccountLimits(cloud.shown);
	const localAccounts = useAgentAccounts(local.shown, sessionHostId === LOCAL_HOST ? undefined : sessionHostId);
	const accountSwitch = session.cloud ? cloud : local;
	const choice = accountSwitch.choice;
	const current = choice?.options.find((option) => option.id === choice.value);
	if (!accountSwitch.shown || !choice || !current) return null;

	const resetSince = (window: LimitWindow) => window.resetsAt && Date.parse(window.resetsAt) <= Date.now() ? { ...window, usedPercent: 0 } : window;
	const windowsFor = (accountId: string): LimitWindow[] => (session.cloud
		? (cloudLimits.data?.find((reading) => reading.accountId === accountId)?.windows ?? []).map((window) => ({ ...window, label: cloudWindowLabel(window, session.provider, t) }))
		: (localAccounts.data?.find((account) => account.id === accountId)?.limits?.windows ?? [])).map(resetSince);
	const remoteHost = Boolean(sessionHostId && sessionHostId !== LOCAL_HOST);
	const usageTitle = (limits: readonly LimitWindow[]) => limits.map((window) => {
		const reset = resetText(window.resetsAt, i18n.language);
		const used = t("settings.codexAccounts.percentUsed", { value: `${Math.round(window.usedPercent)}%` });
		return reset ? `${window.label}: ${used} · ${t("settings.codexAccounts.capacityResets", { value: reset })}` : `${window.label}: ${used}`;
	}).join("\n");
	const windows = windowsFor(current.id);
	const top = mostUsed(windows);
	const badge = (option: AccountOption) => (
		<AccountBadge
			accountProvider={agentAccountProviderFor(session.provider) ?? undefined}
			color={option.color}
			email={option.email}
			letters={option.letters}
			name={option.name}
			provider={session.provider ?? ""}
		/>
	);

	return (
		<>
			<DropdownMenu>
				<DropdownMenuTrigger asChild>
					<Pressable
						aria-label={`${t("settings.agentAccounts.sessionAccount")}: ${current.label}`}
						className="group flex w-full min-w-0 items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-interactive-hover data-[state=open]:bg-interactive-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
						data-quick-details-row=""
						data-testid="quick-details-account-row"
						title={windows.length > 0 ? usageTitle(windows) : current.label}
						type="button"
					>
						<span className="flex min-w-0 items-center gap-2 text-foreground">
							{badge(current)}
							<span className="truncate font-medium">{current.name || current.label}</span>
						</span>
						<span className="flex shrink-0 items-center gap-1.5">
							{accountSwitch.moving ? <LoaderCircle aria-hidden="true" className="size-icon-sm animate-spin text-muted-foreground" /> : null}
							{top ? <span className={`text-xs tabular-nums ${usageClass(top.usedPercent)}`}>{`${top.label} ${Math.round(top.usedPercent)}%`}</span> : null}
							<ChevronsUpDown aria-hidden="true" className="size-icon-xs shrink-0 text-muted-foreground group-hover:text-foreground" />
						</span>
					</Pressable>
				</DropdownMenuTrigger>
				<DropdownMenuContent align="end" className="min-w-64">
					<DropdownMenuRadioGroup onValueChange={(id) => choice.onPick(id)} value={choice.value ?? ""}>
						{choice.options.map((option) => {
							const optionWindows = windowsFor(option.id);
							const optionTop = mostUsed(optionWindows);
							return (
								<DropdownMenuRadioItem disabled={choice.disabled || option.disabled} key={option.id} textValue={option.label} value={option.id}>
									{badge(option)}
									<span className="min-w-0 truncate">{option.label}</span>
									{optionTop ? (
										<DropdownMenuShortcut className="tabular-nums" title={usageTitle(optionWindows)}>
											{`${Math.round(optionTop.usedPercent)}%`}
										</DropdownMenuShortcut>
									) : null}
								</DropdownMenuRadioItem>
							);
						})}
					</DropdownMenuRadioGroup>
					{remoteHost ? null : (
						<>
							<DropdownMenuSeparator />
							<DropdownMenuItem
								data-testid="quick-details-view-usage"
								onSelect={() => void navigate({ to: "/usage", search: { scope: session.cloud ? "cloud" : "local", view: "limits" } })}
							>
								{t("quickDetails.viewUsage")}
							</DropdownMenuItem>
						</>
					)}
				</DropdownMenuContent>
			</DropdownMenu>
			{accountSwitch.error ? <p className="px-2 pb-1 text-xs text-muted-foreground" role="status">{accountSwitch.error}</p> : null}
			{accountSwitch.status ? <p className="px-2 pb-1 text-xs text-muted-foreground" role="status">{accountSwitch.status}</p> : null}
			{accountSwitch.dialog}
		</>
	);
}
