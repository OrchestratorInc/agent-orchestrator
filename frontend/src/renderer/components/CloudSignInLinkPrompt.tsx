import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { aoBridge } from "../lib/bridge";
import { noteCloudSignInLinkPromptShown, noteCloudSignInLinkSubmitted, noteCloudSignInState } from "../lib/cloud-telemetry";
import type { CloudSignInLinkResult, CloudSignInState } from "../../shared/cloud-sign-in";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle, settingsDialogContentClass, settingsDialogFooterClass } from "./ui/dialog";

/**
 * How long a sign-in waits for the browser before the app offers to take its
 * return link by hand. Choosing an account and a second factor fit well within
 * it; a hand-off that worked has long finished by then.
 */
export const LINK_PROMPT_DELAY_MS = 20_000;
/** A sign-in's return link expires with its PKCE request (cloud-auth.ts PKCE_TTL_MS). */
export const SIGN_IN_WAIT_LIMIT_MS = 10 * 60_000;

/**
 * Finishes a Cloud sign-in whose return link never reached the app.
 *
 * The browser's "You're signed in" page hands the sign-in back by opening
 * ao-app://callback?…, which the operating system must route to Orchestrator.
 * Where it cannot (on Linux: a stale or missing link handler, or a browser
 * whose xdg-open fails to launch the app, which then opens an empty browser
 * window instead), the sign-in would never finish. So once a sign-in has waited
 * LINK_PROMPT_DELAY_MS, this asks for the link: the page's "Return to Agent
 * Orchestrator" button carries it, and main handles a pasted one exactly as it
 * would the browser's (cloud:completeSignInLink). Rendered at the app root, so
 * a sign-in started from anywhere is covered.
 */
export function CloudSignInLinkPrompt() {
	const [waitingSince, setWaitingSince] = useState<number | null>(null);
	const [open, setOpen] = useState(false);

	useEffect(
		() =>
			aoBridge.cloud.onSignInState((state: CloudSignInState) => {
				noteCloudSignInState(state);
				if (state.phase === "waiting") {
					setOpen(false);
					setWaitingSince(state.startedAt);
					return;
				}
				setWaitingSince(null);
				// A failure the prompt is showing stays on screen with its own message;
				// a completed sign-in closes it.
				if (state.phase === "completed") setOpen(false);
			}),
		[],
	);

	useEffect(() => {
		if (waitingSince === null) return;
		const now = Date.now();
		const show = setTimeout(() => setOpen(true), Math.max(0, waitingSince + LINK_PROMPT_DELAY_MS - now));
		const expire = setTimeout(() => {
			setOpen(false);
			setWaitingSince(null);
		}, Math.max(0, waitingSince + SIGN_IN_WAIT_LIMIT_MS - now));
		return () => {
			clearTimeout(show);
			clearTimeout(expire);
		};
	}, [waitingSince]);

	const close = useCallback(() => {
		setOpen(false);
		setWaitingSince(null);
	}, []);

	return open ? <CloudSignInLinkDialog onClose={close} /> : null;
}

type ErrorReason = Exclude<CloudSignInLinkResult, { ok: true }>["reason"];

const ERROR_KEYS = {
	invalid_link: "cloudSignInLink.error.invalidLink",
	expired: "cloudSignInLink.error.expired",
	unverified: "cloudSignInLink.error.unverified",
	cancelled: "cloudSignInLink.error.cancelled",
	network: "cloudSignInLink.error.network",
	store_unreadable: "cloudSignInLink.error.storeUnreadable",
	other: "cloudSignInLink.error.other",
} as const satisfies Record<ErrorReason, string>;

export function CloudSignInLinkDialog({ onClose }: { onClose: () => void }) {
	const { t } = useTranslation();
	const [link, setLink] = useState("");
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<ErrorReason | null>(null);

	useEffect(() => {
		noteCloudSignInLinkPromptShown();
	}, []);

	const submit = async (event: FormEvent) => {
		event.preventDefault();
		if (submitting || link.trim() === "") return;
		setSubmitting(true);
		setError(null);
		let result: CloudSignInLinkResult;
		try {
			result = await aoBridge.cloud.completeSignInLink(link);
		} catch {
			result = { ok: false, reason: "other" };
		}
		noteCloudSignInLinkSubmitted(result);
		setSubmitting(false);
		if (result.ok) {
			onClose();
			return;
		}
		setError(result.reason);
	};

	return (
		<Dialog open onOpenChange={(next) => !next && onClose()}>
			<DialogContent
				data-testid="cloud-sign-in-link-dialog"
				className={cn(settingsDialogContentClass, "w-[min(480px,calc(100vw-24px))]")}
			>
				<form onSubmit={(event) => void submit(event)}>
					<div className="flex flex-col gap-3 p-5">
						<DialogTitle className="settings-dialog-title text-base">{t("cloudSignInLink.title")}</DialogTitle>
						<DialogDescription className="text-control leading-5 text-muted-foreground">
							{t("cloudSignInLink.description")}
						</DialogDescription>
						<ol className="list-decimal space-y-1 pl-5 text-control leading-5 text-muted-foreground">
							<li>{t("cloudSignInLink.stepFindPage")}</li>
							<li>{t("cloudSignInLink.stepCopy")}</li>
							<li>{t("cloudSignInLink.stepPaste")}</li>
						</ol>
						<input
							type="text"
							value={link}
							autoFocus
							spellCheck={false}
							autoComplete="off"
							aria-label={t("cloudSignInLink.inputLabel")}
							aria-invalid={error !== null}
							placeholder={t("cloudSignInLink.inputPlaceholder")}
							onChange={(event) => {
								setLink(event.target.value);
								setError(null);
							}}
							className="h-8 w-full rounded-md border border-transparent bg-input/50 px-3 text-control outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30"
						/>
						{error ? (
							<p role="alert" className="text-control leading-5 text-error">
								{t(ERROR_KEYS[error])}
							</p>
						) : null}
					</div>
					<div className={cn(settingsDialogFooterClass, "justify-end gap-2 px-3 py-2.5")}>
						<Button type="button" variant="ghost" onClick={onClose}>
							{t("cloudSignInLink.cancel")}
						</Button>
						<Button type="submit" disabled={submitting || link.trim() === ""}>
							{submitting ? t("cloudSignInLink.finishing") : t("cloudSignInLink.finish")}
						</Button>
					</div>
				</form>
			</DialogContent>
		</Dialog>
	);
}
