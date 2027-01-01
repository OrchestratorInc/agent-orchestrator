import { Loader2 } from "@/components/app-icons";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { useCloudSeats, type CloudSeats } from "../../hooks/useCloudSeats";
import { useRestoreFocusOnClose } from "../../hooks/useRestoreFocusOnClose";
import { formatMoney } from "../../lib/cloud-billing-format";
import { CloudCpError } from "../../lib/cloud-cp/errors";
import type { CloudCpBillingSummary, CloudCpSeatAssignment, CloudCpSeatSummary, CloudCpSeatTarget } from "../../lib/cloud-cp/types";
import { ConfirmDialog } from "../ConfirmDialog";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";

/**
 * Collaborator seats on Settings > Billing: how many the workspace pays for,
 * who holds one or asked for one, and (for owners and admins) giving, taking
 * back and changing the count. A seat lets someone a session or project was
 * shared with work there without a plan of their own; their work still runs
 * on this workspace's plan. Nothing shows on a control plane without seats.
 */
export function SeatsSection({ orgId, summary, manage, onCheckoutOpened }: {
	orgId: string;
	summary: CloudCpBillingSummary;
	/** The person is an owner or admin: the control plane refuses seat changes for anyone else. */
	manage: boolean;
	onCheckoutOpened?: () => void;
}) {
	const { t } = useTranslation();
	const seats = useCloudSeats(orgId, { onCheckoutOpened });
	const [giving, setGiving] = useState(false);
	const [counting, setCounting] = useState(false);
	const [takingBack, setTakingBack] = useState<CloudCpSeatAssignment | null>(null);
	const [error, setError] = useState<string | null>(null);
	const managing = manage && seats.enabled;
	const summarySeats = (managing ? seats.list.data?.seats : undefined) ?? summary.seats;
	const seatGiving = useSeatGiving(seats, summarySeats, setError);
	if (!seats.featureOn || !summarySeats?.enabled) return null;
	const items = managing ? seats.list.data?.items ?? [] : [];
	const canBuy = managing && summarySeats.canBuy;
	const price = seatPrice(summarySeats, t);

	const takeBack = async (seat: CloudCpSeatAssignment) => {
		setError(null);
		try {
			await seats.release.mutateAsync(seat.id);
		} catch (cause) {
			setError(seatErrorText(cause, t));
		}
	};

	return (
		<SettingsSection title={t("settings.seats.title")} sectionId="seats" grouped>
			<SettingsRow label={t("settings.seats.label")} description={price ? t("settings.seats.detail", { price }) : t("settings.seats.detailNoPrice")}>
				<div className="flex items-center gap-2">
					<span className="text-sm tabular-nums" data-seat-count="">
						{t("settings.seats.count", { assigned: summarySeats.assigned, purchased: summarySeats.purchased })}
					</span>
					{managing && summarySeats.purchased > 0 ? (
						<Button size="sm" variant="secondary" onClick={() => setCounting(true)}>{t("settings.seats.changeCount")}</Button>
					) : null}
					{canBuy ? <Button size="sm" onClick={() => setGiving(true)}>{t("settings.seats.give")}</Button> : null}
				</div>
			</SettingsRow>
			{summarySeats.enforcedFrom ? (
				<p className="settings-content-row text-control leading-4 text-settings-muted">
					{t("settings.seats.enforcedFrom", { date: formatDay(summarySeats.enforcedFrom) })}
				</p>
			) : null}
			{summarySeats.renewing !== undefined && summarySeats.renewsAt ? (
				<p className="settings-content-row text-control leading-4 text-settings-muted" data-seat-renewing="">
					{t("settings.seats.renewing", { seats: summarySeats.renewing, date: formatDay(summarySeats.renewsAt) })}
				</p>
			) : null}
			{summarySeats.cancelAt ? (
				<p className="settings-content-row text-control leading-4 text-settings-muted">
					{t("settings.seats.ends", { date: formatDay(summarySeats.cancelAt) })}
				</p>
			) : null}
			{managing && !summarySeats.canBuy ? (
				<p className="settings-content-row text-control leading-4 text-settings-muted">{t("settings.seats.needsPlan")}</p>
			) : null}
			{managing && seats.list.isError ? (
				<div role="alert" className="settings-content-row flex items-center gap-2 text-control leading-4 text-error">
					<span>{t("settings.seats.listFailed")}</span>
					<Button size="sm" variant="secondary" disabled={seats.list.isFetching} onClick={() => void seats.list.refetch()}>
						{t("settings.seats.retry")}
					</Button>
				</div>
			) : null}
			{items.map((seat) => (
				<SeatRow
					key={seat.id}
					seat={seat}
					busy={seats.assign.isPending || seats.release.isPending}
					onGive={() => seatGiving.request(seatTarget(seat), seatName(seat, t))}
					onTakeBack={() => setTakingBack(seat)}
					canGive={canBuy}
				/>
			))}
			{!manage ? <p className="settings-content-row text-control leading-4 text-settings-muted">{t("settings.seats.adminOnly")}</p> : null}
			{error ? <p role="alert" className="px-1 text-xs text-destructive">{error}</p> : null}
			<GiveSeatDialog
				open={giving && canBuy}
				onOpenChange={setGiving}
				summary={summarySeats}
				price={price}
				give={async (email, confirmPurchase) => {
					if (await seatGiving.give({ email }, confirmPurchase)) setGiving(false);
				}}
				pending={seats.assign.isPending}
				error={error}
			/>
			<SeatCountDialog
				open={counting && managing}
				onOpenChange={setCounting}
				summary={summarySeats}
				price={price}
				refresh={async () => (await seats.list.refetch({ throwOnError: true })).data?.seats}
				save={async (quantity) => {
					await seats.setQuantity.mutateAsync(quantity);
				}}
			/>
			{seatGiving.dialog}
			<ConfirmDialog
				open={takingBack !== null && managing}
				title={t("settings.seats.takeBackTitle", { name: takingBack ? seatName(takingBack, t) : "" })}
				description={takeBackText(takingBack, t)}
				confirmLabel={takingBack?.status === "requested" ? t("settings.seats.decline") : t("settings.seats.takeBack")}
				destructive
				initialFocus="cancel"
				busy={seats.release.isPending}
				onConfirm={() => {
					const seat = takingBack;
					if (seat) void takeBack(seat).then(() => setTakingBack(null));
				}}
				onOpenChange={(open) => { if (!open && !seats.release.isPending) setTakingBack(null); }}
			/>
		</SettingsSection>
	);
}

