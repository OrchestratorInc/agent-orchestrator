import { useDocumentVisible } from "../lib/document-visibility";
import { uiUsage, useTelemetrySurface } from "../lib/ui-usage-telemetry";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { LoaderCircle } from "@/components/app-icons";
import { cancelWaitingMove, useMoveStore, type MoveState } from "../lib/move-runner";
import { type GlobalToast as Toast, useUiStore } from "../stores/ui-store";
import { useMoveStepText } from "./MoveBanner";
import { type ToastItem, ToastStack } from "./ui/toast-stack";
import { useNotificationsRevampEnabled } from "../lib/notifications-revamp";
import { LegacyGlobalToast } from "./LegacyGlobalToast";
import { useNotificationBellAnchor } from "../lib/notification-bell-anchor";

const TOAST_DISMISS_MS = 3_500;
const ERROR_TOAST_DISMISS_MS = 8_000;

/** Every app toast. The deck is part of the Notifications revamp; without it the toasts keep their earlier look. */
export function GlobalToast() {
	return useNotificationsRevampEnabled() ? <ToastDeck /> : <LegacyGlobalToast />;
}

/**
 * Every app toast, in one deck that comes out of the notification bell where
 * it is (the sidebar's footer or rail, or the top bar), or sits in the center
 * panel's bottom-right corner while no bell is on screen.
 */
function ToastDeck() {
	const { t } = useTranslation();
	const toasts = useUiStore((state) => state.globalToasts);
	const anchor = useNotificationBellAnchor();
	const dismissGlobalToast = useUiStore((state) => state.dismissGlobalToast);
	// A deck being read (pointed at or open) does not time out meanwhile.
	const [paused, setPaused] = useState(false);
	// Moves no open session shows: their progress is a card in the deck instead.
	const { moves, shown } = useMoveStore();
	// A move card closed with × stays closed for that move.
	const [hiddenMoves, setHiddenMoves] = useState<ReadonlySet<string>>(() => new Set());
	// Once that move ends, a later move of the same session shows its card again.
	useEffect(() => {
		setHiddenMoves((current) => {
			const next = new Set([...current].filter((key) => moves[key]?.phase === "waiting" || moves[key]?.phase === "moving"));
			return next.size === current.size ? current : next;
		});
	}, [moves]);
	const background = Object.entries(moves).filter(([key, move]) =>
		(move.phase === "waiting" || move.phase === "moving") && !(shown[key] > 0) && !hiddenMoves.has(key));

	if (toasts.length === 0 && background.length === 0) return null;

	// Oldest first: a move sits behind the toasts that arrive while it runs.
	const moveItems: ToastItem[] = background.map(([key, move]) => ({
		id: `move:${key}`,
		title: move.title ?? t("moveSession.moving", { host: move.targetLabel }),
		help: <MoveStep move={move} />,
		art: { kind: "node", node: <LoaderCircle aria-hidden="true" className="size-icon-sm animate-spin text-status-working" /> },
		action: move.phase === "waiting" ? { label: t("moveSession.cancelMove"), run: () => cancelWaitingMove(key) } : undefined,
		onDismiss: () => setHiddenMoves((current) => new Set(current).add(key)),
	}));

	const items: ToastItem[] = [...moveItems, ...toasts.map((toast): ToastItem => ({
		id: toast.dedupeKey ?? String(toast.nonce),
		// A replacement under the same key is a new card in the same place, so a
		// close still running on the old one can only dismiss the old nonce.
		version: toast.nonce,
		title: toast.title,
		help: toast.body,
		tone: toast.tone,
		art: toast.art,
		compact: toast.compact,
		action: toast.action
			? {
					label: toast.action.label,
					busy: toast.action.busy,
					run: () => {
						toast.action?.run();
						if (!toast.action?.keepOpen) dismissGlobalToast(toast.nonce);
					},
				}
			: undefined,
		onOpen: toast.onOpen
			? () => {
					toast.onOpen?.();
					dismissGlobalToast(toast.nonce);
				}
			: undefined,
		onDismiss: () => {
			uiUsage.dismissed("toast");
			toast.onDismiss?.();
			dismissGlobalToast(toast.nonce);
		},
	}))];

	return (
		<>
			{toasts.map((toast) => <ToastTimer key={toast.nonce} toast={toast} paused={paused} />)}
			<ToastStack items={items} anchor={anchor} label={t("notify.title")} expandLabel={t("shortcut.showAllNotifications")} onPausedChange={setPaused}
				onDismissAll={() => {
					uiUsage.dismissed("toast");
					for (const toast of toasts) {
						toast.onDismiss?.();
						dismissGlobalToast(toast.nonce);
					}
					setHiddenMoves((current) => new Set([...current, ...background.map(([key]) => key)]));
				}} />
		</>
	);
}

/** Where a move is going and the step it is on. */
function MoveStep({ move }: { move: MoveState }) {
	const { t } = useTranslation();
	const step = useMoveStepText(move);
	const moving = t("moveSession.moving", { host: move.targetLabel });
	return <>{move.title ? `${moving} · ${step}` : step}</>;
}

/** Times one toast out, unless the deck is open. Renders nothing. */
function ToastTimer({ toast, paused }: { toast: Toast; paused: boolean }) {
	const dismissGlobalToast = useUiStore((state) => state.dismissGlobalToast);
	useTelemetrySurface("toast");
	const dismissMs = toast.durationMs ?? (toast.tone === "error" ? ERROR_TOAST_DISMISS_MS : TOAST_DISMISS_MS);
	// A hidden window (minimized, covered, locked) holds the timer too, so a
	// toast is still there to read when the app comes back.
	const visible = useDocumentVisible();
	useEffect(() => {
		if (paused || !visible || dismissMs === 0) return;
		const timer = window.setTimeout(() => dismissGlobalToast(toast.nonce), dismissMs);
		return () => window.clearTimeout(timer);
	}, [dismissGlobalToast, dismissMs, paused, toast.nonce, visible]);
	return null;
}
