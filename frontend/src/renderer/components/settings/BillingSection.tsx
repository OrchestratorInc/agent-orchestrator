import { Check, ExternalLink, Loader2, Minus } from "@/components/app-icons";
import { useEffect, useId, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { useCloudBilling, cloudBillingQueryKey, usePublicPlans } from "../../hooks/useCloudBilling";
import { useCloudCp } from "../../hooks/useCloudCp";
import { useCloudGate } from "../../hooks/useCloudGate";
import { useCloudLocalAuth } from "../../hooks/useCloudLocalAuth";
import { aoBridge } from "../../lib/bridge";
import { formatMoney } from "../../lib/cloud-billing-format";
import { freeCloudFromSummary, freeCloudOffered, usePublicFreeCloud } from "../../lib/cloud-free";
import { CloudCpError } from "../../lib/cloud-cp/errors";
import type { CloudCpBillingInterval, CloudCpBillingSummary, CloudCpPlanOffer } from "../../lib/cloud-cp/types";
import { useCloudSession } from "../../lib/cloud-session";
import { reportUpgradeViewed, takeUpgradeSource } from "../../lib/cloud-telemetry";
import { noteUpgradeSignIn } from "../../lib/cloud-upgrade";
import { runningSlots } from "../../lib/plan-usage";
import { usageWindowApplies } from "../../../../../packages/shared/cloud/plan-limits";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Tabs, TabsList, TabsTrigger } from "../ui/tabs";
import { useLocalSignInDialogStore } from "../../stores/local-signin-dialog-store";
import { useResolvedTheme, useUiStore } from "../../stores/ui-store";
import { BayerVortex } from "./BayerVortex";
import { SettingsSection } from "./SettingsSection";
import { SettingsUpgradeNudge, useUpgradeNudge } from "../nudges/Nudges";

export { cloudBillingQueryKey };

/** After Checkout or the Portal opens, poll briefly so the new plan shows without a manual refresh. */
const POLL_WINDOW_MS = 3 * 60_000;
const RECOMMENDED_PLAN = "starter";
/** The paid plans planFeatures describes, cheapest first. */
const PAID_PLANS = [RECOMMENDED_PLAN, "pro"];
/** The plan each paid plan builds on. */
const INTRO_KEYS: Record<string, "settings.billing.everythingInFree" | "settings.billing.everythingInStarter" | "settings.billing.everythingInPro" | undefined> = {
	starter: "settings.billing.everythingInFree",
	pro: "settings.billing.everythingInStarter",
	scale: "settings.billing.everythingInPro",
};
/** Enterprise is sold by the founders, not through Checkout. */
const ENTERPRISE_BOOKING_URL = "https://cal.com/agentwrapper/ao-design-partner?overlayCalendar=true";

/**
 * Upgrade: the AO Cloud plans (Free, Starter, Pro, Scale, Enterprise), the org's usage against its
 * plan, and the actions an admin takes on it. Payment happens on Stripe's pages
 * in the system browser, which return to the app afterwards.
 */
export function BillingSection({ titleHidden }: { titleHidden?: boolean }) {
	"use no memo";
	const { cloudEnabled } = useCloudGate();
	const { status } = useCloudSession();
	if (!cloudEnabled) return null;
	if (status === "unauthenticated") return <SignedOutPlans titleHidden={titleHidden} />;
	return <BillingSectionInner titleHidden={titleHidden} />;
}

/**
 * Signed out: the deployment's plans and prices, read without a token, each
 * with a sign-in that returns here so checkout can go on. Nothing an org owns
 * (usage, credits, its plan) is read or shown.
 */
