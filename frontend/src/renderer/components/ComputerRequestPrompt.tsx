import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
	COMPUTER_REQUESTS_FALLBACK_POLL_MS, COMPUTER_SIGN_IN_POLL_MS, computerRequestDetails, nextComputerRequest, signInLinkSite, signInPending,
	type ComputerRequest, type ComputerSignInLink,
} from "../../../../packages/shared/cloud/computer-requests";
import { visibleText } from "../../../../packages/shared/cloud/visible-text";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import { useCloudCp } from "../hooks/useCloudCp";
import { useEdgeFade } from "../hooks/useEdgeFade";
import { aoBridge } from "../lib/bridge";
import { answerComputerRequest, computerSignInLink, getComputerRequest, listComputerRequests } from "../lib/computer-requests";
import { computerRequestQueryKey, computerRequestsQueryKey, useComputerRequestsLive } from "../lib/computer-request-events";
import { openLinkInSystemBrowser } from "../lib/external-link-policy";
import { useUiStore } from "../stores/ui-store";
import { CloudMark } from "./CloudMark";
import { Button } from "./ui/button";

const NOTIFICATION_CHARS = 500;
/** Longer than a double-click, so its second click never answers what the first one brought up. */
const SETTLE_MS = 700;

/**
 * Asks the owner to allow one exact task a Cloud session wants to run on one of
 * their machines, this one or another. Never takes focus, so typing can't
 * answer it.
 */
export function ComputerRequestPrompt() {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const { ready, baseUrl, userId } = useCloudCp();
	const listKey = computerRequestsQueryKey(baseUrl, userId);
	const live = useComputerRequestsLive(baseUrl, userId);
	const inRail = !useUiStore((state) => state.isSidebarOpen);
	const requests = useQuery({
		queryKey: listKey,
		queryFn: () => listComputerRequests(baseUrl, userId),
		enabled: ready && userId !== "",
		refetchInterval: ({ state }) => ((live ? state.status === "success" && state.data !== null : state.data === null) ? false : COMPUTER_REQUESTS_FALLBACK_POLL_MS),
		refetchIntervalInBackground: true,
	});
	const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
	const [aside, setAside] = useState<ReadonlySet<string>>(new Set());
	const [chosen, setChosen] = useState<string>();
	const open = (ready ? requests.data ?? [] : []).filter((request) => request.state === "waiting" || (request.state === "allowed" && !hidden.has(request.id)));

	const notified = useRef(new Set<string>());
	useEffect(() => {
		for (const request of requests.data ?? []) {
			if (request.state !== "waiting" || notified.current.has(request.id)) continue;
			notified.current.add(request.id);
			void aoBridge.notifications.show({
				id: `computer-request:${request.id}`,
				title: t("computerRequest.title", { name: visibleText(request.sessionName), computer: visibleText(request.computer) }),
				body: `“${visibleText(request.text.slice(0, NOTIFICATION_CHARS))}”`,
				type: "needs_input",
			});
		}
	}, [requests.data, t]);

	if (!open.length) return null;
	const fresh = open.filter((request) => !aside.has(request.id));
	const current = open.find((request) => request.id === chosen) ?? nextComputerRequest(fresh);
	if (!current) {
		return createPortal(
			// oxlint-disable-next-line shadcn/no-arbitrary-values -- the toasts' layer, above dialogs
			<div data-browser-native-overlay="true" data-state="open" className="above-sidebar-footer fixed left-3 z-[calc(var(--z-overlay)+1)] rounded-panel border border-border-strong bg-settings-menu p-1 shadow-lg">
				<Button type="button" size="sm" variant="ghost" aria-label={t("computerRequest.waiting", { total: open.length })} title={t("computerRequest.waiting", { total: open.length })} onClick={() => setAside(new Set())}>
					{inRail && <span className="hidden md:inline">{open.length}</span>}
					<span className={inRail ? "md:hidden" : undefined}>{t("computerRequest.waiting", { total: open.length })}</span>
				</Button>
			</div>,
			document.body,
		);
	}
	const index = open.indexOf(current);
	return (
		<ComputerRequestCard
			key={current.id}
			request={current}
			baseUrl={baseUrl}
			account={userId}
			index={index}
			total={open.length}
			onNext={() => setChosen(open[(index + 1) % open.length].id)}
			onLater={() => {
				setChosen(undefined);
				setAside(new Set(open.map((request) => request.id)));
			}}
			onChanged={() => {
				setChosen(undefined);
				return queryClient.invalidateQueries({ queryKey: listKey });
			}}
			onHide={() => setHidden((ids) => new Set([...ids, current.id]))}
		/>
	);
}

