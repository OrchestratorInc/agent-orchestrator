import { ChevronDown } from "@/components/app-icons";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import type { ApprovalDecision, ApprovalMode, PendingApproval } from "../../lib/approvals";
import { offersSiteRule } from "../../lib/approval-site-rule";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import { useSessionApprovalMode } from "./ApprovalModeMenu";

const MODES: ApprovalMode[] = ["off", "risky", "every-submit"];

/** "shop.example" for "https://shop.example"; the value itself when it is not a URL. */
export function siteHost(site: string): string {
	try {
		return new URL(site).host || site;
	} catch {
		return site;
	}
}

/** "Always allow unreadable clicks on <site>" names what an unidentified rule covers. */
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
	const modes = request.kind !== "credential-use";
	const { mode, choose } = useSessionApprovalMode(request.sessionId, request.hostId, modes);
	const host = request.site ? siteHost(request.site) : "";

	const chooseMode = async (next: string) => {
		const saved = await choose(next as ApprovalMode);
		if (saved === "off") onDecide("allow-once");
	};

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
				<DropdownMenu>
					<DropdownMenuTrigger asChild>
						<Button
							type="button"
							variant={variant}
							size="icon-sm"
							aria-label={t("approvals.moreOptions")}
							className="rounded-none border-l border-l-primary-foreground/20"
							disabled={busy}
							data-testid="approval-allow-menu"
						>
							<ChevronDown aria-hidden="true" className="size-3.5" />
						</Button>
					</DropdownMenuTrigger>
					<DropdownMenuContent
						align="end"
						side="bottom"
						className="min-w-52 max-w-72"
						// Escape closes the menu, not the prompt (which would deny).
						onEscapeKeyDown={(event) => event.stopPropagation()}
					>
						{siteRule ? (
							<DropdownMenuItem disabled={busy} data-approval-allow="" onSelect={() => onDecide("allow-site")}>
								{allowSiteLabel(t, request.category, host)}
							</DropdownMenuItem>
						) : null}
						{siteRule && modes ? <DropdownMenuSeparator /> : null}
						{modes ? (
							<>
								<DropdownMenuLabel>{t("approvals.sessionMode.label")}</DropdownMenuLabel>
								<DropdownMenuRadioGroup value={mode ?? ""} onValueChange={(next) => void chooseMode(next)}>
									{MODES.map((option) => (
										<DropdownMenuRadioItem key={option} value={option} disabled={busy || !mode} className="items-start">
											<span className="flex min-w-0 flex-col">
												<span>{t(`approvals.sessionMode.option.${option}`)}</span>
												<span className="text-caption leading-snug text-muted-foreground">
													{t(`approvals.sessionMode.${option}`)}
												</span>
											</span>
										</DropdownMenuRadioItem>
									))}
								</DropdownMenuRadioGroup>
								<p className="px-2 pb-1.5 pt-1 text-caption leading-snug text-passive">{t("approvals.sessionMode.note")}</p>
							</>
						) : null}
					</DropdownMenuContent>
				</DropdownMenu>
			) : null}
		</div>
	);
}