function SignedOutPlans({ titleHidden }: { titleHidden?: boolean }) {
	const { t } = useTranslation();
	const publicPlans = usePublicPlans(true);
	const publicFree = usePublicFreeCloud();
	const { signIn } = useCloudSession();
	const { available: localAuthAvailable } = useCloudLocalAuth();
	const openLocalSignIn = useLocalSignInDialogStore((state) => state.openDialog);
	const [interval, setChosenInterval] = useState<CloudCpBillingInterval>("month");
	const title = t("settings.billing.title");
	const startSignIn = () => {
		noteUpgradeSignIn();
		if (localAuthAvailable) openLocalSignIn();
		else signIn();
	};
	if (publicPlans.isPending) return <LoadingNotice title={title} titleHidden={titleHidden} text={t("settings.billing.loading")} />;
	if (publicPlans.data && !publicPlans.data.enabled) return <Notice title={title} titleHidden={titleHidden} text={t("settings.billing.disabled")} />;
	// A control plane from before the public plans read: the paid plans with what they include, unpriced.
	const priced = (publicPlans.data?.plans.length ?? 0) > 0;
	const offers: CloudCpPlanOffer[] = priced ? publicPlans.data!.plans : PAID_PLANS.map((name) => ({ name, id: "" }));
	const yearlyOffered = offers.some((offer) => offer.yearly);
	const shownInterval: CloudCpBillingInterval = yearlyOffered ? interval : "month";
	const freeMinutes = publicFree.offer?.enabled ? publicFree.offer.minutesTotal : 0;
	return (
		<SettingsSection title={title} sectionId="billing" titleHidden={titleHidden}>
			{!priced ? (
				<div className="settings-row-bar">
					<p className="min-w-0 text-pretty text-xs text-settings-muted">{t("settings.billing.signIn")}</p>
					<Button size="sm" variant="quiet" onClick={startSignIn}>{t("shell.signIn")}</Button>
				</div>
			) : null}
			{yearlyOffered ? <IntervalTabs interval={shownInterval} onChange={setChosenInterval} offers={offers} t={t} /> : null}
			<PlanGrid count={offers.length + 2}>
				<PlanCard plan="free" name={t("settings.billing.planFree")} amount="$0"
					interval={t(shownInterval === "year" ? "settings.billing.intervalYear" : "settings.billing.intervalMonth")}
					{...freePlanFeatures(freeMinutes, t)} current={false} action={null} t={t} />
				{offers.map((offer) => {
					const shown = shownInterval === "year" && offer.yearly ? offer.yearly : offer;
					const recommended = offer.name === RECOMMENDED_PLAN;
					return (
						<PlanCard
							key={offer.name}
							plan={offer.name}
							name={planName(offer.name)}
							{...offerPrice(shown, t)}
							{...planFeatures(offer, t)}
							current={false}
							recommended={recommended}
							action={(
								<Button size="sm" variant={recommended ? "primary" : "secondary"} className="w-full" onClick={startSignIn}>
									{t("settings.billing.signInToUpgrade")}
								</Button>
							)}
							t={t}
						/>
					);
				})}
				<EnterprisePlanCard t={t} />
			</PlanGrid>
		</SettingsSection>
	);
}

