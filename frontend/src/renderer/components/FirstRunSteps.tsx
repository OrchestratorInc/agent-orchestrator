import { DialogDescription, DialogTitle } from "./ui/dialog";
import { ChevronLeft, FolderClosed, MessageSquarePlus } from "@/components/app-icons";
import { motion, useReducedMotion } from "motion/react";
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import aoMascot from "../../../assets/ao-mascot.svg";
import { agentLabel } from "../lib/agent-options";
import { type ImportCandidate, sessionImportPreviewQuery, useImportableAgents, useImportOfferShown } from "../lib/session-import";
import { preloadGitHubRepos } from "./GitHubRepoPicker";
import { AgentAvatar } from "./AgentAvatar";
import { FolderImport } from "./SessionImportDialog";
import { Button } from "./ui/button";
import { CloseButton } from "./ui/close-button";
import { Input } from "./ui/input";
import { Pressable } from "./ui/pressable";
import { MOTION_S } from "@/lib/motion";

/** Header shared by the steps after the welcome screen: back, title and subtext, close. */
function FirstRunHeader({ onBack, onClose, disabled, title, description }: { onBack: () => void; onClose: () => void; disabled?: boolean; title: string; description: string }) {
	const { t } = useTranslation();
	return (
		<div className="relative flex shrink-0 items-center gap-3 px-4 pt-3">
			<Button type="button" variant="secondary" size="icon" aria-label={t("createProject.cloneBack")} disabled={disabled} onClick={onBack}>
				<ChevronLeft className="size-icon-md" aria-hidden="true" />
			</Button>
			<div className="min-w-0 flex-1 pr-8">
				<DialogTitle className="text-balance text-dialog-title font-semibold text-[var(--color-text-import-title)]">{title}</DialogTitle>
				<DialogDescription className="mt-1 text-control leading-5 text-muted-foreground">{description}</DialogDescription>
			</div>
			<CloseButton aria-label={t("createProject.cloneClose")} disabled={disabled} onClick={onClose} />
		</div>
	);
}

/** First screen of the first-run prompt. */
export function FirstRunWelcome({ disabled, onNext }: { disabled?: boolean; onNext: () => void }) {
	const { t } = useTranslation();
	// Warm the repository list and avatars while the welcome screen is up.
	useEffect(() => {
		void preloadGitHubRepos();
	}, []);
	return (
		<div className="flex flex-col items-center px-6 pb-6 pt-8 text-center">
			<img alt="" className="size-16" draggable={false} src={aoMascot} />
			<DialogTitle className="mt-5 text-balance text-dialog-title font-semibold text-[var(--color-text-import-title)]">{t("firstRun.welcomeTitle")}</DialogTitle>
			<DialogDescription className="mt-2 max-w-[34ch] text-pretty text-control leading-5 text-muted-foreground">{t("firstRun.welcomeBody")}</DialogDescription>
			<Button type="button" variant="primary" className="mt-6 w-full" autoFocus disabled={disabled} onClick={onNext}>{t("firstRun.getStarted")}</Button>
		</div>
	);
}

export type GitHubState = {
	/** False until both the CLI and sign-in checks have answered. */
	known: boolean;
	/** The CLI is installed and signed in, so the user's repositories can be listed. */
	hasGitHub: boolean;
	/**
	 * The CLI is known to be missing or signed out, so a git-related action should
	 * first offer to install it or sign in. A probe that failed or timed out is
	 * not a reason to block anyone, so unknown never counts as needing setup.
	 */
	needsSetup: boolean;
};

export const NO_GITHUB_STATE: GitHubState = { known: true, hasGitHub: false, needsSetup: false };

/** Reads the GitHub CLI state for first-run children; the checks run only while this is mounted. */
export function WithGitHubState({ children }: { children: (state: GitHubState) => ReactNode }) {
	return children(NO_GITHUB_STATE);
}

export function GitHubSetupPanel(_props: { onReady: () => void; onSkip?: () => void }) { return null; }
export function FirstRunGitHubStep(_props: { onDone: () => void; onBack: () => void; onClose: () => void }) { return null; }

