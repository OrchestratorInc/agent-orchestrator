import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { aoBridge } from "../lib/bridge";
import { noteCloudSignInLinkPromptShown, noteCloudSignInLinkSubmitted, noteCloudSignInState } from "../lib/cloud-telemetry";
import type { CloudSignInLinkResult, CloudSignInState } from "../../shared/cloud-sign-in";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle, settingsDialogContentClass, settingsDialogFooterClass } from "./ui/dialog";
import { Input } from "./ui/input";

export const LINK_PROMPT_DELAY_MS = 20_000;
/** A return link expires with its PKCE request (cloud-auth.ts PKCE_TTL_MS). */
export const SIGN_IN_WAIT_LIMIT_MS = 10 * 60_000;

type ErrorReason = Exclude<CloudSignInLinkResult, { ok: true }>["reason"];
type Attempt = { startedAt: number; linkPrompt: boolean };

/** Offers to finish a Linux sign-in from its pasted return link when the browser never hands it back. */
export function CloudSignInLinkPrompt() {
	const [attempt, setAttempt] = useState<Attempt | null>(null);
	const [open, setOpen] = useState(false);
	const [browserError, setBrowserError] = useState<{ reason: ErrorReason; at: number } | null>(null);
	const openRef = useRef(false);

	useEffect(
		() =>
			aoBridge.cloud.onSignInState((state: CloudSignInState) => {
				noteCloudSignInState(state);
				if (state.phase === "waiting") {
					setOpen(false);
					setBrowserError(null);
					setAttempt({ startedAt: state.startedAt, linkPrompt: state.linkPrompt });
					return;
				}
				if (state.phase === "completed") {
					setOpen(false);
					setAttempt(null);
					return;
				}
				// A pasted link's failure is shown by the dialog from its own result.
				if (state.source === "paste") return;
				// The browser reached the app, so its hand-off works: an open prompt shows the failure in
				// place of main's dialog, and a prompt not yet shown is not needed. The deadline stays.
				if (openRef.current) setBrowserError({ reason: state.reason, at: Date.now() });
				else setAttempt((current) => (current ? { ...current, linkPrompt: false } : current));
			}),
		[],
	);

	useEffect(() => {
		openRef.current = open;
		aoBridge.cloud.setSignInLinkPromptOpen(open);
	}, [open]);

	useEffect(() => {
		if (attempt === null) return;
		const now = Date.now();
		const show = attempt.linkPrompt ? setTimeout(() => setOpen(true), Math.max(0, attempt.startedAt + LINK_PROMPT_DELAY_MS - now)) : null;
		const expire = setTimeout(() => {
			setOpen(false);
			setAttempt(null);
		}, Math.max(0, attempt.startedAt + SIGN_IN_WAIT_LIMIT_MS - now));
		return () => {
			if (show) clearTimeout(show);
			clearTimeout(expire);
		};
	}, [attempt]);

	const close = useCallback(() => {
		setOpen(false);
		setAttempt(null);
	}, []);

	return open ? <CloudSignInLinkDialog onClose={close} browserError={browserError} /> : null;
}

const ERROR_KEYS = {
	invalid_link: "cloudSignInLink.error.invalidLink",
	already_used: "cloudSignInLink.error.alreadyUsed",
	expired: "cloudSignInLink.error.expired",
	unverified: "cloudSignInLink.error.unverified",
	cancelled: "cloudSignInLink.error.cancelled",
	network: "cloudSignInLink.error.network",
	store_unreadable: "cloudSignInLink.error.storeUnreadable",
	other: "cloudSignInLink.error.other",
} as const satisfies Record<ErrorReason, string>;

export function CloudSignInLinkDialog({
	onClose,
	browserError = null,
}: {
	onClose: () => void;
	browserError?: { reason: ErrorReason; at: number } | null;
}) {
	const { t } = useTranslation();
	const [link, setLink] = useState("");
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<ErrorReason | null>(null);

	useEffect(() => {
		noteCloudSignInLinkPromptShown();
	}, []);

	useEffect(() => {
		if (browserError) setError(browserError.reason);
	}, [browserError]);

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
				showCloseButton={false}
				className={cn(settingsDialogContentClass, "w-[min(480px,calc(100vw-24px))]")}
			>
				<form onSubmit={(event) => void submit(event)}>
					<div className="flex flex-col gap-3 p-5">
						<DialogTitle className="settings-dialog-title text-subtitle">{t("cloudSignInLink.title")}</DialogTitle>
						<DialogDescription className="text-control leading-5 text-muted-foreground">
							{t("cloudSignInLink.description")}
						</DialogDescription>
						<ol className="list-decimal space-y-1 pl-5 text-control leading-5 text-muted-foreground">
							<li>{t("cloudSignInLink.stepFindPage")}</li>
							<li>{t("cloudSignInLink.stepCopy")}</li>
							<li>{t("cloudSignInLink.stepPaste")}</li>
						</ol>
						<Input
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
						/>
						{error ? (
							<p role="alert" className="text-control leading-5 text-error">
								{t(ERROR_KEYS[error])}
							</p>
						) : null}
					</div>
					<div className={cn(settingsDialogFooterClass, "justify-end gap-2 px-3 py-2.5")}>
						<Button type="button" variant="secondary" onClick={onClose}>
							{t("cloudSignInLink.cancel")}
						</Button>
						<Button loading={submitting} loadingLabel={t("cloudSignInLink.finishing")} type="submit" disabled={link.trim() === ""}>
							{t("cloudSignInLink.finish")}
						</Button>
					</div>
				</form>
			</DialogContent>
		</Dialog>
	);
}