function BillingSectionInner({ titleHidden }: { titleHidden?: boolean }) {
	const { t } = useTranslation();
	const { status } = useCloudSession();
	const { client } = useCloudCp();
	const [pollUntil, setPollUntil] = useState(0);
	const billing = useCloudBilling({ pollUntil });
	const orgId = billing.orgId;
	const offering = billing.offering;
	// Plan actions (Checkout, Portal, reset) are for org owners and admins; the
	// control plane refuses them for anyone else.
	const manage = offering.canManageBilling;
	const [pending, setPending] = useState<string | null>(null);
	// Which plan card opened the billing portal, so only that card shows the spinner.
	const [portalFor, setPortalFor] = useState("");
	useEffect(() => {
		if (pending === null) setPortalFor("");
	}, [pending]);
	const [actionError, setActionError] = useState<string | null>(null);
	// The billing period the viewer picked for the plan cards, and the org it was picked for.
	// Until they pick one, and in another org, the cards follow that org's own subscription
	// (or monthly) while it loads and changes.
	const [chosen, setChosen] = useState<{ orgId: string; interval: CloudCpBillingInterval } | null>(null);
	// An org that keeps reaching its limits: the row says why and the next plan's card is Recommended.
	const upgradeNudge = useUpgradeNudge("settings");
	// The Upgrade page is the paywall's landing: count each visit once mounted.
	useEffect(() => {
		// Where it was opened from: a refusal, a limit notice, the free hour, or the Settings rail.
		if (status === "authenticated") reportUpgradeViewed(takeUpgradeSource());
	}, [status]);

	const title = t("settings.billing.title");
	if (status !== "authenticated") {
		return <Notice title={title} titleHidden={titleHidden} text={t("settings.billing.signIn")} />;
	}
	// Plans exist only for self-serve orgs. A contract org is billed outside the
	// app, and a deployment without Stripe has nothing to buy.
	if (offering.loaded && !offering.selfServeBilling) {
		return <Notice title={title} titleHidden={titleHidden} text={offering.billingMode === "contract" ? t("settings.billing.contract") : t("settings.billing.disabled")} />;
	}
	if (!offering.isError && (!offering.loaded || billing.isPending)) {
		return <LoadingNotice title={title} titleHidden={titleHidden} text={t("settings.billing.loading")} />;
	}
	if (billing.isError || !billing.data) {
		return (
			<SettingsSection title={title} sectionId="billing" titleHidden={titleHidden} grouped>
				<div className="settings-row-bar">
					<p className="text-xs text-error">{t("settings.billing.loadFailed")}</p>
					<Button variant="quiet" size="sm" onClick={() => void billing.refetch()}>{t("settings.billing.retry")}</Button>
				</div>
			</SettingsSection>
		);
	}
	const summary = billing.data;
	if (!summary.enabled || (summary.billingMode !== undefined && summary.billingMode !== "self_serve")) {
		return <Notice title={title} titleHidden={titleHidden} text={t("settings.billing.disabled")} />;
	}

	const runAction = async (name: string, action: () => Promise<void>) => {
		setPending(name);
		setActionError(null);
		try {
			await action();
		} catch (error) {
			setActionError(billingActionError(error, t));
			// The plan changed after this page read it (a Checkout finished, or a trial
			// started, in another window or device): read it again so the page shows it.
			if (error instanceof CloudCpError && (error.code === "ALREADY_SUBSCRIBED" || error.code === "CHECKOUT_COMPLETED")) {
				setPollUntil(Date.now() + POLL_WINDOW_MS);
				void billing.refetch();
			} else if (error instanceof CloudCpError && error.code === "UNKNOWN_PLAN") {
				// The plans changed after this page read them (a plan, or its yearly price, is no
				// longer sold): read them again so the cards offer only what Checkout accepts.
				void billing.refetch();
			}
		} finally {
			setPending(null);
		}
	};
	const openExternal = (name: string, link: () => Promise<{ url: string }>) =>
		runAction(name, async () => {
			const { url } = await link();
			await aoBridge.app.openExternal(url);
			setPollUntil(Date.now() + POLL_WINDOW_MS);
		});
	// Monthly Checkout sends the plan alone, which every control plane accepts.
	const openCheckout = (plan: string, interval: CloudCpBillingInterval) => openExternal(`checkout:${plan}`, () =>
		interval === "year" ? client.createBillingCheckout(orgId, plan, { interval }) : client.createBillingCheckout(orgId, plan));
	const openPortal = () => openExternal("portal", () => client.createBillingPortal(orgId));
	const openCancel = () => openExternal("portal:cancel", () => client.createBillingPortal(orgId, "cancel"));

	const currentPlan = summary.entitled && !summary.exempt ? (summary.limits?.plan ?? summary.plan) : "free";
	const subscribed = currentPlan !== "free";
	const lapsed = summary.subscriptionStatus === "past_due" || summary.subscriptionStatus === "unpaid";
	// A plan set to cancel stays current until it ends, then the org moves to Free.
	const endsAt = subscribed && summary.cancelAt ? formatDay(summary.cancelAt) : "";
	// A free trial is a live subscription that took a card at Checkout. Stripe charges
	// that card for the plan when the trial ends unless the trial was canceled first;
	// the trial's end is the current period's end. A trial set to cancel says so in
	// endsAt instead, and the org moves to Free when it ends.
	const onTrial = subscribed && summary.subscriptionStatus === "trialing";
	const trialing = onTrial && !endsAt;
	const trialEnds = trialing && summary.currentPeriodEnd ? formatDay(summary.currentPeriodEnd) : "";
	// A subscription that ended (a canceled trial or plan) leaves the org on Free:
	// its cloud sessions are paused and new ones answer PLAN_REQUIRED.
	const planEnded = !subscribed && summary.subscriptionStatus === "canceled";
	const offers = summary.plans ?? [];
	// Yearly billing shows only when the control plane sells a plan yearly; older ones send no
	// yearly prices, and the page stays monthly as before.
	const yearlyOffered = offers.some((offer) => offer.yearly);
	const subscribedInterval: CloudCpBillingInterval = summary.billingInterval === "year" ? "year" : "month";
	const chosenInterval = chosen?.orgId === orgId ? chosen.interval : null;
	const interval: CloudCpBillingInterval = yearlyOffered ? (chosenInterval ?? (subscribed ? subscribedInterval : "month")) : "month";
	// Renewal is stated where the control plane reports the interval, for a plan that renews.
	const renewsAt = subscribed && !endsAt && !onTrial && !lapsed && summary.billingInterval && summary.currentPeriodEnd
		? formatDay(summary.currentPeriodEnd)
		: "";
	// The free first hour, while this person can still use it here.
	const freeCloud = freeCloudFromSummary(summary);
	const freeMinutesLeft = freeCloudOffered(freeCloud) ? freeCloud.minutesLeft : 0;
	const spinner = <Loader2 className="size-icon-sm animate-spin" aria-hidden="true" />;

	return (
		<>
			<SettingsSection title={title} sectionId="billing" titleHidden={titleHidden}>
				<SettingsUpgradeNudge shown={upgradeNudge} />
				{summary.exempt ? <p className="settings-row-bar text-sm text-settings-muted">{t("settings.billing.exempt")}</p> : null}
				{endsAt ? (
					<div className="settings-row-bar">
						<p className="min-w-0 text-pretty text-xs text-settings-muted">
							{t("settings.billing.cancelNotice", { plan: planName(currentPlan), date: endsAt })}
						</p>
						{manage ? (
							<Button size="sm" variant="quiet" disabled={pending !== null} onClick={() => void openPortal()}>
								{pending === "portal" ? spinner : <ExternalLink className="size-icon-sm" aria-hidden="true" />}
								{t("settings.billing.keepPlan", { plan: planName(currentPlan) })}
							</Button>
						) : null}
					</div>
				) : null}
				{planEnded ? (
					<p className="settings-row-bar text-pretty text-xs text-settings-muted">{t("settings.billing.planEnded")}</p>
				) : null}
				{trialing ? (
					<div className="settings-row-bar">
						<p className="min-w-0 text-pretty text-xs text-settings-muted">
							{trialEnds
								? t("settings.billing.trialNotice", { plan: planName(currentPlan), date: trialEnds })
								: t("settings.billing.trialNoticeNoDate", { plan: planName(currentPlan) })}
						</p>
						{manage ? (
							<Button size="sm" variant="quiet" disabled={pending !== null} onClick={() => void openPortal()}>
								{pending === "portal" && portalFor === "" ? spinner : <ExternalLink className="size-icon-sm" aria-hidden="true" />}
								{t("settings.billing.manageBilling")}
							</Button>
						) : null}
					</div>
				) : null}
				{renewsAt ? (
					<p className="settings-row-bar text-pretty text-xs text-settings-muted">
						{t(summary.billingInterval === "year" ? "settings.billing.renewsYearly" : "settings.billing.renewsMonthly", { plan: planName(currentPlan), date: renewsAt })}
					</p>
				) : null}
				{lapsed && manage ? (
					<div role="alert" className="settings-row-bar">
						<p className="min-w-0 text-pretty text-xs text-error">{t("settings.billing.paymentFailed")}</p>
						<Button size="sm" disabled={pending !== null} onClick={() => void openPortal()}>
							{pending === "portal" ? spinner : <ExternalLink className="size-icon-sm" aria-hidden="true" />}
							{t("settings.billing.updatePayment")}
						</Button>
					</div>
				) : null}
				{yearlyOffered ? <IntervalTabs interval={interval} onChange={(next) => setChosen({ orgId, interval: next })} offers={offers} t={t} /> : null}
				<PlanGrid count={offers.length + 2}>
					<PlanCard
						plan="free"
						name={t("settings.billing.planFree")}
						amount="$0"
						interval={t(interval === "year" ? "settings.billing.intervalYear" : "settings.billing.intervalMonth")}
						{...freePlanFeatures(freeMinutesLeft, t)}
						current={currentPlan === "free"}
						action={endsAt ? (
							<span className="text-control text-settings-muted">{t("settings.billing.freeStarts", { date: endsAt })}</span>
						) : subscribed && manage ? (
							<Button size="sm" variant="secondary" className="w-full" disabled={pending !== null} onClick={() => void openCancel()}>
								{pending === "portal:cancel" ? spinner : null}
								{t("settings.billing.downgrade")}
							</Button>
						) : null}
						t={t}
					/>
					{offers.map((offer) => {
						// A plan not sold yearly keeps its monthly price, and says so, in the yearly view.
						const shown = interval === "year" && offer.yearly ? offer.yearly : offer;
						const shownInterval: CloudCpBillingInterval = shown === offer ? "month" : "year";
						const onPlan = currentPlan === offer.name;
						// The org's plan at the period it pays. A plan no longer sold yearly has only its
						// monthly price to show, so a yearly subscription to it is still current there.
						const isCurrent = onPlan && (shownInterval === subscribedInterval || !offer.yearly);
						const recommended = upgradeNudge ? offer.name === upgradeNudge.nudge.next.name : !subscribed && offer.name === RECOMMENDED_PLAN;
						const busy = pending === `checkout:${offer.name}` || (pending === "portal" && portalFor === offer.name);
						const openPlanPortal = () => {
							setPortalFor(offer.name);
							void openPortal();
						};
						// The control plane sets trialDays only when this org can still start a free trial.
						const trialDays = shown.trialDays ?? 0;
						let label = trialDays > 0 ? t("settings.billing.startTrial", { count: trialDays }) : t("settings.billing.upgrade");
						let onClick: () => void = () => void openCheckout(offer.name, shownInterval);
						if (isCurrent) {
							label = t("settings.billing.manage");
							onClick = openPlanPortal;
						} else if (onPlan) {
							// The same plan at the other billing period: a subscription changes in the Portal.
							label = t(shownInterval === "year" ? "settings.billing.switchToYearly" : "settings.billing.switchToMonthly");
							onClick = openPlanPortal;
						} else if (subscribed) {
							label = t("settings.billing.switchPlan");
							onClick = openPlanPortal;
						}
						return (
							<PlanCard
								key={offer.name}
								plan={offer.name}
								name={planName(offer.name)}
								{...offerPrice(shown, t)}
								{...planFeatures(offer, t)}
								current={isCurrent}
								trial={isCurrent && onTrial}
								recommended={recommended}
								action={manage ? (
									<Button size="sm" variant={recommended ? "primary" : "secondary"}
										className="w-full" disabled={pending !== null} onClick={onClick}>
										{busy ? spinner : isCurrent ? <ExternalLink className="size-icon-sm" aria-hidden="true" /> : null}
										{label}
									</Button>
								) : null}
								t={t}
							/>
						);
					})}
					<EnterprisePlanCard t={t} />
				</PlanGrid>
				{manage ? null : <p className="px-1 text-xs text-muted-foreground">{t("settings.billing.adminOnly")}</p>}
				{actionError ? <p role="alert" className="px-1 text-xs text-destructive">{actionError}</p> : null}
			</SettingsSection>
		</>
	);
}

