import { useEffect, useId, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { ParseKeys, TFunction } from "i18next";
import { ExternalLink, KeyRound, LoaderCircle, Lock, TriangleAlert } from "@/components/app-icons";
import { signInLinkOf, signInShortName as shortName } from "../../../../packages/shared/cloud/sign-in-link";
import { useCloudCp } from "../hooks/useCloudCp";
import { useCloudSessionLive } from "../hooks/useCloudSessionLive";
import { aoBridge } from "../lib/bridge";
import { CloudCpError } from "../lib/cloud-cp";
import type { CloudCpSessionSignIn, CloudCpSessionSignInList, CloudCpSignInStep } from "../lib/cloud-cp/types";
import { describeCloudError } from "../lib/cloud-error-copy";
import { cn } from "../lib/utils";
import { SignInScreen } from "./SignInScreen";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogTitle,
	settingsDialogBodyClass,
	settingsDialogContentClass,
	settingsDialogFooterClass,
	settingsDialogHeaderClass,
} from "./ui/dialog";
import { Label } from "./ui/label";

const POLL_MS = 3_000;
const RETRY_MS = 30_000;

const WARNINGS: Record<string, ParseKeys> = {
	powerful_account: "signIns.warning.powerfulAccount",
	untrusted_program: "signIns.warning.untrustedProgram",
	orchestrator_account: "signIns.warning.orchestratorAccount",
};
const PROBLEMS: Record<string, ParseKeys> = {
	not_private: "signIns.problem.notPrivate",
	timed_out: "signIns.problem.timedOut",
	nothing_found: "signIns.problem.nothingFound",
	own_orchestrator_account: "signIns.problem.ownOrchestratorAccount",
	load_failed: "signIns.problem.loadFailed",
};
const NOT_SAVED: Record<string, ParseKeys> = {
	signed_out: "signIns.notSaved.signedOut",
	too_big: "signIns.notSaved.tooBig",
};

const canSignIn = (signIn: CloudCpSessionSignIn) => signIn.state === "asked" && signIn.problem !== "not_private";
const problemText = (problem: string, t: TFunction) => t(PROBLEMS[problem] ?? "signIns.problem.windowFailed");

type View = "waiting" | "window" | "check" | "keepsPassword" | "notSaved" | "problem" | "late" | "closed";

function viewOf(signIn: CloudCpSessionSignIn): View {
	switch (signIn.state) {
		case "opening":
		case "saving":
		case "loading":
			return "waiting";
		case "open":
			return "window";
		case "checking":
			return signIn.notSaved === "keeps_password" ? "keepsPassword" : "check";
		case "asked":
			return signIn.problem ? "problem" : "closed";
		case "signed_in":
			// The person already agreed to a kept password not being saved.
			return signIn.notSaved && signIn.notSaved !== "keeps_password" ? "notSaved" : "closed";
		default:
			return "closed";
	}
}

const isWithAgent = (signIn: CloudCpSessionSignIn) => signIn.state === "loading" || signIn.state === "signed_in";
const windowIsOpen = (signIn: CloudCpSessionSignIn) => ["opening", "open", "saving", "checking"].includes(signIn.state);

/**
 * What the session's agent asked its person to sign in to: a card above the
 * chat box for each, and the private window they sign in in, here or
 * (inBrowser) on a page in any browser. Only the person who started the session
 * gets any (version comes with their live state).
 */
type SessionSignInsProps = { orgId: string; sessionId: string; version?: string; inBrowser?: boolean };

export function SessionSignIns(props: SessionSignInsProps) {
	const { userId } = useCloudCp(Boolean(props.version), { bindAccount: true });
	return userId ? <AccountSignIns key={userId} userId={userId} {...props} /> : null;
}

/** The same above a session's terminal, which has no chat to carry its live state. */
export function TerminalSignIns({ orgId, sessionId, inBrowser }: Omit<SessionSignInsProps, "version">) {
	const version = useCloudSessionLive(orgId, sessionId, true)?.signInsVersion;
	return (
		<div className="shrink-0 *:rounded-none">
			<SessionSignIns inBrowser={inBrowser} orgId={orgId} sessionId={sessionId} version={version} />
		</div>
	);
}

