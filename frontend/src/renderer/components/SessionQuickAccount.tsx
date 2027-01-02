import { useNavigate } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { ChevronsUpDown, LoaderCircle } from "@/components/app-icons";
import { agentAccountProviderFor, useAgentAccounts } from "../hooks/useAgentAccounts";
import { useCloudAgentAccountLimits } from "../hooks/useCloudAgentAccounts";
import { LOCAL_HOST } from "../lib/hosts";
import { useUiStore } from "../stores/ui-store";
import type { WorkspaceSession } from "../types/workspace";
import { AccountBadge } from "./AccountBadge";
import { ProviderMark } from "./chat/ProviderMark";
import { LimitMeters } from "./settings/AgentAccountsSection";
import type { AccountChoice } from "./chat/AgentSwitchPicker";
import { useCloudSessionAccountSwitch, useSessionAccountSwitch } from "./SessionAccountSummary";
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
import { useCompactLimitLabels } from "./usage/useCompactLimitLabels";
import { cloudWindowLabel } from "./usage/CloudUsageLimits";

type AccountOption = AccountChoice["options"][number];

/**
 * The account a session runs on, in its card: one number, the limit closest to
 * running out. Its menu shows every account's limits, switches accounts, and
 * opens the Usage page and the accounts in Settings.
 */
export function QuickAccountRow({ session, hostId }: { session: WorkspaceSession; hostId?: string }) {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const openGlobalSettings = useUiStore((state) => state.openGlobalSettings);
	const sessionHostId = hostId ?? session.hostId;
	const local = useSessionAccountSwitch(session, sessionHostId);
	const cloud = useCloudSessionAccountSwitch(session);
	const cloudLimits = useCloudAgentAccountLimits(cloud.shown);
	const localAccounts = useAgentAccounts(local.shown, sessionHostId === LOCAL_HOST ? undefined : sessionHostId);
	const accountSwitch = session.cloud ? cloud : local;
	const choice = accountSwitch.choice;
	const current = choice?.options.find((option) => option.id === choice.value);
	const windowsFor = (accountId: string) => session.cloud
		? (cloudLimits.data?.find((reading) => reading.accountId === accountId)?.windows ?? []).map((window) => ({ ...window, label: cloudWindowLabel(window, session.provider, t) }))
		: localAccounts.data?.find((account) => account.id === accountId)?.limits?.windows ?? [];
	const labels = useCompactLimitLabels(current ? windowsFor(current.id) : []);
	// Holds the row's height while the binding and a Cloud session's limits load, so nothing under it moves
	// and the menu opens on its final contents.
	if (cloud.ownerLoading || (accountSwitch.shown && (accountSwitch.loading || (session.cloud && cloudLimits.isLoading)))) return <QuickRowSkeleton />;
	// A bound account missing from the list keeps its row, so the menu can still move the session off it.
	if (!accountSwitch.shown || !choice || (!current && !choice.value)) return null;

	const remoteHost = Boolean(sessionHostId && sessionHostId !== LOCAL_HOST);
	const usageTitle = labels.map((row) => [`${row.label}: ${row.text}`, row.resetText].filter(Boolean).join(" · ")).join("\n");
	const rowLabel = current ? current.name || current.label : t("quickDetails.accountUnavailable");
	const top = labels.reduce<typeof labels[number] | undefined>((top, row) =>
		row.used !== null && row.used > (top?.used ?? -1) ? row : top, undefined);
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
						aria-description={usageTitle || undefined}
						title={usageTitle || (current?.label ?? rowLabel)}
						type="button"
					>
						<span className={`flex min-w-0 items-center gap-2 ${current ? "text-foreground" : "text-muted-foreground"}`}>
							{current ? badge(current) : <ProviderMark className="size-icon-sm shrink-0" provider={session.provider ?? ""} />}
							<span className="truncate font-medium">{rowLabel}</span>
						</span>
						<span className="flex shrink-0 items-center gap-1.5">
							{accountSwitch.moving ? <LoaderCircle aria-hidden="true" className="size-icon-sm animate-spin text-muted-foreground" /> : null}
							{top ? <span className={`text-xs tabular-nums ${top.tone?.text ?? "text-passive group-hover:text-muted-foreground"}`}>{`${top.label} ${top.usedLabel}`}</span>
								: labels.length ? <span className="truncate text-xs text-muted-foreground">{labels[0]?.text}</span> : null}
							<ChevronsUpDown aria-hidden="true" className="size-icon-xs shrink-0 text-muted-foreground group-hover:text-foreground" />
						</span>
					</Pressable>
				</DropdownMenuTrigger>
				<DropdownMenuContent align="end" className="min-w-80 max-h-(--radix-dropdown-menu-content-available-height)! overflow-y-auto!" collisionPadding={8}>
					{choice.progress ? <p role="status" className="px-2 py-1 text-xs text-muted-foreground">{choice.progress}</p> : null}
					<DropdownMenuRadioGroup onValueChange={(id) => choice.onPick(id)} value={choice.value ?? ""}>
						{choice.options.map((option) => (
							<DropdownMenuRadioItem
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
									<LimitMeters className="mt-1.5" windows={windowsFor(option.id)} />
								</span>
							</DropdownMenuRadioItem>
						))}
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
