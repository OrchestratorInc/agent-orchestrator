import { useDocumentVisible } from "../lib/document-visibility";
import { uiUsage, useTelemetrySurface } from "../lib/ui-usage-telemetry";
import { useEffect, useState, type ReactNode } from "react";
import { AlertTriangle, Check, LoaderCircle } from "@/components/app-icons";
import { useTranslation } from "react-i18next";
import { cancelWaitingMove, useMoveStore, type MoveState } from "../lib/move-runner";
import { type GlobalToast as Toast, useUiStore } from "../stores/ui-store";
import { useMoveStepText } from "./MoveBanner";
import { CloseButton } from "./ui/close-button";
import { Button } from "./ui/button";

const TOAST_DISMISS_MS = 3_500;
const ERROR_TOAST_DISMISS_MS = 8_000;

/** The toasts as they were before the Notifications revamp (lib/notifications-revamp). */
export function LegacyGlobalToast() {
	const toasts = useUiStore((state) => state.globalToasts);
	// Moves no open session shows: their progress lives here instead.
	const { moves, shown } = useMoveStore();
	const background = Object.entries(moves).filter(([key, move]) => (move.phase === "waiting" || move.phase === "moving") && !(shown[key] > 0));

	if (toasts.length === 0 && background.length === 0) return null;

	return (
		<>
			<GlobalToastStack placement="top-center" toasts={toasts.filter((toast) => toast.placement === "top-center")} />
			<GlobalToastStack placement="bottom-center" toasts={toasts.filter((toast) => toast.placement === "bottom-center")} />
			<GlobalToastStack
				placement="bottom-right"
				toasts={toasts.filter((toast) => !toast.placement || toast.placement === "bottom-right")}
				leading={background.map(([key, move]) => <MoveToast key={key} moveKey={key} move={move} />)}
			/>
		</>
	);
}

function GlobalToastStack({ placement, toasts, leading = [] }: { placement: NonNullable<Toast["placement"]>; toasts: Toast[]; leading?: ReactNode[] }) {
	if (toasts.length === 0 && leading.length === 0) return null;
	return (
		<div
			className={`pointer-events-none fixed z-[calc(var(--z-overlay)+1)] flex max-w-[calc(100vw-24px)] gap-2 ${
				placement === "top-center" ? "w-[min(360px,calc(100vw-24px))] items-stretch left-1/2 top-12 max-h-[184px] -translate-x-1/2 flex-col overflow-y-auto overscroll-contain" : placement === "bottom-center" ? "left-1/2 bottom-3 -translate-x-1/2 w-max items-center flex-col-reverse" : "w-[min(360px,calc(100vw-24px))] items-stretch right-3 bottom-3 flex-col-reverse"
			}`}
			data-browser-native-overlay="true"
			data-state="open"
		>
			{leading}
			{toasts.slice().reverse().map((toast) => <GlobalToastItem key={toast.nonce} toast={toast} />)}
		</div>
	);
}

/** A move running while its session is not on screen: which session, where to, and the step it is on. */
function MoveToast({ moveKey: key, move }: { moveKey: string; move: MoveState }) {
	const { t } = useTranslation();
	const step = useMoveStepText(move);
	const moving = t("moveSession.moving", { host: move.targetLabel });
	return (
		<section
			role="status"
			aria-live="polite"
			className="toast-enter pointer-events-auto flex items-start gap-3 rounded-welcome-panel border border-(--color-border-overlay) bg-[var(--color-bg-import-modal)] px-3.5 py-3 text-xs shadow-[var(--shadow-import-modal)]"
			data-move-toast=""
		>
			<LoaderCircle aria-hidden="true" className="mt-0.5 size-icon-sm shrink-0 animate-spin text-[var(--color-status-working)]" />
			<div className="min-w-0 flex-1">
				<p className="truncate font-medium text-(--color-text-import-title)">{move.title ?? moving}</p>
				<p className="mt-0.5 truncate text-[var(--color-text-import-muted)]">{move.title ? `${moving} · ${step}` : step}</p>
			</div>
			{move.phase === "waiting" ? (
				<Button type="button" variant="ghost" size="xs" className="-my-1 font-medium" onClick={() => cancelWaitingMove(key)}>
					{t("moveSession.cancelMove")}
				</Button>
			) : null}
		</section>
	);
}