/**
 * The plan cards. Five fit their panel at every width: one column, pairs with
 * the last card across, three over two, then all in one row.
 */
function PlanGrid({ count, children }: { count: number; children: ReactNode }) {
	if (count !== 5) return <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">{children}</div>;
	return (
		<div className="@container">
			<div className="grid grid-cols-1 gap-2 @lg:grid-cols-2 @lg:@max-3xl:*:last:col-span-2 @3xl:grid-cols-6 @3xl:@max-5xl:*:col-span-2 @3xl:@max-5xl:*:nth-last-[-n+2]:col-span-3 @5xl:grid-cols-5">
				{children}
			</div>
		</div>
	);
}

function LoadingNotice({ title, titleHidden, text }: { title: string; titleHidden?: boolean; text: string }) {
	return (
		<SettingsSection title={title} sectionId="billing" titleHidden={titleHidden} grouped>
			<p className="settings-row-bar justify-start gap-2 text-sm text-settings-muted">
				<Loader2 className="size-icon-sm animate-spin" aria-hidden="true" />
				{text}
			</p>
		</SettingsSection>
	);
}

/** Monthly or yearly prices on the plan cards, with what a year saves. */
function IntervalTabs({ interval, onChange, offers, t }: {
	interval: CloudCpBillingInterval;
	onChange: (interval: CloudCpBillingInterval) => void;
	offers: CloudCpPlanOffer[];
	t: TFunction;
}) {
	const savings = yearlySavings(offers);
	return (
		<Tabs value={interval} onValueChange={(value) => onChange(value === "year" ? "year" : "month")}>
			<TabsList aria-label={t("settings.billing.billingPeriod")}>
				<TabsTrigger value="month">{t("settings.billing.monthly")}</TabsTrigger>
				<TabsTrigger value="year">
					{t("settings.billing.yearly")}
					{savings.percent > 0 ? (
						<span className="text-xs font-normal text-settings-muted">
							{t(savings.uniform ? "settings.billing.yearlySavings" : "settings.billing.yearlySavingsUpTo", { percent: savings.percent })}
						</span>
					) : null}
				</TabsTrigger>
			</TabsList>
		</Tabs>
	);
}

