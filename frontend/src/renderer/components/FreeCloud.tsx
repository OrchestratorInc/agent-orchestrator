import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { ExternalLink, Laptop, Loader2 } from "@/components/app-icons";
import { useCanMoveSessionHere } from "../hooks/useCanMoveSessionHere";
import { useCloudBilling } from "../hooks/useCloudBilling";
import { useCloudCp } from "../hooks/useCloudCp";
import { aoBridge } from "../lib/bridge";
import { formatMoney } from "../lib/cloud-billing-format";
import {
	FREE_CLOUD_PAUSED_REASON,
	FREE_CLOUD_TRIAL_PLAN,
	freeCloudRunning,
	freeCloudTrialOffer,
	useFreeCloud,
	useFreeCloudRefused,
} from "../lib/cloud-free";
import { noteCheckoutSource, reportFreeCloudCardShown, type FreeCloudCardReason } from "../lib/cloud-telemetry";
import { openCloudUpgrade } from "../lib/cloud-upgrade";
import { isMacPlatform } from "../lib/platform";
import type { CloudCpClient } from "../lib/cloud-cp/client";
import type { CloudCpBillingSummary } from "../lib/cloud-cp/types";
import { cn } from "../lib/utils";
import { useUiStore } from "../stores/ui-store";
import type { WorkspaceSession } from "../types/workspace";
import { noDragStyle } from "./PageTopbar";
import { Button } from "./ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";
import { useCloudOrg } from "../hooks/useCloudOrg";

/** While the free hour runs, the chip reads the minutes left this often. */
const CHIP_REFRESH_MS = 60_000;
/** After Checkout opens, read billing quickly for this long so the trial shows without a refresh. */
const CHECKOUT_POLL_MS = 3 * 60_000;

/**
 * "Free hour · 41 min left" in a cloud session's header while its org runs on
 * the free allowance. Nothing for a session shared from another org (it runs
 * on the owner's plan) or once the allowance is used or the org is entitled.
 */
export function FreeCloudChip({ session }: { session: Pick<WorkspaceSession, "cloud" | "id" | "isTerminated"> }) {
	const { t } = useTranslation();
	const orgId = session.cloud && !session.cloud.shared ? session.cloud.orgId : undefined;
	const freeCloud = useFreeCloud(orgId ?? "");
	// The session can say the free hour is used before the next billing read
	// does: the free-hour-used card shows then, and the minutes would contradict it.
	const used = useFreeCloudUsedSession(session) !== undefined;
	const running = orgId !== undefined && !used && freeCloudRunning(freeCloud);
	// Minutes only count while an agent works, so they are read again now and then rather than counted down here.
	useCloudBilling({ refreshMs: running ? CHIP_REFRESH_MS : undefined });
	if (!running || !freeCloud) return null;
	const label = t("cloudFree.chip", { minutes: freeCloud.minutesLeft });
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				{/* Shrinks before the topbar's actions do, as the owner tag beside it does. */}
				<span className="inline-flex min-w-0 shrink" style={noDragStyle}>
					{/* Quiet metadata, drawn like the owner tag beside it (SessionOwnerTag). */}
					<span
						className="inline-flex min-w-0 max-w-full items-center rounded-full bg-muted px-2 py-0.5 text-caption font-medium tabular-nums text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
						data-testid="free-cloud-chip"
						data-free-cloud-minutes-left={freeCloud.minutesLeft}
						tabIndex={0}
						aria-label={label}
					>
						<span className="min-w-0 truncate">{label}</span>
					</span>
				</span>
			</TooltipTrigger>
			<TooltipContent side="bottom">{t("cloudFree.chipTooltip", { minutes: freeCloud.idlePauseMinutes })}</TooltipContent>
		</Tooltip>
	);
}

/**
 * Whether a cloud session shows the free-hour-used card: the control plane
 * paused it because the free hour ran out, or waking it was refused with
 * FREE_CLOUD_USED. A session shared from another org is the sharer's to pay for,
 * and one of another of the person's orgs (opened from a link) is left out:
 * the card reads, and its trial buys for, the org billing is read for.
 */