function AccountSignIns({ userId, orgId, sessionId, version, inBrowser = false }: SessionSignInsProps & { userId: string }) {
	const { t } = useTranslation();
	const [seen, setSeen] = useState(version);
	if (version && version !== seen) setSeen(version);
	const { client, baseUrl, ready } = useCloudCp(Boolean(seen), { bindAccount: true });
	const queryClient = useQueryClient();
	const [shown, setShown] = useState<{ id: string; windowId?: string }>();
	const [gaveUp, setGaveUp] = useState<string>();
	const queryKey = ["cloud-session-sign-ins", baseUrl, userId, orgId, sessionId];
	const list = useQuery<CloudCpSessionSignInList>({
		queryKey,
		enabled: ready && Boolean(seen),
		refetchInterval: ({ state }) => shown || gaveUp ? POLL_MS : state.status === "error" ? RETRY_MS : false,
		queryFn: ({ signal }) => client.listSessionSignIns(orgId, sessionId, { signal }),
	});
	const readAgain = async () => {
		await queryClient.cancelQueries({ queryKey });
		await queryClient.invalidateQueries({ queryKey });
	};
	const readAgainRef = useRef(readAgain);
	readAgainRef.current = readAgain;
	const readVersion = useRef(seen);
	useEffect(() => {
		if (readVersion.current && readVersion.current !== seen) void readAgainRef.current();
		readVersion.current = seen;
	}, [seen]);
	const step = useMutation({
		mutationFn: ({ id, step: body }: { id: string; step: CloudCpSignInStep }) => client.stepSessionSignIn(orgId, sessionId, id, body),
		onSuccess: async (next, { step: { action } }) => {
			await queryClient.cancelQueries({ queryKey });
			queryClient.setQueryData<CloudCpSessionSignInList>(queryKey, (current) => ({
				signIns: (current?.signIns ?? list.data?.signIns ?? []).map((one) => one.id === next.id ? next : one),
			}));
			if (action === "open") setShown((current) => current?.id === next.id ? { id: next.id, windowId: next.windowId } : current);
		},
		onSettled: () => queryClient.invalidateQueries({ queryKey }),
	});

	const authorize = useMutation({
		mutationFn: async ({ id }: CloudCpSessionSignIn) => aoBridge.app.openExternal(signInLinkOf(baseUrl, await client.createSignInLink(orgId, sessionId, id))),
		onSettled: () => void queryClient.invalidateQueries({ queryKey }),
	});

	const signIns = list.data?.signIns ?? [];
	const givenUp = signIns.find((one) => one.id === gaveUp);
	const late = givenUp && isWithAgent(givenUp) ? givenUp : undefined;
	const withheld = Boolean(givenUp && !late && !windowIsOpen(givenUp) && !step.isPending);
	const open = late ?? signIns.find((one) => one.id === shown?.id);
	const replaced = Boolean(shown?.windowId && open?.windowId && shown.windowId !== open.windowId);
	const starting = step.isPending && step.variables.step.action === "open";
	const failure = step.error ? describeCloudError(step.error, t, t("signIns.failed")).summary : undefined;
	const linkFailure = authorize.error instanceof CloudCpError ? describeCloudError(authorize.error, t, t("signIns.failed")).summary : authorize.error ? t("signIns.failed") : undefined;
	const neverOpened = Boolean(failure) && step.variables?.step.action === "open";
	const view: View = !open ? "closed" : late ? "late" : starting ? "waiting" : replaced ? "closed" : neverOpened ? "problem" : viewOf(open);
	useEffect(() => {
		if (view === "closed") setShown(undefined);
	}, [view]);
	useEffect(() => {
		if (withheld) setGaveUp(undefined);
	}, [withheld]);

	const show = (next?: { id: string; windowId?: string }) => {
		setGaveUp(undefined);
		setShown(next);
	};
	const start = (id: string) => {
		authorize.reset();
		show({ id });
		step.mutate({ id, step: { action: "open" } });
	};

	return (
		<>
			{signIns.filter((one) => one.state === "asked" || windowIsOpen(one)).map((one) => (
				<SignInCard
					key={one.id}
					signIn={one}
					busy={step.isPending || authorize.isPending}
					failure={(authorize.variables?.id === one.id ? linkFailure : undefined) ?? (!shown && step.variables?.id === one.id ? failure : undefined)}
					openedInBrowser={authorize.isSuccess && authorize.variables.id === one.id && (windowIsOpen(one) || authorize.variables.updatedAt === one.updatedAt)}
					onAuthorize={inBrowser ? () => authorize.mutate(one) : undefined}
					onContinue={() => {
						step.reset();
						show({ id: one.id, windowId: one.windowId });
					}}
					onDecline={() => {
						setGaveUp(one.id);
						step.mutate({ id: one.id, step: { action: "decline" } });
					}}
					onOpen={() => start(one.id)}
				/>
			))}
			{open && view !== "closed" ? (
				<SignInDialog
					key={open.id}
					busy={step.isPending}
					failure={failure}
					screen={(props) => <SignInScreen key={view} baseUrl={baseUrl} orgId={orgId} sessionId={sessionId} signInId={open.id} {...props} />}
					signIn={open}
					view={view}
					onAgain={() => start(open.id)}
					onGiveUp={() => {
						setShown(undefined);
						setGaveUp(open.id);
						step.mutate({ id: open.id, step: { action: "close" } });
					}}
					onHide={() => {
						step.reset();
						show();
					}}
					onStep={(body) => step.mutate({ id: open.id, step: body })}
				/>
			) : null}
		</>
	);
}