function SeatRow({ seat, busy, canGive, onGive, onTakeBack }: {
	seat: CloudCpSeatAssignment;
	busy: boolean;
	canGive: boolean;
	onGive: () => void;
	onTakeBack: () => void;
}) {
	const { t } = useTranslation();
	const requested = seat.status === "requested";
	return (
		<SettingsRow label={seatName(seat, t)} description={seatStateText(seat, t)} data-seat={seat.id} data-seat-status={seat.status}>
			<div className="flex items-center gap-1">
				{requested && canGive ? (
					<Button size="sm" variant="secondary" disabled={busy} onClick={onGive}>{t("settings.seats.giveRequested")}</Button>
				) : null}
				<Button size="sm" variant="quiet" disabled={busy} onClick={onTakeBack}>
					{requested ? t("settings.seats.decline") : t("settings.seats.takeBack")}
				</Button>
			</div>
		</SettingsRow>
	);
}

/** Who a seat row is for, to give them the seat. */
export function seatTarget(seat: Pick<CloudCpSeatAssignment, "userId" | "email">): CloudCpSeatTarget {
	return seat.userId ? { userId: seat.userId } : { email: seat.email ?? "" };
}

/** Who the seat is for: their name, else their email. */
export function seatName(seat: Pick<CloudCpSeatAssignment, "name" | "email">, t: TFunction): string {
	return seat.name || seat.email || t("teams.someone");
}