/** What Free includes; the free hour in Orchestrator Cloud while there are minutes of it left. */
function freePlanFeatures(freeMinutes: number, t: TFunction): { features: string[]; excluded: string[] } {
	return {
		features: [
			t("settings.billing.freeLocal"),
			t("settings.billing.freeAgents"),
			t("settings.billing.freeOrchestrator"),
			t("settings.billing.freeDevices"),
			t("settings.billing.freeNetwork"),
			...(freeMinutes > 0 ? [t("cloudFree.planFeature", { minutes: freeMinutes })] : []),
		],
		excluded: freeMinutes > 0 ? [] : [t("settings.billing.freeNoCloud")],
	};
}

function EnterprisePlanCard({ t }: { t: TFunction }) {
	return (
		<PlanCard
			plan="enterprise"
			name={t("settings.billing.planEnterprise")}
			amount={t("settings.billing.enterprisePrice")}
			features={[
				t("settings.billing.enterpriseCollaborate"),
				t("settings.billing.enterpriseSso"),
				t("settings.billing.enterpriseSupport"),
			]}
			cloudLimits={[
				t("settings.billing.enterpriseProjects"),
				t("settings.billing.enterpriseAgents"),
				t("settings.billing.enterpriseHours"),
			]}
			current={false}
			action={(
				<Button size="sm" variant="secondary" className="w-full" onClick={() => void aoBridge.app.openExternal(ENTERPRISE_BOOKING_URL)}>
					<ExternalLink className="size-icon-sm" aria-hidden="true" />
					{t("settings.billing.talkToFounder")}
				</Button>
			)}
			t={t}
		/>
	);
}