export function WithImportOffer({ children }: { children: (offer: boolean) => ReactNode }) {
	const agents = useImportableAgents(true);
	const preview = useQuery({ ...sessionImportPreviewQuery, staleTime: 60_000, enabled: agents.length > 0 });
	const nothingToImport = preview.isError || (preview.isSuccess && !preview.data.candidates.some(importableFromFolder));
	return <>{children(agents.length > 0 && !nothingToImport)}</>;
}

/** A chat the folder import can bring in: not imported yet, and tied to a folder. */
function importableFromFolder(chat: ImportCandidate): boolean {
	return !chat.sessionId && Boolean(chat.projectId || chat.folder);
}

/**
 * Importing earlier chats is a one-time, optional step for a new user, so it sits
 * in first run, between the welcome screen and setting up a project. It opens as
 * a short summary of what was found; the folder list only expands when the user
 * asks for it, and Skip moves on. Each picked folder becomes a project, so a
 * finished import ends the first-run prompt.
 */
export function FirstRunImport({
	onBack,
	onClose,
	onSkip,
	onNothingToImport,
	onImported,
}: {
	onBack: () => void;
	onClose: () => void;
	onSkip: () => void;
	/** The scan finished after the step opened and found nothing, or failed. */
	onNothingToImport: () => void;
	onImported: () => void;
}) {
	const { t, i18n } = useTranslation();
	const [expanded, setExpanded] = useState(false);
	const [importing, setImporting] = useState(false);
	const preview = useQuery({ ...sessionImportPreviewQuery, staleTime: 60_000 });
	useImportOfferShown("onboarding", true);
	const chats = (preview.data?.candidates ?? []).filter(importableFromFolder);
	const nothingToImport = !expanded && (preview.isError || (preview.isSuccess && !chats.length));
	const skip = () => {
		onSkip();
	};
	const imported = () => {
		onImported();
	};
	const nothingRef = useRef(onNothingToImport);
	nothingRef.current = onNothingToImport;
	useEffect(() => {
		if (!nothingToImport) return;
		nothingRef.current();
	}, [nothingToImport]);
	const agents = [...new Set(chats.map((chat) => chat.harness))];
	const header = (
		<FirstRunHeader
			onBack={expanded ? () => setExpanded(false) : onBack}
			onClose={onClose}
			disabled={importing}
			title={t("sessionImport.offerTitle")}
			description={t(expanded ? "sessionImport.foldersDescription" : "firstRun.importDescription")}
		/>
	);
	if (!expanded) {
		return (
			<div>
				{header}
				<div className="px-4 pt-4">
					<div className="flex items-center gap-3 rounded-lg bg-interactive-hover p-4">
						{agents.length ? (
							<span className="flex shrink-0 items-center gap-1">
								{agents.slice(0, 4).map((agent) => (
									<AgentAvatar key={agent} className="size-5" decorative provider={agent} />
								))}
							</span>
						) : null}
						<p className="min-w-0 text-pretty text-control leading-5 text-foreground">
							{preview.isPending
								? t("sessionImport.reading")
								: t("firstRun.importFound", { count: chats.length, agents: new Intl.ListFormat(i18n.language, { type: "conjunction" }).format(agents.map(agentLabel)) })}
						</p>
					</div>
				</div>
				<div className="flex items-center justify-end gap-3 p-4">
					<Button type="button" variant="secondary" onClick={skip}>{t("firstRun.skip")}</Button>
					<Button type="button" variant="primary" disabled={!chats.length} onClick={() => setExpanded(true)}>{t("firstRun.importChoose")}</Button>
				</div>
			</div>
		);
	}
	return (
		<div>
			{header}
			<FolderImport
				source="onboarding"
				cancelLabel={t("firstRun.skip")}
				onCancel={skip}
				onImported={imported}
				onImporting={setImporting}
				bodyClassName="flex max-h-[min(360px,calc(100svh-240px))] min-h-0 flex-col gap-4 overflow-y-auto px-4 pt-4 settings-thin-scrollbar"
				footerClassName="flex items-center justify-end gap-3 p-4"
			/>
		</div>
	);
}

