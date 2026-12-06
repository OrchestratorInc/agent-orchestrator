import { KeyRound } from "@/components/app-icons";
import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import type { ApprovalDecision, PendingApproval } from "../../lib/approvals";
import type { AoBridge } from "../../../preload";
import { aoBridge } from "../../lib/bridge";
import { sessionUiKey } from "../../lib/hosts";
import { rememberSavedLogin, savedLoginFor } from "../../lib/login-request-saves";
import { useUiStore } from "../../stores/ui-store";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { approvalTimeLeft, useNow } from "./ApprovalPrompt";

type Step = "choose" | "save" | "type";

function originOf(url: string | undefined): string {
	try {
		return url ? new URL(url).origin : "";
	} catch {
		return "";
	}
}

function hostOf(origin: string): string {
	try {
		return new URL(origin).host;
	} catch {
		return origin;
	}
}

/** Electron prefixes main-process errors with IPC plumbing; keep the reason. */
function vaultError(reason: unknown, fallback: string): string {
	if (!(reason instanceof Error)) return fallback;
	const match = /Error invoking remote method '[^']+': (?:Error: )?(.*)$/.exec(reason.message);
	return match?.[1] || reason.message || fallback;
}

/**
 * An agent needs a login the vault does not have. The user saves one, signs
 * in in the Browser panel themselves, or denies. The login goes from this form
 * straight into the desktop vault: the daemon and the agent only learn which
 * choice was made, and the agent's command then fills the saved login.
 *
 * Escape denies from the first step and steps back from the others, so a
 * half-typed login is never lost to a stray keystroke.
 */