export function useFreeCloudUsedSession(session: Pick<WorkspaceSession, "cloud" | "id" | "isTerminated"> | undefined, hostId?: string): FreeCloudCardReason | undefined {
	const cloud = session?.cloud;
	const { org } = useCloudOrg();
	const own = Boolean(cloud && !cloud.shared && !hostId && session && !session.isTerminated && org?.id !== undefined && cloud.orgId === org.id);
	const refused = useFreeCloudRefused(own ? cloud?.orgId : undefined, own ? session?.id : undefined);
	if (!own) return undefined;
	if (cloud?.pausedReason === FREE_CLOUD_PAUSED_REASON) return "paused";
	return refused ? "refused" : undefined;
}

/** The trial's price line: "Starter, $20 a month after the trial. Card needed. Cancel anytime." */
export function trialTermsText(summary: Pick<CloudCpBillingSummary, "plans"> | undefined, t: TFunction): string {
	const offer = freeCloudTrialOffer(summary);
	if (!offer || offer.unitAmount === undefined || !offer.currency) return t("cloudFree.trialTerms");
	const plan = offer.name.charAt(0).toUpperCase() + offer.name.slice(1);
	const price = formatMoney(offer.unitAmount, offer.currency);
	return offer.interval === "year"
		? t("cloudFree.trialTermsYear", { plan, price })
		: t("cloudFree.trialTermsMonth", { plan, price });
}

/**
 * Opens Stripe Checkout for the free hour's plan in the browser, as Plans
 * does, noting that it started from the free hour.
 */
export async function startFreeCloudTrialCheckout(client: Pick<CloudCpClient, "createBillingCheckout">, orgId: string): Promise<void> {
	noteCheckoutSource("free_cloud_used");
	const { url } = await client.createBillingCheckout(orgId, FREE_CLOUD_TRIAL_PLAN);
	await aoBridge.app.openExternal(url);
}

/**
 * Starts the free hour's trial: Stripe Checkout for Starter in the browser,
 * as Plans does, then reads billing quickly for a few minutes so the trial,
 * and the sessions it resumes, show without a refresh.
 */
function useStartFreeCloudTrial(orgId: string) {
	const { client } = useCloudCp();
	const [pollUntil, setPollUntil] = useState(0);
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string>();
	const billing = useCloudBilling({ pollUntil });
	const start = async () => {
		setPending(true);
		setError(undefined);
		try {
			await startFreeCloudTrialCheckout(client, orgId);
			setPollUntil(Date.now() + CHECKOUT_POLL_MS);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
			// The plan may have changed elsewhere (a trial already started): read it again.
			void billing.refetch();
		} finally {
			setPending(false);
		}
	};
	return { billing, start, pending, error, checkoutOpened: pollUntil > 0 };
}

/**
 * "Your free hour is used": the session is paused with its work kept. An
 * owner or admin starts the 7-day trial here (Stripe Checkout); a member is
 * told to ask one. Move back to this Mac (this computer elsewhere) is offered when this session
 * can move here. Once the org is entitled the control plane resumes the
 * session, and the card says so until it does.
 */