function GlobalToastItem({ toast }: { toast: Toast }) {
	const { t } = useTranslation();
	const [exiting, setExiting] = useState(false);
	const dismissGlobalToast = useUiStore((state) => state.dismissGlobalToast);
	useTelemetrySurface("toast");
	const isError = toast.tone === "error";
	const isSuccess = toast.tone === "success";
	const dismissMs = toast.durationMs ?? (isError ? ERROR_TOAST_DISMISS_MS : TOAST_DISMISS_MS);
	// Hovering or focusing a toast pauses its timer so it can be read and acted on.
	const [paused, setPaused] = useState(false);
	// A hidden window (minimized, covered, locked) holds the timer too, so a
	// toast is still there to read when the app comes back.
	const visible = useDocumentVisible();

	useEffect(() => {
		if (paused || !visible || dismissMs === 0) return;
		const exitTimer = window.setTimeout(() => setExiting(true), Math.max(0, dismissMs - 180));
		const dismissTimer = window.setTimeout(() => dismissGlobalToast(toast.nonce), dismissMs);
		return () => {
			window.clearTimeout(exitTimer);
			window.clearTimeout(dismissTimer);
		};
	}, [dismissGlobalToast, dismissMs, paused, toast.nonce, visible]);

	const runAction = () => {
		toast.action?.run();
		dismissGlobalToast(toast.nonce);
	};

	if (toast.compact) {
		return (
			<section
				aria-live={isError ? "assertive" : "polite"}
				className={`${exiting ? "toast-exit" : "toast-enter"} group pointer-events-auto flex items-center gap-2.5 rounded-welcome-panel border border-(--color-border-overlay) bg-[var(--color-bg-import-modal)] py-2.5 pr-2 pl-3 text-xs shadow-[var(--shadow-import-modal)]`}
				role={isError ? "alert" : "status"}
				data-global-toast=""
				data-compact=""
				onMouseEnter={() => setPaused(true)}
				onMouseLeave={() => setPaused(false)}
				onFocus={() => setPaused(true)}
				onBlur={() => setPaused(false)}
			>
				{isError ? <AlertTriangle aria-hidden="true" className="size-icon-md shrink-0 text-error" /> : null}
				<div className="min-w-0 flex-1 py-0.5">
					<p className="truncate font-medium text-(--color-text-import-title) group-focus-within:whitespace-normal group-hover:whitespace-normal">{toast.title}</p>
					{toast.body ? (
						<div className="grid grid-rows-[0fr] transition-[grid-template-rows] duration-normal group-focus-within:grid-rows-[1fr] group-hover:grid-rows-[1fr] motion-reduce:transition-none" data-toast-body="">
							<div className="min-h-0 overflow-hidden">
								<p className="mt-1 wrap-break-word text-pretty text-[var(--color-text-import-muted)]">{toast.body}</p>
							</div>
						</div>
					) : null}
				</div>
				{toast.action ? (
					<CloseButton aria-label={toast.action.label} onClick={runAction} size="icon-xs" data-toast-action="" />
				) : (
					<CloseButton aria-label={t("shortcut.dismissNotification")} onClick={() => dismissGlobalToast(toast.nonce)} size="icon-xs" />
				)}
			</section>
		);
	}

	return (
		<section
			aria-live={isError ? "assertive" : "polite"}
			className={`${exiting ? "toast-exit" : "toast-enter"} pointer-events-auto flex rounded-welcome-panel ${isSuccess ? "items-center gap-2 px-3 py-2" : isError ? "items-center gap-2.5 py-2.5 pr-2 pl-3" : "items-start gap-3 px-3.5 py-3"} text-xs shadow-[var(--shadow-import-modal)] ${
				isError ? "border border-(--color-border-overlay) bg-(--popover) text-(--popover-foreground)" : "border border-(--color-border-overlay) bg-[var(--color-bg-import-modal)]"
			}`}
			role={isError ? "alert" : "status"}
			data-global-toast=""
			data-telemetry-surface="toast"
			onMouseEnter={() => setPaused(true)}
			onMouseLeave={() => setPaused(false)}
			onFocus={() => setPaused(true)}
			onBlur={() => setPaused(false)}
		>
			{isError && <AlertTriangle aria-hidden="true" className="size-icon-md shrink-0 text-error" />}
			{isSuccess && <Check aria-hidden="true" className="size-icon-md shrink-0 text-success" />}
			<div className="min-w-0 flex-1">
				<p title={isError ? toast.title : undefined} className={`font-medium ${isError ? "line-clamp-4 wrap-anywhere text-control leading-4" : "wrap-break-word text-(--color-text-import-title)"}`}>{toast.title}</p>
				{toast.body ? <p className="mt-0.5 wrap-break-word text-pretty text-[var(--color-text-import-muted)]">{toast.body}</p> : null}
			</div>
			{toast.action ? (
				<Button
					type="button"
					variant="ghost"
					size="xs"
					onClick={runAction}
					className={isError ? undefined : "-my-1 font-medium"}
					data-telemetry-id="toast.action"
					data-toast-action=""
				>
					{toast.action.label}
				</Button>
			) : null}
			{toast.dismissible ? (
				<CloseButton
					aria-label={t("shortcut.dismissNotification")}
					data-telemetry-id="toast.dismiss"
					onClick={() => {
						uiUsage.dismissed("toast");
						dismissGlobalToast(toast.nonce);
					}}
					size="icon-xs"
				/>
			) : null}
		</section>
	);
}