/** The "what do you want to start with" step. Same borderless tiles as the Add Project modal. */
export function FirstRunSources({
	disabled,
	gh,
	onBack,
	onClose,
	onPickRepo: _onPickRepo,
	onSubmitUrl,
	onOpenLocalFolder,
	onStartStandaloneAgent,
}: {
	disabled?: boolean;
	gh: GitHubState;
	onBack: () => void;
	onClose: () => void;
	onPickRepo: (remoteUrl: string) => void;
	onSubmitUrl: (remoteUrl: string) => void;
	onOpenLocalFolder?: () => void;
	onStartStandaloneAgent?: () => void;
}) {
	const { t } = useTranslation();
	const [url, setUrl] = useState("");
	const tile = (icon: ReactNode, label: string, hint: string, onClick?: () => void) => (
		<Pressable
			className="group flex flex-col items-start gap-5 rounded-lg bg-interactive-hover p-4 hover:bg-interactive-active disabled:pointer-events-none disabled:opacity-50"
			aria-label={label}
			disabled={disabled}
			onClick={onClick}
		>
			<span className="flex shrink-0 text-muted-foreground group-hover:text-foreground">{icon}</span>
			<span className="min-w-0">
				<span className="block text-body font-medium text-foreground">{label}</span>
				<span className="mt-1 block text-pretty text-label leading-5 text-muted-foreground">{hint}</span>
			</span>
		</Pressable>
	);
	return (
		<div>
			<FirstRunHeader onBack={onBack} onClose={onClose} disabled={disabled} title={t("firstRun.startProject")} description={t("firstRun.description")} />
			<div className="space-y-2 px-4 pb-4 pt-4">
				<p className="text-control font-semibold text-[var(--color-text-import-title)]">{t(gh.hasGitHub ? "firstRun.pickRepo" : "createProject.cloneRepositoryUrl")}</p>
				{gh.hasGitHub ?null : !gh.known ? (
					<div className="h-control-form rounded-md bg-[var(--color-bg-import-card)]" aria-hidden="true" />
				) : (
					<form
						className="flex gap-2"
						onSubmit={(event) => {
							event.preventDefault();
							if (url.trim()) onSubmitUrl(url.trim());
						}}
					>
						<Input
							autoCapitalize="none"
							autoComplete="off"
							className="bg-[var(--color-bg-import-card)] text-control"
							disabled={disabled}
							placeholder={t("createProject.cloneRepositoryUrlPlaceholder")}
							spellCheck={false}
							value={url}
							onChange={(event) => setUrl(event.target.value)}
						/>
						<Button type="submit" variant="primary" disabled={disabled || !url.trim()}>{t("createProject.cloneContinue")}</Button>
					</form>
				)}
			</div>
			<p className="px-4 pb-2 text-control font-semibold text-[var(--color-text-import-title)]">{t("firstRun.orStart")}</p>
			<div className="grid grid-cols-2 gap-3 px-4 pb-4 max-[520px]:grid-cols-1">
				{tile(<FolderClosed className="size-icon-display" aria-hidden="true" />, t("createProject.openLocal"), t("createProject.openLocalDesc"), onOpenLocalFolder)}
				{tile(<MessageSquarePlus className="size-icon-display" aria-hidden="true" />, t("home.newStandaloneAgent"), t("createProject.standaloneDesc"), onStartStandaloneAgent)}
			</div>
		</div>
	);
}

/** Springs the modal to each step's height. The content swaps instantly; only the size animates.
 * A step taller than the dialog's height limit (a short window, or high zoom with the
 * source tiles stacked) scrolls inside it instead of being cut off. */
export function AnimatedStepBody({ children }: { children: ReactNode }) {
	const reduceMotion = useReducedMotion();
	const bodyRef = useRef<HTMLDivElement>(null);
	const [height, setHeight] = useState<number | "auto">("auto");
	useLayoutEffect(() => {
		const body = bodyRef.current;
		if (!body || typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(() => setHeight(body.offsetHeight));
		observer.observe(body);
		return () => observer.disconnect();
	}, []);
	return (
		<motion.div
			className="relative min-h-0 overflow-y-auto overflow-x-hidden overscroll-contain"
			initial={false}
			animate={{ height }}
			transition={reduceMotion ? { duration: 0 } : { type: "spring", duration: MOTION_S.slow, bounce: 0 }}
		>
			<div ref={bodyRef} className="flow-root">{children}</div>
		</motion.div>
	);
}
