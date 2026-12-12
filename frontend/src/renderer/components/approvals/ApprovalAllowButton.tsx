import { ChevronDown } from "@/components/app-icons";
import type { TFunction } from "i18next";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { ApprovalDecision, ApprovalMode, PendingApproval } from "../../lib/approvals";
import { canAllowApproval } from "../../lib/approval-kinds";
import { offersSiteRule } from "../../lib/approval-site-rule";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import { SETTINGS_MENU_ITEM, SETTINGS_MENU_SURFACE } from "../settings/SettingsMenuTrigger";
import { ApprovalModeMenuItems, ApprovalModeMenuRow, useSessionApprovalMode, type ApprovalModeMenuLook } from "./ApprovalModeMenu";

const MODES: ApprovalMode[] = ["risky", "every-submit", "off"];

/** "shop.example" for "https://shop.example"; the value itself when it is not a URL. */
export function siteHost(site: string): string {
	try {
		return new URL(site).host || site;
	} catch {
		return site;
	}
}

/** "Always allow unreadable actions on <site>" names what an unidentified rule covers. */
export function allowSiteLabel(t: TFunction, category: string, site: string): string {
	return category === "unidentified" ? t("approvals.allowSiteUnidentified", { site }) : t("approvals.allowSite", { site });
}

/**
 * "Allow once" with a menu beside it: "Always allow on <site>" when the
 * category may be remembered, and this session's approval mode. Picking
 * "Never" also allows the waiting action, since the user just said not to ask;
 * a stricter mode leaves it waiting, because it was flagged either way.
 * A saved login's prompt is not governed by the mode, so it gets no mode rows.
 */
export function ApprovalAllowButton({
	request,
	onDecide,
	busy,
	variant = "accent",
	pill = false,
	siteRuleInMenu = true,
	always = false,
	className,
}: {
	request: PendingApproval;
	onDecide: (decision: ApprovalDecision) => void;
	busy: boolean;
	variant?: "accent" | "primary";
	pill?: boolean;
	/** False when the caller shows "Always allow on <site>" as its own button. */
	siteRuleInMenu?: boolean;
	/** The caller's "always allow" box is ticked: the button saves the site rule. */
	always?: boolean;
	/** Extra classes for the Allow button itself (the notice card keeps its min width). */
	className?: string;
}) {
	const { t } = useTranslation();
	const siteRule = siteRuleInMenu && offersSiteRule(request);
	// A kind this app cannot allow (a login request, which the daemon refuses to
	// allow, or one a newer daemon added, which this app cannot explain) gets
	// no Allow and no mode menu.
	const allowable = canAllowApproval(request);
	const modes = allowable && request.kind !== "credential-use";
	const host = request.site ? siteHost(request.site) : "";

	const state = useSessionApprovalMode(request.sessionId, request.hostId, modes);
	const [view, setView] = useState<"root" | "modes">("root");
	const look: ApprovalModeMenuLook = {
		label: t("approvals.sessionMode.label"),
		icon: false,
		options: MODES,
		optionLabel: (option) => t(`approvals.sessionMode.option.${option}`),
		modeLabel: (option) => t(`approvals.sessionMode.short.${option}`),
		optionHint: (option) => t(`approvals.sessionMode.hint.${option}`),
		settings: true,
		state,
		// "Don't ask again" answers the waiting request too, keeping a ticked
		// "Always allow on <site>" (the notice card's box) as a site rule.
		onChosen: (saved) => saved === "off" && onDecide(always ? "allow-site" : "allow-once"),
	};

	if (!allowable) return null;
	return (
		<div className={cn("flex overflow-hidden", pill ? "rounded-full" : "rounded-(--radius-control)")}>
			<Button
				type="button"
				variant={variant}
				size="sm"
				className={cn("rounded-none", className)}
				disabled={busy}
				data-approval-allow=""
				onClick={() => onDecide(always ? "allow-site" : "allow-once")}
			>
				{always ? t("approvals.allow") : t("approvals.allowOnce")}
			</Button>
			{siteRule || modes ? (
				<DropdownMenu onOpenChange={(open) => !open && setView("root")}>
					<DropdownMenuTrigger asChild>
						<Button
							type="button"
							variant={variant}
							size="icon-sm"
							aria-label={t("approvals.moreOptions")}
							className="rounded-none border-l border-l-primary-foreground/20"
							disabled={busy}
							data-testid="approval-allow-menu"
							// The mode may have changed elsewhere (the Browser menu) while this
							// request waited: read it again before the menu opens on it.
							onPointerEnter={modes ? state.refresh : undefined}
							onFocus={modes ? state.refresh : undefined}
						>
							<ChevronDown aria-hidden="true" className="size-icon-sm" />
						</Button>
					</DropdownMenuTrigger>
					<DropdownMenuContent
						align="end"
						side="bottom"
						className={SETTINGS_MENU_SURFACE}
						// Escape closes the menu, not the prompt (which would deny).
						onEscapeKeyDown={(event) => event.stopPropagation()}
					>
						{siteRule && view === "root" ? (
							<DropdownMenuItem className={SETTINGS_MENU_ITEM} disabled={busy} data-approval-allow="" onSelect={() => onDecide("allow-site")}>
								{allowSiteLabel(t, request.category, host)}
							</DropdownMenuItem>
						) : null}
						{siteRule && modes && view === "root" ? <DropdownMenuSeparator /> : null}
						{modes && view === "root" ? (
							<ApprovalModeMenuRow sessionId={request.sessionId} hostId={request.hostId} onOpen={() => setView("modes")} look={look} />
						) : null}
						{modes && view === "modes" ? (
							<ApprovalModeMenuItems sessionId={request.sessionId} hostId={request.hostId} onBack={() => setView("root")} look={look} />
						) : null}
					</DropdownMenuContent>
				</DropdownMenu>
			) : null}
		</div>
	);
}