/** A seat's state in words, for its row and for a team member. */
export function seatStateText(seat: CloudCpSeatAssignment, t: TFunction): string {
	if (seat.status === "requested") return t("settings.seats.stateRequested");
	if (seat.status === "pending_payment") return t("settings.seats.statePending");
	if (seat.redundant) return t("settings.seats.stateRedundant");
	if (seat.hasAccess === false) return t("settings.seats.stateNoAccess");
	return t("settings.seats.stateActive");
}

/** What taking a seat back, or declining a request, does to that person. */
export function takeBackText(seat: CloudCpSeatAssignment | null, t: TFunction): string {
	if (seat?.status === "requested") return t("settings.seats.declineBody");
	return seat?.redundant ? t("settings.seats.takeBackBodyRedundant") : t("settings.seats.takeBackBody");
}

/** One seat's price per interval in words; undefined when the control plane could not read it. */
export function seatPrice(seats: CloudCpSeatSummary, t: TFunction): string | undefined {
	// Without an interval the price can't be worded truthfully: it reads as unknown.
	if (seats.unitAmount === undefined || !seats.currency || !seats.interval) return undefined;
	const amount = formatMoney(seats.unitAmount, seats.currency);
	return seats.interval === "year" ? t("settings.seats.perYear", { amount }) : t("settings.seats.perMonth", { amount });
}

/** Giving one more seat buys one: every paid seat is given. */
export function seatPurchaseNeeded(seats: CloudCpSeatSummary): boolean {
	return seats.purchased - seats.assigned <= 0;
}

/**
 * Gives seats, asking first, with the price, whenever giving one buys one
 * (no paid seat is free). A seat from the paid pool is given at once.
 */
export function useSeatGiving(seats: CloudSeats, summary: CloudCpSeatSummary | undefined, onError: (text: string | null) => void) {
	const { t } = useTranslation();
	const [buying, setBuying] = useState<{ target: CloudCpSeatTarget; name: string } | null>(null);
	const [buyError, setBuyError] = useState<string | null>(null);
	/**
	 * Gives target a seat. confirmPurchase only after the price was shown and
	 * agreed to: without it the server buys nothing (a count read earlier may
	 * be stale) and answers SEAT_PURCHASE_UNCONFIRMED.
	 */
	const give = async (target: CloudCpSeatTarget, confirmPurchase: boolean) => {
		onError(null);
		try {
			await seats.assign.mutateAsync({ ...target, ...(confirmPurchase ? { confirmPurchase } : {}) });
			return true;
		} catch (cause) {
			onError(seatErrorText(cause, t));
			return false;
		}
	};
	const confirmBuy = (target: CloudCpSeatTarget, name: string) => {
		setBuyError(null);
		setBuying({ target, name });
	};
	const request = (target: CloudCpSeatTarget, name: string) => {
		if (summary && seatPurchaseNeeded(summary)) {
			confirmBuy(target, name);
			return;
		}
		onError(null);
		seats.assign.mutate(target, {
			onError: (cause) => {
				// The last free seat was given meanwhile: ask before buying one.
				if (seatPurchaseUnconfirmed(cause)) confirmBuy(target, name);
				else onError(seatErrorText(cause, t));
			},
		});
	};
	const price = summary ? seatPrice(summary, t) : undefined;
	const first = summary?.purchased === 0;
	const dialog = (
		<ConfirmDialog
			open={buying !== null && seats.enabled}
			title={t("settings.seats.buyTitle", { name: buying?.name ?? "" })}
			description={price === undefined
				? t("settings.seats.priceUnavailable")
				: first
					? t("settings.seats.buyBodyFirst", { price, name: buying?.name ?? "" })
					: t("settings.seats.buyBodyMore", { price })}
			confirmLabel={t("settings.seats.buy")}
			initialFocus="cancel"
			confirmDisabled={price === undefined}
			busy={seats.assign.isPending}
			error={buyError}
			onConfirm={() => {
				const target = buying?.target;
				if (!target) return;
				setBuyError(null);
				seats.assign.mutate({ ...target, confirmPurchase: true }, {
					onSuccess: () => setBuying(null),
					onError: (cause) => setBuyError(seatErrorText(cause, t)),
				});
			}}
			onOpenChange={(open) => { if (!open && !seats.assign.isPending) setBuying(null); }}
		/>
	);
	return { give, request, dialog };
}