function SignInWarnings({ warnings }: { warnings: string[] }) {
	const { t } = useTranslation();
	return warnings.filter((warning) => Object.hasOwn(WARNINGS, warning)).map((warning) => (
		<p key={warning} className="flex min-w-0 items-start gap-1.5 text-foreground">
			<TriangleAlert aria-hidden="true" className="mt-px size-icon-sm shrink-0 text-caution" />
			<span className="min-w-0 text-pretty">{t(WARNINGS[warning]!)}</span>
		</p>
	));
}

function SignInCard({ signIn, busy, failure, openedInBrowser, onAuthorize, onContinue, onDecline, onOpen }: {
	signIn: CloudCpSessionSignIn;
	busy: boolean;
	failure?: string;
	openedInBrowser: boolean;
	/** Opens the sign-in in the person's own browser, where the control plane can. */
	onAuthorize?: () => void;
	onContinue: () => void;
	onDecline: () => void;
	onOpen: () => void;
}) {
	const { t } = useTranslation();
	const titleId = useId();
	const started = windowIsOpen(signIn);
	const possible = started || canSignIn(signIn);
	const here = { onClick: started ? onContinue : onOpen, label: t(started ? "signIns.card.continue" : onAuthorize ? "signIns.card.signInHere" : "signIns.card.signIn") };
	return (
		<section
			aria-labelledby={titleId}
			data-composer-notice="request"
			data-testid="sign-in-card"
			className="flex min-w-0 flex-wrap items-start gap-2 rounded-t-(--radius-chat-composer) border-b border-border bg-surface px-3 py-2.5 text-xs"
		>
			<KeyRound aria-hidden="true" className="mt-px size-icon-sm shrink-0 text-muted-foreground" />
			<div className="flex min-w-64 flex-1 flex-col gap-1">
				<p id={titleId} className="break-words font-medium text-foreground">{t("signIns.card.title", { name: signIn.name })}</p>
				{signIn.reason ? <p className="break-words text-muted-foreground">{t("signIns.card.reason", { reason: signIn.reason })}</p> : null}
				{signIn.replacesSaved ? <p className="text-muted-foreground">{t("signIns.card.replacesSaved")}</p> : null}
				{signIn.problem && !started && !openedInBrowser ? <p className="text-pretty text-foreground">{problemText(signIn.problem, t)}</p> : null}
				{possible ? (
					<>
						<p className="text-pretty text-muted-foreground">{openedInBrowser ? t("signIns.card.inBrowser") : started ? t("signIns.card.started") : t(signIn.warnings.includes("untrusted_program") ? "signIns.card.noteUntrusted" : "signIns.card.note", { name: shortName(signIn) })}</p>
						<SignInWarnings warnings={signIn.warnings} />
					</>
				) : null}
				{failure ? <p role="alert" className="text-destructive">{failure}</p> : null}
			</div>
			<div className="ml-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-2">
				<Button type="button" variant="secondary" size="sm" disabled={busy} onClick={onDecline}>{t("signIns.card.notNow")}</Button>
				{possible ? <Button type="button" variant={onAuthorize ? "secondary" : "accent"} size="sm" disabled={busy} onClick={here.onClick}>{here.label}</Button> : null}
				{possible && onAuthorize ? (
					<Button type="button" variant="accent" size="sm" className="min-w-0 max-w-full" disabled={busy} onClick={onAuthorize}>
						<span className="min-w-0 truncate">{t("signIns.card.authorize", { name: shortName(signIn) })}</span>
						<ExternalLink aria-hidden="true" className="size-icon-sm shrink-0" />
					</Button>
				) : null}
			</div>
		</section>
	);
}