export function LoginRequestCard({
	request,
	onDecide,
	busy = false,
	error,
	more = 0,
}: {
	request: PendingApproval;
	onDecide: (decision: ApprovalDecision, itemId?: string) => void;
	busy?: boolean;
	error?: string;
	/** Further requests queued behind this one. */
	more?: number;
}) {
	const { t } = useTranslation();
	const now = useNow();
	const id = useId();
	const ref = useRef<HTMLDivElement>(null);
	const usernameRef = useRef<HTMLInputElement>(null);
	// A card remounted after a save reopens on the locked form, ready to resend.
	const [step, setStep] = useState<Step>(() => (savedLoginFor(request.id) ? "save" : "choose"));
	const [username, setUsername] = useState("");
	const [password, setPassword] = useState("");
	const [saving, setSaving] = useState(false);
	const [saveError, setSaveError] = useState<string>();
	// The vault item saved for this request. If sending the decision fails,
	// the retry sends only the decision, so the vault never gets a duplicate,
	// even when the card remounts in another host meanwhile.
	const [savedId, setSavedId] = useState<string | undefined>(() => savedLoginFor(request.id));
	const setInspectorView = useUiStore((state) => state.setInspectorView);
	const setInspectorOpen = useUiStore((state) => state.setInspectorOpen);
	const origin = request.origin || originOf(request.url);
	const host = hostOf(origin);
	const vault = (aoBridge as Partial<AoBridge>).vault;
	// The vault is this computer's; a remote host's session cannot use it.
	const canSave = Boolean(vault && origin && !request.hostId);
	const pending = busy || saving;

	useEffect(() => {
		const node = ref.current;
		// Take focus only when nothing else has it, so typing elsewhere continues.
		if (node && (document.activeElement === document.body || !document.activeElement)) node.focus();
	}, [request.id]);

	useEffect(() => {
		if (step === "save") usernameRef.current?.focus();
	}, [step]);

	const back = () => {
		setSaveError(undefined);
		setStep("choose");
		ref.current?.focus();
	};

	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (pending || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.key !== "Escape") return;
		event.preventDefault();
		if (step === "choose") onDecide("deny");
		else back();
	};

	const typeInPanel = () => {
		const key = sessionUiKey(request.sessionId, request.hostId);
		setInspectorView(key, "browser");
		setInspectorOpen(key, true);
		setStep("type");
	};

	const save = async (event: FormEvent) => {
		event.preventDefault();
		if (pending) return;
		if (savedId) {
			onDecide("login-saved", savedId);
			return;
		}
		// A username is optional: some sites sign in with a password alone.
		if (!vault || !password) return;
		setSaving(true);
		setSaveError(undefined);
		try {
			const saved = await vault.save({
				origins: [origin],
				username,
				password,
				// The session's project only; a session with no project fills
				// only logins every project may use.
				allowedProjects: request.projectId ? [request.projectId] : [],
			});
			rememberSavedLogin(request.id, saved.id);
			setSavedId(saved.id);
			setPassword("");
			onDecide("login-saved", saved.id);
		} catch (reason) {
			setSaveError(vaultError(reason, t("approvals.loginRequest.saveFailed")));
		} finally {
			setSaving(false);
		}
	};

	return (
		<div
			ref={ref}
			role="alertdialog"
			tabIndex={-1}
			aria-label={t("approvals.loginRequest.region")}
			aria-describedby={request.reason ? `${id}-reason` : undefined}
			data-testid="login-request"
			data-approval-id={request.id}
			onKeyDown={onKeyDown}
			className="cursor-chat-activity-panel rounded-lg border border-border px-3 py-2.5 outline-none"
		>
			<div className="flex items-center gap-3">
				<span className="grid size-10 shrink-0 place-items-center rounded-md border border-border/70 bg-background/45" aria-hidden="true">
					<KeyRound className="size-icon-md text-muted-foreground" />
				</span>
				<div className="min-w-0 flex-1">
					<p className="break-words text-sm leading-[1.4] text-foreground/90" data-testid="approval-action">
						{request.action}
					</p>
					<p className="mt-0.5 truncate text-xs text-muted-foreground" title={request.url}>
						{t("approvals.loginRequest.label")}
						{host ? <> · {host}</> : null}
					</p>
					{request.reason ? <p id={`${id}-reason`} className="sr-only">{request.reason}</p> : null}
				</div>
			</div>

			{step === "save" ? (
				<form className="mt-2.5 flex flex-col gap-2" onSubmit={save} data-testid="login-request-form">
					<p className="text-xs text-muted-foreground">{t("approvals.loginRequest.saveHint", { host })}</p>
					<div className="flex flex-col gap-1">
						<Label htmlFor={`${id}-username`}>{t("approvals.loginRequest.username")}</Label>
						<Input
							ref={usernameRef}
							id={`${id}-username`}
							autoComplete="off"
							spellCheck={false}
							value={username}
							disabled={pending || Boolean(savedId)}
							onChange={(event) => setUsername(event.target.value)}
						/>
					</div>
					<div className="flex flex-col gap-1">
						<Label htmlFor={`${id}-password`}>{t("approvals.loginRequest.password")}</Label>
						<Input
							id={`${id}-password`}
							type="password"
							autoComplete="off"
							value={password}
							disabled={pending || Boolean(savedId)}
							onChange={(event) => setPassword(event.target.value)}
						/>
					</div>
					{saveError ? (
						<p role="alert" className="text-xs leading-snug text-destructive">
							{saveError}
						</p>
					) : null}
					<div className="flex flex-wrap items-center gap-1.5">
						<Countdown expiresAt={request.expiresAt} now={now} more={more} />
						<span className="flex-1" />
						<Button type="button" variant="secondary" size="sm" shape="pill" disabled={pending || Boolean(savedId)} onClick={back}>
							{t("approvals.loginRequest.back")}
						</Button>
						<Button type="submit" variant="primary" size="sm" shape="pill" disabled={pending || (!savedId && !password)}>
							{t("approvals.loginRequest.save")}
						</Button>
					</div>
				</form>
			) : null}

			{step === "type" ? (
				<div className="mt-2.5 flex flex-col gap-2">
					<p className="text-xs text-muted-foreground">{t("approvals.loginRequest.typeHint", { host })}</p>
					<div className="flex flex-wrap items-center gap-1.5">
						<Countdown expiresAt={request.expiresAt} now={now} more={more} />
						<span className="flex-1" />
						<Button type="button" variant="secondary" size="sm" shape="pill" disabled={pending} onClick={back}>
							{t("approvals.loginRequest.back")}
						</Button>
						<Button type="button" variant="primary" size="sm" shape="pill" disabled={pending} onClick={() => onDecide("signed-in")}>
							{t("approvals.loginRequest.done")}
						</Button>
					</div>
				</div>
			) : null}

			{error ? (
				<p role="alert" className="mt-2 text-xs leading-snug text-destructive">
					{t("approvals.decisionFailed", { message: error })}
				</p>
			) : null}

			{step === "choose" ? (
				<div className="mt-2 flex flex-wrap items-center gap-1.5">
					<Countdown expiresAt={request.expiresAt} now={now} more={more} />
					{/* The buttons wrap as one right-aligned group in a narrow column. */}
					<div className="ml-auto flex items-center gap-1.5">
						<Button type="button" variant="secondary" size="sm" shape="pill" disabled={pending} onClick={() => onDecide("deny")}>
							{t("approvals.deny")}
							<kbd className="rounded-full bg-foreground/10 px-1.5 py-0.5 font-sans text-caption leading-none text-muted-foreground">
								Esc
							</kbd>
						</Button>
						<Button type="button" variant="secondary" size="sm" shape="pill" disabled={pending} onClick={typeInPanel}>
							{t("approvals.loginRequest.typeIt")}
						</Button>
						{canSave ? (
							<Button type="button" variant="primary" size="sm" shape="pill" disabled={pending} onClick={() => setStep("save")}>
								{t("approvals.loginRequest.saveLogin")}
							</Button>
						) : null}
					</div>
				</div>
			) : null}
		</div>
	);
}

function Countdown({ expiresAt, now, more }: { expiresAt: string; now: number; more: number }) {
	const { t } = useTranslation();
	return (
		<span className="shrink-0 whitespace-nowrap text-xs tabular-nums text-muted-foreground" data-testid="approval-countdown">
			{t("approvals.loginRequest.expiresIn", { time: approvalTimeLeft(expiresAt, now) })}
			{more > 0 ? <> · {t("approvals.more", { count: more })}</> : null}
		</span>
	);
}