function Notice({ title, titleHidden, text }: { title: string; titleHidden?: boolean; text: string }) {
	return (
		<SettingsSection title={title} sectionId="billing" titleHidden={titleHidden} grouped>
			<p className="settings-row-bar text-sm text-settings-muted">{text}</p>
		</SettingsSection>
	);
}

/** A theme token as a hex string, resolved from the live document so every theme style is followed. */
function tokenHex(name: string): string | null {
	try {
		const probe = document.createElement("span");
		probe.style.color = `var(${name})`;
		document.body.appendChild(probe);
		const computed = getComputedStyle(probe).color;
		probe.remove();
		if (!computed) return null;
		const channels = (rgb: number[]) => `#${rgb.map((channel) => Math.round(channel).toString(16).padStart(2, "0")).join("")}`;
		// Computed colors are rgb() for sRGB tokens; anything else (color-mix, oklch) goes through a canvas.
		const direct = /^rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(computed);
		if (direct) return channels([Number(direct[1]), Number(direct[2]), Number(direct[3])]);
		const canvas = document.createElement("canvas");
		canvas.width = 1;
		canvas.height = 1;
		const ctx = canvas.getContext("2d", { willReadFrequently: true });
		if (!ctx) return null;
		ctx.fillStyle = computed;
		ctx.fillRect(0, 0, 1, 1);
		const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
		return channels([r, g, b]);
	} catch {
		// A decorative effect must never break the page: no color, no glow.
		return null;
	}
}

/** The brand logo blue with its hue kept and its saturation raised: the logo token is a muted tone meant for text. */
function saturatedBrand(): string | null {
	const hex = tokenHex("--color-brand-logo");
	if (!hex) return null;
	const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
	const max = Math.max(r, g, b);
	const min = Math.min(r, g, b);
	const d = max - min;
	let h = 210;
	if (d > 0) {
		if (max === r) h = ((g - b) / d) % 6;
		else if (max === g) h = (b - r) / d + 2;
		else h = (r - g) / d + 4;
		h *= 60;
		if (h < 0) h += 360;
	}
	const l = 0.36;
	const sat = 0.9;
	const c = (1 - Math.abs(2 * l - 1)) * sat;
	const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
	const m = l - c / 2;
	const [r1, g1, b1] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
	return `#${[r1, g1, b1].map((v) => Math.round((v + m) * 255).toString(16).padStart(2, "0")).join("")}`;
}


