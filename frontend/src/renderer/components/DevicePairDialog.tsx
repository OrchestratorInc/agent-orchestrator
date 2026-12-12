import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { components } from "../../api/schema";
import { apiClient } from "../lib/api-client";
import { apiErrorException } from "../lib/api-error-exception";
import { cn } from "../lib/utils";
import { QrCanvas } from "./settings/QrCanvas";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle, settingsDialogBodyClass, settingsDialogContentClass, settingsDialogFooterClass, settingsDialogHeaderClass } from "./ui/dialog";

type WirelessPairing = components["schemas"]["WirelessPairing"];

/** The side of the pairing code, in CSS px. */
const PAIR_QR_SIZE = 200;

/** Tries to stop a pairing, then waits twice as long before each retry. */
const STOP_ATTEMPTS = 3;
const STOP_RETRY_MS = 500;

/**
 * Stops a pairing on the daemon. A request that fails to get through is tried
 * again a few times: a pairing left running keeps the daemon waiting for a
 * scan until its code expires. An answer, even an error (already gone), ends it.
 */
async function stopPairing(pairingId: string): Promise<void> {
	for (let attempt = 0; attempt < STOP_ATTEMPTS; attempt++) {
		if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, STOP_RETRY_MS * 2 ** (attempt - 1)));
		try {
			await apiClient.DELETE("/api/v1/devices/wireless-pairings/{pairingId}", { params: { path: { pairingId } } });
			return;
		} catch {
			// Not through: tried again.
		}
	}
}

/** A pairing still waiting on the phone: polled until it ends. */
function underWay(pairing: WirelessPairing | undefined): boolean {
	return pairing?.state === "waiting" || pairing?.state === "pairing" || pairing?.state === "connecting";
}

/**
 * Pairs an Android phone over Wireless debugging: a QR code for the phone's
 * Developer options > Wireless debugging > Pair device with QR code, and how
 * pairing with it goes. Closing it before a phone pairs stops the wait.
 */
export function DevicePairDialog({ onClose }: { onClose: () => void }) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const [started, setStarted] = useState<WirelessPairing>();
	const [startError, setStartError] = useState<string>();
	const [attempt, setAttempt] = useState(0);
	// The pairing to stop if the dialog closes first.
	const live = useRef<string | undefined>(undefined);

	useEffect(() => {
		let cancelled = false;
		setStarted(undefined);
		setStartError(undefined);
		void apiClient
			.POST("/api/v1/devices/wireless-pairings")
			.then(({ data, error }) => {
				if (cancelled) {
					// Closed (or asked for a new code) before the daemon answered:
					// stop the pairing it started for this request.
					if (data) void stopPairing(data.pairing.id);
					return;
				}
				if (error) throw apiErrorException(error);
				if (data) {
					live.current = data.pairing.id;
					setStarted(data.pairing);
				}
			})
			.catch((cause: unknown) => {
				if (!cancelled) setStartError(cause instanceof Error ? cause.message : String(cause));
			});
		return () => {
			cancelled = true;
		};
	}, [attempt]);

	// Stop waiting for a scan when the dialog goes away mid-pairing.
	useEffect(
		() => () => {
			const id = live.current;
			if (id) void stopPairing(id);
		},
		[],
	);

	const progress = useQuery({
		queryKey: ["device-pairing", started?.id],
		queryFn: async (): Promise<WirelessPairing> => {
			const { data, error } = await apiClient.GET("/api/v1/devices/wireless-pairings/{pairingId}", { params: { path: { pairingId: started!.id } } });
			// The daemon no longer has this pairing (a newer code replaced it, or
			// the daemon restarted): its code is dead, so it ends here rather than
			// retrying.
			if (error?.code === "DEVICE_PAIRING_NOT_FOUND") return { ...started!, state: "failed", message: t("device.pairUnavailable") };
			if (error) throw apiErrorException(error);
			return data.pairing;
		},
		enabled: started !== undefined,
		refetchInterval: (query) => (underWay(query.state.data ?? started) ? 1_000 : false),
	});
	const pairing = progress.data?.id === started?.id ? (progress.data ?? started) : started;
	const connected = pairing?.state === "connected";
	const ended = pairing?.state === "failed" || pairing?.state === "expired";

	// Paired: the picker lists the phone now rather than at its next poll.
	useEffect(() => {
		if (!connected) return;
		live.current = undefined;
		void queryClient.invalidateQueries({ queryKey: ["devices"] });
	}, [connected, queryClient]);
	useEffect(() => {
		if (ended) live.current = undefined;
	}, [ended]);

	// A check on the pairing that failed: said until the next one gets through,
	// while it is still under way (polling keeps going).
	const checkError = progress.isError && underWay(pairing) ? progress.error.message : undefined;
	const statusLine = startError
		? startError
		: checkError !== undefined
			? t("device.pairCheckFailed", { reason: checkError })
			: !pairing
				? t("device.pairStarting")
				: pairing.state === "waiting"
					? t("device.pairWaiting")
					: pairing.state === "pairing"
						? t("device.pairPairing")
						: pairing.state === "connecting"
							? t("device.pairConnecting")
							: pairing.state === "connected"
								? t("device.pairConnected", { name: pairing.device?.name ?? "" })
								: pairing.state === "expired"
									? t("device.pairExpired")
									: (pairing.message ?? t("device.pairFailed"));
	const failed = startError !== undefined || checkError !== undefined || pairing?.state === "failed";

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
		>
			<DialogContent className={settingsDialogContentClass} showCloseButton={false}>
				<div className={settingsDialogHeaderClass}>
					<DialogTitle className="settings-dialog-title">{t("device.pairTitle")}</DialogTitle>
					<DialogDescription className="text-control leading-4 text-settings-muted">{t("device.pairBody")}</DialogDescription>
				</div>
				<div className={cn(settingsDialogBodyClass, "items-center gap-3")}>
					{/* Dark on white whatever the theme, so the phone's camera reads it. */}
					<div className={cn("rounded-md bg-white p-2", (ended || connected || !pairing) && "opacity-30")}>
						<QrCanvas className="block" showLogo={false} size={PAIR_QR_SIZE} value={pairing?.qr ?? null} data-qr-value={pairing?.qr} />
					</div>
					<p className={cn("text-center text-control", failed ? "text-destructive" : "text-muted-foreground")} role="status">
						{statusLine}
					</p>
				</div>
				<div className={settingsDialogFooterClass}>
					{connected ? (
						<Button onClick={onClose} type="button" variant="primary">
							{t("device.pairDone")}
						</Button>
					) : (
						<>
							<Button onClick={onClose} type="button" variant="secondary">
								{t("confirm.cancel")}
							</Button>
							{ended || startError ? (
								<Button onClick={() => setAttempt((n) => n + 1)} type="button" variant="primary">
									{t("device.pairNewCode")}
								</Button>
							) : null}
						</>
					)}
				</div>
			</DialogContent>
		</Dialog>
	);
}