export function FreeCloudUsedCard({
	session,
	reason,
	className,
}: {
	session: WorkspaceSession;
	reason: FreeCloudCardReason;
	className?: string;
}) {
	const { t } = useTranslation();
	const orgId = session.cloud?.orgId ?? "";
	const trial = useStartFreeCloudTrial(orgId);
	const summary = trial.billing.data;
	const manager = trial.billing.offering.canManageBilling;
	const moveHere = useCanMoveSessionHere(session);
	const openMoveSession = useUiStore((state) => state.openMoveSession);
	const entitled = summary?.entitled === true;
	const offer = freeCloudTrialOffer(summary);
	const trialDays = offer?.trialDays ?? 0;
	// Counted once per card, with what it offered when it first showed.
	const reported = useRef(false);
	useEffect(() => {
		if (reported.current || summary === undefined) return;
		reported.current = true;
		reportFreeCloudCardShown({ reason, manager, moveHere });
	}, [manager, moveHere, reason, summary]);

	if (entitled) {
		return (
			<div className={cn("flex items-center gap-2 px-4 py-3 text-sm text-muted-foreground", className)} data-testid="free-cloud-used" data-state="resuming" role="status">
				<Loader2 className="size-icon-sm animate-spin" aria-hidden="true" />
				{summary?.subscriptionStatus === "trialing" ? t("cloudFree.resumingTrial") : t("cloudFree.resuming")}
			</div>
		);
	}

	// Until billing is read, whether a trial is still offered is unknown: the
	// actions wait for it rather than flash Choose a plan.
	const known = summary !== undefined || trial.billing.isError;
	const body = !manager
		? t("cloudFree.usedBodyMember")
		: trialDays > 0 || !known
			? t("cloudFree.usedBody")
			: t("cloudFree.usedBodyNoTrial");
	return (
		<section
			aria-labelledby="free-cloud-used-title"
			className={cn("flex flex-col gap-2 px-4 py-3", className)}
			data-testid="free-cloud-used"
			data-state={trial.checkoutOpened ? "checkout" : "used"}
			data-reason={reason}
			data-manager={manager ? "true" : "false"}
		>
			<div className="flex items-baseline gap-2 text-caption leading-snug text-muted-foreground">
				<span className="size-1.5 shrink-0 self-center rounded-full bg-status-in-review" aria-hidden="true" />
				<span id="free-cloud-used-title" className="text-sm font-medium text-foreground">{t("cloudFree.usedTitle")}</span>
			</div>
			<p className="text-sm leading-snug text-muted-foreground">{body}</p>
			{trial.checkoutOpened ? <p className="text-caption leading-snug text-muted-foreground" role="status">{t("cloudFree.checkoutOpened")}</p> : null}
			{trial.error ? <p role="alert" className="text-xs leading-snug text-destructive">{t("cloudFree.checkoutFailed", { message: trial.error })}</p> : null}
			{known && (manager || moveHere) ? (
				<div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
					<p className="min-w-0 text-caption leading-snug text-passive">
						{manager && trialDays > 0 ? trialTermsText(summary, t) : null}
					</p>
					<div className="flex flex-wrap justify-end gap-1.5">
						{moveHere ? (
							<Button type="button" variant="secondary" size="sm" onClick={() => openMoveSession(session)}>
								<Laptop className="size-icon-sm" aria-hidden="true" />
								{isMacPlatform() ? t("cloudFree.moveHere.mac") : t("cloudFree.moveHere.other")}
							</Button>
						) : null}
						{manager && trialDays > 0 ? (
							<Button type="button" variant="primary" size="sm" disabled={trial.pending} onClick={() => void trial.start()}>
								{trial.pending ? <Loader2 className="size-icon-sm animate-spin" aria-hidden="true" /> : <ExternalLink className="size-icon-sm" aria-hidden="true" />}
								{t("settings.billing.startTrial", { count: trialDays })}
							</Button>
						) : manager ? (
							<Button type="button" variant="primary" size="sm" onClick={() => openCloudUpgrade("free_cloud_used")}>
								{t("cloudFree.choosePlan")}
							</Button>
						) : null}
					</div>
				</div>
			) : null}
		</section>
	);
}

/**
 * The free-hour-used card docked under a cloud session's topbar, as the
 * approval dock is: it pushes the conversation or terminal down rather than
 * covering it, so the work stays readable while the session is paused.
 */
export function FreeCloudUsedDock({ session, reason }: { session: WorkspaceSession; reason: FreeCloudCardReason }) {
	return (
		<div className="relative z-chrome shrink-0 px-3 pt-2" data-testid="free-cloud-used-dock">
			<div className="animate-in fade-in-0 slide-in-from-top-1 duration-moderate rounded-[var(--radius-chat-composer)] border border-border-strong bg-surface">
				<FreeCloudUsedCard session={session} reason={reason} />
			</div>
		</div>
	);
}