function ComputerRequestCard({ request: listed, baseUrl, account, index, total, onNext, onLater, onChanged, onHide }: {
	request: ComputerRequest;
	baseUrl: string;
	account: string;
	index: number;
	total: number;
	onNext: () => void;
	onLater: () => void;
	onChanged: () => Promise<unknown>;
	onHide: () => void;
}) {
	const { t } = useTranslation();
	const text = useRef<HTMLDivElement>(null);
	useEdgeFade(text);
	const [readToEnd, setReadToEnd] = useState(false);
	const checkRead = () => {
		const element = text.current;
		if (element && element.scrollHeight - element.clientHeight - element.scrollTop <= 2) setReadToEnd(true);
	};
	useLayoutEffect(() => {
		if (!text.current) return;
		checkRead();
		const observer = new ResizeObserver(checkRead);
		observer.observe(text.current);
		return () => observer.disconnect();
	}, []);
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const [link, setLink] = useState<ComputerSignInLink>();
	const [refusedSignedOut, setRefusedSignedOut] = useState(false);
	const checksSignIn = listed.signedOut || refusedSignedOut;
	const told = useComputerRequestsLive(baseUrl, account);
	const live = useQuery({
		queryKey: computerRequestQueryKey(baseUrl, account, listed.id),
		queryFn: () => getComputerRequest(baseUrl, account, listed.id),
		refetchInterval: ({ state }) => (link && signInPending(state.data) ? COMPUTER_SIGN_IN_POLL_MS
			: told && state.status === "success" ? false : COMPUTER_REQUESTS_FALLBACK_POLL_MS),
	});
	const { refetch } = live;
	useEffect(() => {
		const check = () => void refetch();
		window.addEventListener("focus", check);
		return () => window.removeEventListener("focus", check);
	}, [refetch]);
	const offline = live.data?.offline === true;
	const signedOut = checksSignIn && (live.data?.signedOut ?? true);
	const outcome = live.data?.signIn;
	const site = link && signInLinkSite(link);

	const answer = useMutation({
		mutationFn: (allow: boolean) => answerComputerRequest(baseUrl, account, listed, allow),
		onSuccess: ({ told }) => {
			if (!told) showGlobalToast(t("cloudAccess.notTold"), t("cloudAccess.notToldBody"), "error");
		},
		onError: (error) => {
			if (error instanceof AoError && error.code === "HOST_SIGNED_OUT") setRefusedSignedOut(true);
			else showGlobalToast(t("computerRequest.answerFailed"), error.message, "error");
		},
		onSettled: onChanged,
	});
	const signIn = useMutation({
		mutationFn: () => computerSignInLink(baseUrl, account, listed.id),
		onSuccess: setLink,
		onSettled: () => live.refetch(),
	});

	const allowed = listed.state === "allowed";
	const computer = visibleText(listed.computer);
	const title = t("computerRequest.title", { name: visibleText(listed.sessionName), computer });
	const details = visibleText(computerRequestDetails(listed));
	const target = visibleText(listed.target);
	const task = visibleText(listed.text);
	const hiddenText = [listed.text, listed.target, listed.sessionName, listed.computer, computerRequestDetails(listed)].some((given) => visibleText(given) !== given);
	const failed = outcome === "wrong_account" ? t("computerRequest.wrongAccount")
		: outcome === "expired" ? t("computerRequest.linkExpired")
			: outcome === "failed" ? t("computerRequest.signInFailed") : undefined;
	const waitingForSignIn = link && site && signedOut && !failed;
	const step = `${listed.state}:${signedOut}:${Boolean(waitingForSignIn)}`;
	const [settledStep, setSettledStep] = useState<string>();
	useEffect(() => {
		const timer = setTimeout(() => setSettledStep(step), SETTLE_MS);
		return () => clearTimeout(timer);
	}, [step]);
	const settling = settledStep !== step;
	return (
		<section
			data-browser-native-overlay="true"
			data-state="open"
			aria-label={title}
			// oxlint-disable-next-line shadcn/no-arbitrary-values -- the toasts' layer, above dialogs, and never taller than the window
			className="animate-in fade-in-0 slide-in-from-bottom-1 duration-moderate fixed bottom-3 left-3 z-[calc(var(--z-overlay)+1)] flex max-h-[calc(100dvh-1.5rem)] w-96 flex-col gap-3 overflow-y-auto rounded-panel border border-border-strong bg-settings-menu p-3 text-sm shadow-lg"
		>
			<div role="status" className="flex items-start gap-2.5">
				<CloudMark />
				<div className="flex min-w-0 flex-1 flex-col gap-0.5">
					<p className="font-medium text-foreground">{title}</p>
					<p className="truncate text-xs text-muted-foreground" title={listed.hostId}>{t("computerRequest.where", { project: visibleText(listed.projectName), host: listed.hostId })}</p>
				</div>
			</div>
			{total > 1 ? (
				<div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
					<p>{t("computerRequest.position", { index: index + 1, total })}</p>
					<Button type="button" size="sm" variant="ghost" disabled={settling || answer.isPending} onClick={onNext}>{t("computerRequest.next")}</Button>
				</div>
			) : null}
			<div className="flex min-h-24 flex-col gap-1">
				<p className="text-xs text-muted-foreground">
					{t(listed.action === "start" ? "computerRequest.start" : "computerRequest.message", { target })}
				</p>
				{details ? <p className="break-words text-xs text-muted-foreground">{details}</p> : null}
				<blockquote className="flex min-h-0 flex-col border-l-2 border-border-strong pl-2.5">
					<div ref={text} onScroll={checkRead} className="edge-fade harness-list-scrollbar max-h-80 min-h-0 overflow-y-auto overscroll-contain pr-2">
						<p className="whitespace-pre-wrap break-words text-foreground">{task}</p>
					</div>
				</blockquote>
				{readToEnd || allowed ? null : <p className="text-xs leading-snug text-warning">{t("computerRequest.readToEnd")}</p>}
			</div>
			{hiddenText ? <p role="alert" className="text-xs leading-snug text-warning">{t("computerRequest.hiddenText", { computer })}</p> : null}
			{listed.outsideFeedback ? <p className="text-xs leading-snug text-warning">{t("cloudAccess.outsideFeedback")}</p> : null}
			{waitingForSignIn ? (
				<div className="flex flex-col gap-1 text-xs leading-snug text-muted-foreground">
					<p>{t("computerRequest.checkCode", { site })}</p>
					<p className="select-text font-mono text-base text-foreground">{link.code}</p>
					<p>{t("computerRequest.anyDevice")}</p>
				</div>
			) : (
				<p className="text-xs leading-snug text-muted-foreground">
					{t(allowed ? offline ? "computerRequest.allowedOffline" : "computerRequest.allowed"
						: signedOut ? "computerRequest.signedOut" : offline ? "computerRequest.offline" : "computerRequest.scope", { computer })}
				</p>
			)}
			{failed ? <p role="alert" className="text-xs leading-snug text-error">{failed}</p> : null}
			{link && !site ? <p role="alert" className="text-xs leading-snug text-error">{t("computerRequest.signInFailed")}</p> : null}
			{signIn.error ? <p role="alert" className="text-xs leading-snug text-error">{signIn.error.message}</p> : null}
			<div className="flex flex-wrap justify-end gap-2">
				{allowed ? <Button type="button" size="sm" variant="ghost" disabled={settling} onClick={onHide}>{t("computerRequest.hide")}</Button>
					: <Button type="button" size="sm" variant="ghost" disabled={settling || answer.isPending} onClick={onLater}>{t("computerRequest.later")}</Button>}
				<Button type="button" size="sm" variant={allowed ? "secondary" : "ghost"} disabled={settling || answer.isPending} onClick={() => answer.mutate(false)}>
					{t(allowed ? "computerRequest.withdraw" : "cloudAccess.deny")}
				</Button>
				{waitingForSignIn ? (
					<>
						<Button type="button" size="sm" variant="secondary" disabled={settling} onClick={() => void aoBridge.clipboard.writeText(link.url)}>{t("computerRequest.copyLink")}</Button>
						<Button type="button" size="sm" variant="accent" disabled={settling} onClick={() => openLinkInSystemBrowser(link.url)}>{t("computerRequest.openLink")}</Button>
					</>
				) : signedOut ? (
					<Button type="button" size="sm" variant="accent" disabled={settling || signIn.isPending} onClick={() => signIn.mutate()}>{t("computerRequest.getLink")}</Button>
				) : allowed ? null : (
					<Button type="button" size="sm" variant="accent" disabled={settling || !readToEnd || answer.isPending} onClick={() => answer.mutate(true)}>{t("computerRequest.allowOnce")}</Button>
				)}
			</div>
		</section>
	);
}