function usePrefersReducedMotion(): boolean {
	const [reduced, setReduced] = useState(() => typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
	useEffect(() => {
		if (typeof window.matchMedia !== "function") return;
		const query = window.matchMedia("(prefers-reduced-motion: reduce)");
		const onChange = () => setReduced(query.matches);
		query.addEventListener("change", onChange);
		return () => query.removeEventListener("change", onChange);
	}, []);
	return reduced;
}

/**
 * The recommended plan's highlight: a slow dithered vortex across the top half
 * of the card that fades into the surface: saturated brand-blue dither on a
 * transparent ground, so the card shows through. The color resolves on the first render, so it is there with the card and never
 * pops in. Held still for reduced motion.
 */
function PlanGlow() {
	const resolvedTheme = useResolvedTheme();
	const themeStyle = useUiStore((state) => state.themeStyle);
	const [color, setColor] = useState(saturatedBrand);
	useEffect(() => {
		// The theme class lands on the document after the store updates, so re-read a frame later.
		const frame = requestAnimationFrame(() => {
			const next = saturatedBrand();
			setColor((current) => next ?? current);
		});
		return () => cancelAnimationFrame(frame);
	}, [resolvedTheme, themeStyle]);
	const reducedMotion = usePrefersReducedMotion();
	if (!color) return null;
	return (
		<div
			aria-hidden="true"
			className="pointer-events-none absolute inset-x-0 top-0 -z-10 h-1/2 opacity-50 [mask-image:linear-gradient(to_bottom,black,transparent)]"
		>
			<BayerVortex key={color} color={color} pixel={12} arms={10} speed={reducedMotion ? 0 : 3} center={[0.5, 0]} />
		</div>
	);
}

/**
 * One plan as a column: name and status, a large price, the plan action, then
 * what it adds over the plan below it, what it leaves out, and its limits on
 * cloud agents (local agents are never limited). The current or recommended
 * plan sits on the raised surface; the rest stay on the quiet one, with no outlines.
 */
function PlanCard({ plan, name, amount, interval, intro, features, excluded = [], cloudLimits = [], current, trial, recommended, action, t }: {
	/** Stable id (not the translated name) for tests and hooks. */
	plan: string;
	name: string;
	amount: string;
	interval?: string;
	intro?: string;
	features: string[];
	/** What the plan leaves out, shown without a check. */
	excluded?: string[];
	/** Limits that apply only to cloud agents, grouped under their own label. */
	cloudLimits?: string[];
	current: boolean;
	/** The current plan is a free trial, so its status says so instead of Current. */
	trial?: boolean;
	recommended?: boolean;
	action: React.ReactNode;
	t: TFunction;
}) {
	const cloudLabelId = useId();
	return (
		<div
			data-testid="plan-card"
			data-plan={plan}
			aria-current={current ? "true" : undefined}
			className={cn(
				"flex flex-col gap-4 rounded-lg p-4",
				current ? "bg-(--color-bg-tertiary)" : "bg-(--color-bg-secondary)",
				// The recommended plan carries a dithered glow behind its header.
				recommended && "relative isolate overflow-hidden",
			)}
		>
			{recommended ? <PlanGlow /> : null}
			{/* Fixed-height slots above the list keep the divider and the first
			    feature on one line across every column, whatever a plan omits. */}
			<div className="flex h-5 items-center justify-between gap-2">
				<h3 className="text-control font-medium text-settings-label">{name}</h3>
				{current || recommended ? (
					<span className="text-xs font-medium text-settings-label">
						{t(current ? (trial ? "settings.billing.freeTrial" : "settings.billing.current") : "settings.billing.recommended")}
					</span>
				) : null}
			</div>
			<div className="flex h-9 items-baseline gap-1">
				<span className={cn("font-semibold tracking-tight tabular-nums text-settings-title", interval ? "text-3xl leading-9" : "text-xl leading-9")}>{amount}</span>
				{interval ? <span className="text-control text-settings-muted">/ {interval}</span> : null}
			</div>
			<div className="flex h-8 flex-col justify-center">{action}</div>
			<p className="min-h-4 text-xs text-settings-muted">{intro}</p>
			<div className="flex flex-1 flex-col gap-4 border-t border-border pt-3">
				{features.length + excluded.length > 0 ? <ul className="flex flex-col gap-2">
					{features.map((feature) => (
						<PlanFeature key={feature} text={feature} />
					))}
					{excluded.map((feature) => (
						<PlanFeature key={feature} text={feature} excluded />
					))}
				</ul> : null}
				{cloudLimits.length > 0 ? (
					<div className="flex flex-col gap-2">
						<p id={cloudLabelId} className="text-xs text-settings-muted">{t("settings.billing.cloudLimits")}</p>
						<ul aria-labelledby={cloudLabelId} className="flex flex-col gap-2">
							{cloudLimits.map((limit) => (
								<PlanFeature key={limit} text={limit} />
							))}
						</ul>
					</div>
				) : null}
			</div>
		</div>
	);
}

/**
 * One plan line: a check (or a dash for what the plan leaves out) centered on
 * the first line of text, so wrapped lines keep the icon beside their start.
 */
function PlanFeature({ text, excluded }: { text: string; excluded?: boolean }) {
	const Icon = excluded ? Minus : Check;
	return (
		// Not cn(): tailwind-merge reads text-control and the color as one group and drops the size.
		<li className={`flex items-start gap-2 text-control leading-5 ${excluded ? "text-settings-muted" : "text-settings-label"}`}>
			<span className="flex h-5 shrink-0 items-center">
				<Icon className="size-icon-sm text-settings-muted" aria-hidden="true" />
			</span>
			{text}
		</li>
	);
}

function planName(plan: string): string {
	return plan.charAt(0).toUpperCase() + plan.slice(1);
}

/**
 * What a paid plan includes, signed in or out: what cloud adds over local
 * (Starter lists it, Pro builds on Starter and Scale on Pro), then the limits and
 * monthly usage credits from its Stripe product. The control plane enforces
 * those limits only on cloud sessions, so they are listed apart. A plan that
 * reserves no orchestrator slots (0) has no project limit. Session-hour windows
 * and resets are left to the Usage section, except on a plan with only a weekly
 * limit, which says so.
 */
function planFeatures(offer: Pick<CloudCpPlanOffer, "name" | "limits" | "includedCredits">, t: TFunction): { intro?: string; features: string[]; cloudLimits: string[] } {
	const { limits } = offer;
	const starter = offer.name === RECOMMENDED_PLAN;
	const pro = offer.name === "pro";
	const included = starter
		? [
			t("settings.billing.cloudAway"), t("settings.billing.cloudGithub"),
			t("settings.billing.starterRelay"), t("settings.billing.starterDevices"),
		]
		: pro
			? [t("settings.billing.proCoder")]
			: [];
	const intro = INTRO_KEYS[offer.name];
	const cloudLimits = [
		...(limits ? [
			limits.orchestratorSlots === 0
				? t("settings.billing.enterpriseProjects")
				: t("settings.billing.featureProjects", { count: limits.orchestratorSlots }),
			// Agents run in the plan's running slots; each cloud project's orchestrator is on top.
			t("settings.billing.featureAgents", { count: runningSlots(limits) }),
			...(usageWindowApplies(limits.windowSessionHours, limits.weeklySessionHours) ? [] : [
				t("settings.billing.noWindowLimit", { hours: limits.windowHours }),
				t("settings.billing.featureWeeklyHours", { count: limits.weeklySessionHours }),
			]),
		] : []),
		// A yearly plan grants them every month too.
		...(offer.includedCredits && offer.includedCredits > 0 ? [t("settings.billing.featureCredits", { count: offer.includedCredits })] : []),
	];
	return {
		intro: intro ? t(intro) : undefined,
		features: included,
		cloudLimits,
	};
}

/**
 * How much less a year costs at the yearly prices than twelve months at the monthly ones,
 * as a whole percent: the best saving among plans priced both ways in one currency (0 for
 * none, and never below 0), and whether every such plan saves exactly that. When plans
 * save different amounts the label says "up to", so no plan is shown a saving it lacks.
 */
function yearlySavings(offers: CloudCpPlanOffer[]): { percent: number; uniform: boolean } {
	const percents: number[] = [];
	for (const offer of offers) {
		const yearly = offer.yearly;
		// Only a monthly price against a yearly one compares as twelve to one. The price
		// fields are zero or empty when Stripe could not be read.
		if (offer.interval !== "month" || yearly?.interval !== "year") continue;
		if (!yearly.unitAmount || !offer.unitAmount || !offer.currency || yearly.currency !== offer.currency) continue;
		percents.push(Math.round((1 - yearly.unitAmount / (offer.unitAmount * 12)) * 100));
	}
	const percent = Math.max(0, ...percents);
	return { percent, uniform: percents.every((each) => each === percent) };
}

function offerPrice(offer: Pick<CloudCpPlanOffer, "unitAmount" | "currency" | "interval">, t: TFunction): { amount: string; interval: string } {
	if (offer.unitAmount === undefined || !offer.currency) return { amount: "—", interval: "" };
	return {
		amount: formatMoney(offer.unitAmount, offer.currency),
		interval: offer.interval === "year" ? t("settings.billing.intervalYear") : t("settings.billing.intervalMonth"),
	};
}

/** A day such as "Tue, 10 Nov 2026", for when a cancelled plan ends. */
function formatDay(iso: string): string {
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return "";
	return date.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short", year: "numeric" });
}

function billingActionError(error: unknown, t: TFunction): string {
	if (error instanceof CloudCpError) {
		if (error.status === 403) return t("settings.billing.adminOnly");
		if (error.code === "ALREADY_SUBSCRIBED") return t("settings.billing.alreadySubscribed");
		if (error.code === "CHECKOUT_COMPLETED") return t("settings.billing.checkoutCompleted");
		if (error.code === "NO_RESETS_LEFT") return t("settings.billing.noResetsLeft");
	}
	return t("settings.billing.actionFailed");
}

export type { CloudCpBillingSummary };
