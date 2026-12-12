import { Loader2 } from "@/components/app-icons";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { useCloudSeats } from "../../hooks/useCloudSeats";
import { formatMoney } from "../../lib/cloud-billing-format";
import { CloudCpError } from "../../lib/cloud-cp/errors";
import type { CloudCpBillingSummary, CloudCpSeatAssignment, CloudCpSeatSummary } from "../../lib/cloud-cp/types";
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
	const listed = seats.list.data?.seats;
	const summarySeats = listed ?? summary.seats;
	if (!summarySeats?.enabled) return null;
	const items = seats.list.data?.items ?? [];
	const canBuy = manage && summarySeats.canBuy;
	const price = seatPrice(summarySeats, t);

	const give = async (target: { userId?: string; email?: string }) => {
		setError(null);
		try {
			await seats.assign.mutateAsync(target);
			return true;
		} catch (cause) {
			setError(seatErrorText(cause, t));
			return false;
		}
	};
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
					{manage && summarySeats.purchased > 0 ? (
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
			{summarySeats.cancelAt ? (
				<p className="settings-content-row text-control leading-4 text-settings-muted">
					{t("settings.seats.ends", { date: formatDay(summarySeats.cancelAt) })}
				</p>
			) : null}
			{manage && !summarySeats.canBuy ? (
				<p className="settings-content-row text-control leading-4 text-settings-muted">{t("settings.seats.needsPlan")}</p>
			) : null}
			{items.map((seat) => (
				<SeatRow
					key={seat.id}
					seat={seat}
					busy={seats.assign.isPending || seats.release.isPending}
					onGive={() => void give(seat.userId ? { userId: seat.userId } : { email: seat.email })}
					onTakeBack={() => setTakingBack(seat)}
					canGive={canBuy}
				/>
			))}
			{!manage ? <p className="settings-content-row text-control leading-4 text-settings-muted">{t("settings.seats.adminOnly")}</p> : null}
			{error ? <p role="alert" className="px-1 text-xs text-destructive">{error}</p> : null}
			<GiveSeatDialog
				open={giving}
				onOpenChange={setGiving}
				summary={summarySeats}
				price={price}
				give={async (email) => {
					if (await give({ email })) setGiving(false);
				}}
				pending={seats.assign.isPending}
				error={error}
			/>
			<SeatCountDialog
				open={counting}
				onOpenChange={setCounting}
				summary={summarySeats}
				save={async (quantity) => {
					await seats.setQuantity.mutateAsync(quantity);
				}}
			/>
			<ConfirmDialog
				open={takingBack !== null}
				title={t("settings.seats.takeBackTitle", { name: takingBack ? seatName(takingBack, t) : "" })}
				description={takingBack?.status === "requested" ? t("settings.seats.declineBody") : t("settings.seats.takeBackBody")}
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

function seatPrice(seats: CloudCpSeatSummary, t: TFunction): string | undefined {
	if (seats.unitAmount === undefined || !seats.currency) return undefined;
	const amount = formatMoney(seats.unitAmount, seats.currency);
	return seats.interval === "year" ? t("settings.seats.perYear", { amount }) : t("settings.seats.perMonth", { amount });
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
	give: (email: string) => Promise<void>;
	pending: boolean;
	error: string | null;
}) {
	const { t } = useTranslation();
	const inputId = useId();
	const [email, setEmail] = useState("");
	const valid = /^[^\s@]+@[^\s@]+$/.test(email.trim());
	const free = summary.purchased - summary.assigned;
	const body = free > 0
		? t("settings.seats.giveBodyFree", { free })
		: summary.purchased === 0
			? t("settings.seats.giveBodyFirst", { price: price ?? "" })
			: t("settings.seats.giveBodyMore", { price: price ?? "" });
	return (
		<Dialog open={open} onOpenChange={(next) => { if (!pending) onOpenChange(next); }}>
			<DialogContent showCloseButton={false}>
				<DialogHeader>
					<DialogTitle>{t("settings.seats.giveTitle")}</DialogTitle>
					<DialogDescription>{body}</DialogDescription>
				</DialogHeader>
				<form className="flex flex-col gap-2" onSubmit={(event) => { event.preventDefault(); if (valid && !pending) void give(email.trim()); }}>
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
						<Button type="submit" size="sm" disabled={!valid || pending}>
							{pending ? <Loader2 className="size-icon-sm animate-spin" aria-hidden="true" /> : null}
							{t("settings.seats.give")}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

/** How many seats the workspace pays for: more are charged now, fewer from the next invoice. */
function SeatCountDialog({ open, onOpenChange, summary, save }: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	summary: CloudCpSeatSummary;
	save: (quantity: number) => Promise<void>;
}) {
	const { t } = useTranslation();
	const inputId = useId();
	const [draft, setDraft] = useState(String(summary.purchased));
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const quantity = /^\d+$/.test(draft.trim()) ? Number(draft.trim()) : NaN;
	const valid = Number.isInteger(quantity) && quantity >= summary.assigned && quantity <= 1000;
	const submit = async () => {
		if (!valid || pending) return;
		setPending(true);
		setError(null);
		try {
			await save(quantity);
			onOpenChange(false);
		} catch (cause) {
			setError(seatErrorText(cause, t));
		} finally {
			setPending(false);
		}
	};
	return (
		<Dialog open={open} onOpenChange={(next) => { if (!pending) { onOpenChange(next); if (next) setDraft(String(summary.purchased)); } }}>
			<DialogContent showCloseButton={false}>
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
					<p className="text-xs tabular-nums text-settings-muted" aria-live="polite">
						{quantity === 0 && summary.assigned === 0 ? t("settings.seats.countZero") : t("settings.seats.countMin", { min: summary.assigned })}
					</p>
					{error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
					<DialogFooter>
						<Button type="button" variant="secondary" size="sm" disabled={pending} onClick={() => onOpenChange(false)}>{t("settings.billing.cancel")}</Button>
						<Button type="submit" size="sm" disabled={!valid || pending}>
							{pending ? <Loader2 className="size-icon-sm animate-spin" aria-hidden="true" /> : null}
							{t("settings.seats.save")}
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
]);

export function seatErrorText(cause: unknown, t: TFunction): string {
	if (cause instanceof CloudCpError && cause.code && WORDED_SEAT_REFUSALS.has(cause.code) && cause.message) {
		return cause.message;
	}
	return t("settings.seats.failed");
}