const WAITING: Partial<Record<CloudCpSessionSignIn["state"], ParseKeys>> = {
	saving: "signIns.window.saving",
	loading: "signIns.window.loading",
};

function SignInDialog({ busy, failure, screen, signIn, view, onAgain, onGiveUp, onHide, onStep }: {
	busy: boolean;
	failure?: string;
	screen: (props: Pick<ComponentProps<typeof SignInScreen>, "hintId" | "onLeave" | "onPage" | "onShown">) => ReactNode;
	signIn: CloudCpSessionSignIn;
	view: Exclude<View, "closed">;
	onAgain: () => void;
	/** Asks the control plane to close the window, and hides the dialog. */
	onGiveUp: () => void;
	onHide: () => void;
	onStep: (step: CloudCpSignInStep) => void;
}) {
	const { t } = useTranslation();
	const saveId = useId();
	const [save, setSave] = useState(false);
	const [page, setPage] = useState("");
	const [shown, setShown] = useState(false);
	const hintId = useId();
	const footerRef = useRef<HTMLDivElement>(null);
	const leaveScreen = () => (document.getElementById(saveId) ?? footerRef.current?.querySelector<HTMLElement>("button:enabled"))?.focus();
	const live = view === "window" || view === "check";
	const name = shortName(signIn);
	const windowId = signIn.windowId ?? "";
	const handedOver = signIn.state === "loading";
	const untrusted = signIn.warnings.includes("untrusted_program");
	const [accepted, setAccepted] = useState(false);
	const held = live && untrusted && !accepted;
	const caution = live && untrusted && (held || view === "window");
	const over = view === "notSaved" || view === "problem" || view === "late" || handedOver;
	const giveUp = over ? onHide : onGiveUp;
	const button = (label: string, variant: "accent" | "secondary", onClick: () => void, enabled = true) => (
		<Button type="button" variant={variant} disabled={busy || !enabled} onClick={onClick}>{label}</Button>
	);
	const words = {
		waiting: { title: t("signIns.window.title", { name }), about: t(WAITING[signIn.state] ?? "signIns.window.opening") },
		window: { title: t("signIns.window.title", { name }), about: t(untrusted ? "signIns.warning.untrustedProgram" : "signIns.window.private") },
		check: held
			? { title: t("signIns.window.title", { name }), about: t("signIns.warning.untrustedProgram") }
			: { title: t("signIns.check.title"), about: t("signIns.check.about", { name }) },
		keepsPassword: { title: t("signIns.keepsPassword.title", { name }), about: t("signIns.keepsPassword.about") },
		notSaved: { title: t("signIns.notSaved.title"), about: `${t(NOT_SAVED[signIn.notSaved ?? ""] ?? "signIns.notSaved.failed")} ${t("signIns.notSaved.nextTime")}` },
		problem: { title: t("signIns.problem.title", { name }), about: failure ?? problemText(signIn.problem ?? "", t) },
		late: { title: t("signIns.late.title"), about: `${t("signIns.late.about", { name })}${signIn.saved ? ` ${t("signIns.late.saved")}` : ""}` },
	}[view];

	return (
		<Dialog open onOpenChange={(next) => { if (!next) giveUp(); }}>
			<DialogContent
				size={live && !held ? "artifact" : "default"}
				// oxlint-disable-next-line shadcn/require-static-classes -- the shared frame every section dialog uses
				className={live && !held ? undefined : settingsDialogContentClass}
				data-testid="sign-in-dialog"
				showCloseButton={false}
				onEscapeKeyDown={(event) => { if (live) event.preventDefault(); }}
				onInteractOutside={(event) => event.preventDefault()}
			>
				<header className={settingsDialogHeaderClass}>
					<DialogTitle className="break-words">{words.title}</DialogTitle>
					<DialogDescription>
						<span className="flex items-center gap-1.5 text-pretty">
							{view === "waiting" ? <LoaderCircle aria-hidden="true" className="size-icon-sm shrink-0 animate-spin motion-reduce:animate-none" /> : null}
							{caution ? <TriangleAlert aria-hidden="true" className="size-icon-sm shrink-0 text-caution" /> : view === "window" ? <Lock aria-hidden="true" className="size-icon-sm shrink-0" /> : null}
							<span>{words.about}</span>
						</span>
					</DialogDescription>
				</header>
				{live && !held ? (
					<>
						<div className="flex min-w-0 shrink-0 items-baseline gap-2 border-b border-border px-(--size-modal-padding) py-2 text-xs text-muted-foreground">
							{page ? (
								<>
									{t("signIns.window.page")}
									<span className="min-w-0 truncate font-mono text-foreground" data-testid="sign-in-page">{page}</span>
								</>
							) : null}
							<span id={hintId} className="ml-auto shrink-0">{t("signIns.window.keyboard")}</span>
						</div>
						{screen({ hintId, onLeave: leaveScreen, onPage: setPage, onShown: setShown })}
					</>
				) : null}
				{view === "window" && !held ? (
					<div className={cn(settingsDialogBodyClass, "shrink-0 gap-2 border-t border-border text-xs text-muted-foreground")}>
						{untrusted ? null : (
							<div className="flex items-start gap-2">
								<Checkbox id={saveId} checked={save} onCheckedChange={(checked) => setSave(checked === true)} />
								<div className="flex min-w-0 flex-col gap-0.5">
									<Label htmlFor={saveId}>{t("signIns.window.save")}</Label>
									<p>{t("signIns.window.saveHint")}</p>
								</div>
							</div>
						)}
						<p>{t("signIns.window.actsAsYou", { name })}{untrusted ? "" : ` ${t("signIns.window.passwordHint")}`}</p>
						{signIn.kind === "website" ? <p>{t("signIns.window.passkeys")}</p> : null}
						<SignInWarnings warnings={signIn.warnings.filter((warning) => warning !== "untrusted_program")} />
						{signIn.problem && !busy ? (
							<p role="alert" className="flex min-w-0 items-start gap-1.5 text-foreground">
								<TriangleAlert aria-hidden="true" className="mt-px size-icon-sm shrink-0 text-caution" />
								<span className="min-w-0 text-pretty">{problemText(signIn.problem, t)}</span>
							</p>
						) : null}
					</div>
				) : null}
				{failure && view !== "problem" && view !== "late" ? <p role="alert" className="shrink-0 border-t border-border px-(--size-modal-padding) py-2 text-pretty text-xs text-destructive">{failure}</p> : null}
				<div ref={footerRef} className={settingsDialogFooterClass}>
					{view === "waiting" ? button(t(handedOver ? "common.close" : "confirm.cancel"), "secondary", giveUp) : null}
					{held ? <>{button(t("confirm.cancel"), "secondary", giveUp)}{button(t("signIns.card.continue"), "accent", () => setAccepted(true))}</> : null}
					{view === "window" && !held ? <>{button(t("confirm.cancel"), "secondary", giveUp)}{button(t("signIns.window.done"), "accent", () => onStep({ action: "finish", windowId, save: save && !untrusted }))}</> : null}
					{view === "check" && !held ? <>{button(t("confirm.cancel"), "secondary", giveUp)}{button(t("signIns.check.no"), "secondary", () => onStep({ action: "check", windowId, signedIn: false }))}{button(t("signIns.check.yes"), "accent", () => onStep({ action: "check", windowId, signedIn: true }), shown)}</> : null}
					{view === "keepsPassword" ? <>{button(t("signIns.keepsPassword.no"), "secondary", giveUp)}{button(t("signIns.keepsPassword.yes"), "accent", () => onStep({ action: "allow", windowId }))}</> : null}
					{view === "late" ? button(t("common.close"), "accent", onHide) : null}
					{view === "notSaved" ? button(t("signIns.notSaved.ok"), "accent", onHide) : null}
					{view === "problem" ? <>{button(t("common.close"), "secondary", onHide)}{canSignIn(signIn) ? button(t("signIns.problem.again"), "accent", onAgain) : null}</> : null}
				</div>
			</DialogContent>
		</Dialog>
	);
}