function formatDay(iso: string): string {
	const date = new Date(iso);
	return Number.isNaN(date.getTime()) ? iso : date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

/** Gives a seat to someone by email: a guest of the workspace, or someone added to a team by email. */
function GiveSeatDialog({ open, onOpenChange, summary, price, give, pending, error }: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	summary: CloudCpSeatSummary;
	price: string | undefined;
	give: (email: string, confirmPurchase: boolean) => Promise<void>;
	pending: boolean;
	error: string | null;
}) {
	const { t } = useTranslation();
	const restoreFocus = useRestoreFocusOnClose(open);
	const inputId = useId();
	const [email, setEmail] = useState("");
	const valid = /^[^\s@]+@[^\s@]+$/.test(email.trim());
	const free = summary.purchased - summary.assigned;
	const buys = seatPurchaseNeeded(summary);
	const body = !buys
		? t("settings.seats.giveBodyFree", { free })
		: price === undefined
			? t("settings.seats.priceUnavailable")
			: summary.purchased === 0
				? t("settings.seats.giveBodyFirst", { price })
				: t("settings.seats.giveBodyMore", { price });
	return (
		<Dialog open={open} onOpenChange={(next) => { if (!pending) onOpenChange(next); }}>
			<DialogContent showCloseButton={false} onCloseAutoFocus={restoreFocus}>
				<DialogHeader>
					<DialogTitle>{t("settings.seats.giveTitle")}</DialogTitle>
					<DialogDescription>{body}</DialogDescription>
				</DialogHeader>
				<form className="flex flex-col gap-2" onSubmit={(event) => { event.preventDefault(); if (valid && !pending && !(buys && price === undefined)) void give(email.trim(), buys); }}>
					<label htmlFor={inputId} className="text-xs text-settings-muted">{t("settings.seats.emailLabel")}</label>
					<Input
						id={inputId}
						type="email"
						autoFocus
						value={email}
						placeholder={t("settings.seats.emailPlaceholder")}
						onChange={(event) => setEmail(event.target.value)}
					/>
					{error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
					<DialogFooter>
						<Button type="button" variant="secondary" size="sm" disabled={pending} onClick={() => onOpenChange(false)}>{t("settings.billing.cancel")}</Button>
						<Button type="submit" size="sm" disabled={!valid || pending || (buys && price === undefined)}>
							{pending ? <Loader2 className="size-icon-sm animate-spin" aria-hidden="true" /> : null}
							{buys ? t("settings.seats.buyAndGive") : t("settings.seats.give")}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

/**
 * How many seats the workspace pays for from the next renewal: more than are
 * paid for this period are charged now; fewer take effect at the renewal.
 */
function SeatCountDialog({ open, onOpenChange, summary, price, refresh, save }: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	summary: CloudCpSeatSummary;
	price: string | undefined;
	refresh: () => Promise<CloudCpSeatSummary | undefined>;
	save: (quantity: number) => Promise<void>;
}) {
	const { t } = useTranslation();
	const restoreFocus = useRestoreFocusOnClose(open);
	const inputId = useId();
	const current = summary.renewing ?? summary.purchased;
	const [draft, setDraft] = useState(String(current));
	const [wasOpen, setWasOpen] = useState(open);
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string | null>(null);
	if (open !== wasOpen) {
		setWasOpen(open);
		if (open) {
			setDraft(String(current));
			setError(null);
		}
	}
	const quantity = /^\d+$/.test(draft.trim()) ? Number(draft.trim()) : NaN;
	const buys = Number.isInteger(quantity) ? Math.max(quantity - summary.purchased, 0) : 0;
	// Without buying (seats withdrawn, or no entitled plan) the count can only
	// go down, or stay.
	const valid = Number.isInteger(quantity) && quantity >= summary.assigned && quantity <= 1000 &&
		(summary.canBuy || quantity <= current) && !(buys > 0 && price === undefined);
	const submit = async () => {
		if (!valid || pending) return;
		setPending(true);
		setError(null);
		try {
			// The server charges at once for seats above the paid count: save only if that charge is still the one shown.
			const fresh = await refresh();
			if (!fresh) {
				setError(t("settings.seats.failed"));
				return;
			}
			if (Math.max(quantity - fresh.purchased, 0) !== buys || (buys > 0 && seatPrice(fresh, t) !== price)) {
				setError(t("settings.seats.countChanged"));
				return;
			}
			await save(quantity);
			onOpenChange(false);
		} catch (cause) {
			setError(seatErrorText(cause, t));
		} finally {
			setPending(false);
		}
	};
	const hint = !Number.isInteger(quantity) || quantity < summary.assigned
		? t("settings.seats.countMin", { min: summary.assigned })
		: buys > 0
			? price === undefined ? t("settings.seats.priceUnavailable") : t("settings.seats.countCharge", { added: buys, price })
			: quantity === 0
				? t("settings.seats.countZero")
				: quantity < summary.purchased
					? t("settings.seats.countLower", { seats: quantity, paid: summary.purchased })
					: t("settings.seats.countMin", { min: summary.assigned });
	return (
		<Dialog open={open} onOpenChange={(next) => { if (!pending) onOpenChange(next); }}>
			<DialogContent showCloseButton={false} onCloseAutoFocus={restoreFocus}>
				<DialogHeader>
					<DialogTitle>{t("settings.seats.countTitle")}</DialogTitle>
					<DialogDescription>{t("settings.seats.countBody")}</DialogDescription>
				</DialogHeader>
				<form className="flex flex-col gap-2" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
					<label htmlFor={inputId} className="text-xs text-settings-muted">{t("settings.seats.countLabel")}</label>
					<Input
						id={inputId}
						inputMode="numeric"
						autoFocus
						value={draft}
						aria-invalid={draft !== "" && !valid}
						onChange={(event) => setDraft(event.target.value)}
					/>
					<p className="text-xs tabular-nums text-settings-muted" aria-live="polite" data-seat-count-hint="">{hint}</p>
					{error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
					<DialogFooter>
						<Button type="button" variant="secondary" size="sm" disabled={pending} onClick={() => onOpenChange(false)}>{t("settings.billing.cancel")}</Button>
						<Button type="submit" size="sm" disabled={!valid || pending}>
							{pending ? <Loader2 className="size-icon-sm animate-spin" aria-hidden="true" /> : null}
							{buys > 0 ? t("settings.seats.buyCount") : t("settings.seats.save")}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

/** Refusals the control plane words for the person; anything else reads as a plain failure. */
const WORDED_SEAT_REFUSALS = new Set([
	"SEATS_DISABLED", "SEAT_NOT_NEEDED", "SEAT_ALREADY_ASSIGNED", "SEAT_PAYMENT_FAILED", "SEATS_IN_USE",
	"SEAT_CHECKOUT_OPEN", "SEAT_SUBSCRIPTION_MISSING", "SEATS_UNAVAILABLE", "PLAN_REQUIRED", "ORG_ADMIN_REQUIRED",
	"SEAT_PURCHASE_UNCONFIRMED",
]);

/** The server would have bought a seat the caller did not agree to buy: no paid seat was free after all. */
export function seatPurchaseUnconfirmed(cause: unknown): boolean {
	return cause instanceof CloudCpError && cause.code === "SEAT_PURCHASE_UNCONFIRMED";
}

export function seatErrorText(cause: unknown, t: TFunction): string {
	if (cause instanceof CloudCpError && cause.code && WORDED_SEAT_REFUSALS.has(cause.code) && cause.message) {
		return cause.message;
	}
	return t("settings.seats.failed");
}
