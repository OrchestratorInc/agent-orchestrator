import { useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "@/components/app-icons";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { useCloudCp } from "../../hooks/useCloudCp";
import { aoBridge } from "../../lib/bridge";
import { CloudCpError } from "../../lib/cloud-cp/errors";
import type { CloudCpBillingSummary, CloudCpCreditSummary, CloudCpCreditTopUpOffer } from "../../lib/cloud-cp/types";
import { ConfirmDialog } from "../ConfirmDialog";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";
import { cloudBillingQueryKey } from "../../hooks/useCloudBilling";
import { formatMoney } from "../../lib/cloud-billing-format";

/**
 * Usage credits on Settings > Billing: the balance, Top up (any whole number
 * of credits at the price the control plane reads from Stripe, paid on
 * Stripe's page) and the switch to keep working on credits past the plan's
 * usage limits. Nothing shows on a control plane without credits (the
 * billing summary carries no `credits`).
 */
export function CreditsSection({ orgId, summary, canChangeOverflow = true, onCheckoutOpened }: {
	orgId: string;
	summary: CloudCpBillingSummary;
	/**
	 * The person may turn running on credits past the plan's limits on or off:
	 * the control plane lets the account's owners and admins. Top up is for
	 * anyone signed in.
	 */
	canChangeOverflow?: boolean;
	/** Called once a Checkout opened, so the page polls for the new balance. */
	onCheckoutOpened?: () => void;
}) {
	const { t } = useTranslation();
	const { client } = useCloudCp();
	const queryClient = useQueryClient();
	const credits = summary.credits;
	const [topUpOpen, setTopUpOpen] = useState(false);
	const [saving, setSaving] = useState(false);
	const [confirmOff, setConfirmOff] = useState(false);
	const [error, setError] = useState<string | null>(null);
	if (!credits?.enabled) return null;
	const usage = summary.usage;
	const limitReached = Boolean(usage && (
		(usage.windowLimitMinutes > 0 && usage.windowUsedMinutes >= usage.windowLimitMinutes) ||
		(usage.weeklyLimitMinutes > 0 && usage.weeklyUsedMinutes >= usage.weeklyLimitMinutes)));
	// Running on credits extends a plan: an account without one (Free) pauses at
	// the limit either way, so it is offered no switch, unless one is still on.
	const overflowShown = canChangeOverflow && (summary.entitled || credits.overflowEnabled);

	const setOverflow = async (enabled: boolean): Promise<boolean> => {
		setSaving(true);
		setError(null);
		try {
			await client.setCreditOverflow(orgId, enabled);
			queryClient.setQueryData<CloudCpBillingSummary>([...cloudBillingQueryKey, orgId], (current) =>
				current?.credits ? { ...current, credits: { ...current.credits, overflowEnabled: enabled } } : current);
			void queryClient.invalidateQueries({ queryKey: cloudBillingQueryKey });
			return true;
		} catch (cause) {
			setError(creditsErrorText(cause, t));
			if (cause instanceof CloudCpError && cause.code === "CREDITS_DISABLED") void queryClient.invalidateQueries({ queryKey: cloudBillingQueryKey });
			return false;
		} finally {
			setSaving(false);
		}
	};
	// Off past the limit pauses the sessions running on credits, so it asks first.
	const changeOverflow = (enabled: boolean) => {
		if (!enabled && limitReached) setConfirmOff(true);
		else void setOverflow(enabled);
	};
	// With nothing to spend, running on credits starts nothing: Top up opens too.
	const continueOnCredits = async () => {
		if (await setOverflow(true) && credits.balanceMinutes <= 0 && credits.topUp) setTopUpOpen(true);
	};

	return (
		<SettingsSection title={t("settings.credits.title")} sectionId="credits" grouped>
			<SettingsRow label={t("settings.credits.balance")} description={balanceDetail(credits, t)}>
				<div className="flex items-center gap-2">
					<span className={credits.balanceMinutes < 0 || credits.low ? "text-sm tabular-nums text-warning" : "text-sm tabular-nums"}>
						{t("settings.credits.amount", { count: Number(formatCredits(credits.balance)), credits: formatCredits(credits.balance) })}
					</span>
					{credits.topUp ? (
						<Button size="sm" onClick={() => setTopUpOpen(true)}>{t("settings.credits.topUp")}</Button>
					) : null}
				</div>
			</SettingsRow>
			{!credits.topUp ? (
				<p className="settings-content-row text-control leading-4 text-settings-muted">{t("settings.credits.topUpUnavailable")}</p>
			) : null}
			{overflowShown && summary.entitled && limitReached && !credits.overflowEnabled ? (
				<SettingsRow label={t("settings.credits.limitReached")} description={t("settings.credits.limitReachedDetail")}>
					<Button size="sm" variant="secondary" disabled={saving} onClick={() => void continueOnCredits()}>
						{saving ? <Loader2 className="size-icon-sm animate-spin" aria-hidden="true" /> : null}
						{t("settings.credits.continueOnCredits")}
					</Button>
				</SettingsRow>
			) : null}
			{overflowShown ? (
				<SettingsRow label={t("settings.credits.overflow")} description={t("settings.credits.overflowDetail")}>
					<Switch
						aria-label={t("settings.credits.overflow")}
						checked={credits.overflowEnabled}
						disabled={saving}
						onCheckedChange={changeOverflow}
					/>
				</SettingsRow>
			) : null}
			{error ? <p role="alert" className="px-1 text-xs text-destructive">{error}</p> : null}
			<ConfirmDialog
				open={confirmOff}
				title={t("settings.credits.overflowOffTitle")}
				description={t("settings.credits.overflowOffBody")}
				confirmLabel={t("settings.credits.overflowOffConfirm")}
				destructive
				initialFocus="cancel"
				busy={saving}
				onConfirm={() => void setOverflow(false).then(() => setConfirmOff(false))}
				onOpenChange={(open) => { if (!saving) setConfirmOff(open); }}
			/>
			{credits.topUp ? (
				<TopUpDialog
					open={topUpOpen}
					onOpenChange={setTopUpOpen}
					offer={credits.topUp}
					minutesPerCredit={credits.minutesPerCredit}
					buy={async (amount) => {
						const { url } = await client.createCreditCheckout(orgId, amount);
						await aoBridge.app.openExternal(url);
						onCheckoutOpened?.();
					}}
				/>
			) : null}
		</SettingsSection>
	);
}

/**
 * The amount dialog: whole credits (each buys minutesPerCredit minutes of a
 * running session), with the total at the current price shown as it is
 * typed, then Stripe's page.
 */
export function TopUpDialog({ open, onOpenChange, offer, minutesPerCredit, buy }: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	offer: CloudCpCreditTopUpOffer;
	minutesPerCredit?: number;
	buy: (credits: number) => Promise<void>;
}) {
	const { t } = useTranslation();
	const inputId = useId();
	const [draft, setDraft] = useState(String(Math.max(offer.minCredits, Math.min(20, offer.maxCredits))));
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const credits = /^\d+$/.test(draft.trim()) ? Number(draft.trim()) : NaN;
	const valid = Number.isInteger(credits) && credits >= offer.minCredits && credits <= offer.maxCredits;
	const submit = async () => {
		if (!valid || pending) return;
		setPending(true);
		setError(null);
		try {
			await buy(credits);
			onOpenChange(false);
		} catch (cause) {
			setError(creditsErrorText(cause, t));
		} finally {
			setPending(false);
		}
	};
	return (
		<Dialog open={open} onOpenChange={(next) => { if (!pending) onOpenChange(next); }}>
			<DialogContent showCloseButton={false}>
				<DialogHeader>
					<DialogTitle>{t("settings.credits.topUpTitle")}</DialogTitle>
					<DialogDescription>
						{t("settings.credits.topUpBody", { duration: creditDuration(minutesPerCredit, t), price: formatMoney(offer.unitAmount, offer.currency) })}
					</DialogDescription>
				</DialogHeader>
				<form className="flex flex-col gap-2" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
					<label htmlFor={inputId} className="text-xs text-settings-muted">{t("settings.credits.creditsToBuy")}</label>
					<Input
						id={inputId}
						inputMode="numeric"
						autoFocus
						value={draft}
						aria-invalid={draft !== "" && !valid}
						onChange={(event) => setDraft(event.target.value)}
					/>
					<p className="text-xs tabular-nums text-settings-muted" aria-live="polite">
						{valid
							? t("settings.credits.total", { count: credits, credits: String(credits), total: formatMoney(credits * offer.unitAmount, offer.currency) })
							: t("settings.credits.bounds", { min: offer.minCredits, max: offer.maxCredits })}
					</p>
					{error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
					<DialogFooter>
						<Button type="button" variant="secondary" size="sm" disabled={pending} onClick={() => onOpenChange(false)}>{t("settings.billing.cancel")}</Button>
						<Button type="submit" size="sm" disabled={!valid || pending}>
							{pending ? <Loader2 className="size-icon-sm animate-spin" aria-hidden="true" /> : null}
							{t("settings.credits.continueToPayment")}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

/** Credits with at most two decimals: 12.5, 3. */
export function formatCredits(credits: number): string {
	const rounded = Math.round(credits * 100) / 100;
	return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2).replace(/0$/, "");
}

function balanceDetail(credits: CloudCpCreditSummary, t: TFunction): string {
	if (credits.balanceMinutes < 0) return t("settings.credits.owed");
	return t("settings.credits.balanceDetail", { duration: creditDuration(credits.minutesPerCredit, t) });
}

const DEFAULT_MINUTES_PER_CREDIT = 60;

/** What one credit buys, worded: one hour, 2 hours, 30 minutes. */
function creditDuration(minutesPerCredit: number | undefined, t: TFunction): string {
	const minutes = minutesPerCredit !== undefined && Number.isInteger(minutesPerCredit) && minutesPerCredit >= 1
		? minutesPerCredit
		: DEFAULT_MINUTES_PER_CREDIT;
	if (minutes === 60) return t("settings.credits.durationOneHour");
	if (minutes % 60 === 0) return t("settings.credits.durationHours", { count: minutes / 60 });
	return t("settings.credits.durationMinutes", { count: minutes });
}

/**
 * Refusals the control plane words for the person: a top-up outside the
 * bounds, credits not sold or not on now, or an account that does not use
 * credits (CREDITS_NOT_APPLICABLE), which no retry fixes, and a member who
 * is not an owner or admin turning running on credits on or off
 * (ORG_ADMIN_REQUIRED).
 */
const WORDED_CREDIT_REFUSALS = new Set(["INVALID_CREDIT_AMOUNT", "TOPUP_UNAVAILABLE", "CREDITS_NOT_APPLICABLE", "CREDITS_DISABLED", "ORG_ADMIN_REQUIRED"]);

function creditsErrorText(cause: unknown, t: TFunction): string {
	if (cause instanceof CloudCpError && cause.code && WORDED_CREDIT_REFUSALS.has(cause.code) && cause.message) {
		return cause.message;
	}
	return t("settings.credits.failed");
}
