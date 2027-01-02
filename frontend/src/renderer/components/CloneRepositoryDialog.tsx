import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./ui/dialog";
import { useTelemetrySurface } from "../lib/ui-usage-telemetry";
import { ChevronLeft, Folder, Link2, LoaderCircle } from "@/components/app-icons";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { components } from "../../api/schema";
import type { CloneProgress } from "../hooks/usePreparedClone";
import type { MessageKey } from "../i18n/messages";
import { apiErrorMessage } from "../lib/api-client";
import { aoBridge } from "../lib/bridge";
import { isLocalOnly } from "../lib/local-only";
import { ipcErrorMessage } from "../lib/ipc-error-message";
import { isMacPlatform, isWindowsPlatform } from "../lib/platform";
import { AnimatedStepBody, FirstRunGitHubStep, type GitHubState, FirstRunImport, FirstRunSources, FirstRunWelcome, NO_GITHUB_STATE, WithGitHubState, WithImportOffer } from "./FirstRunSteps";
import { GitHubRepoPicker } from "./GitHubRepoPicker";
import { Button } from "./ui/button";
import { CloseButton } from "./ui/close-button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { EASE_OUT, MOTION_S } from "@/lib/motion";

export type CloneRepositoryDetails = {
	remoteUrl: string;
	destinationParent: string;
};

export type CloneRepositorySelection = CloneRepositoryDetails & {
	targetPath: string;
};

type CloneDestination = components["schemas"]["CloneDestination"];
type DestinationCheck =
	| { kind: "idle" }
	| { kind: "checking"; key: string }
	| { kind: "ready"; key: string; destination: CloneDestination }
	| { kind: "error"; key: string; message: string };

export const LAST_CLONE_DESTINATION_KEY = "ao.clone.lastDestinationParent";

/** Each machine remembers its own last folder. */
export function cloneParentKey(hostId?: string) {
	return hostId ? `${LAST_CLONE_DESTINATION_KEY}.${hostId}` : LAST_CLONE_DESTINATION_KEY;
}

export function lastCloneParent(hostId?: string): { parent: string; remembered: boolean } {
	try {
		const parent = window.localStorage.getItem(cloneParentKey(hostId));
		if (parent) return { parent, remembered: true };
	} catch {
		// Storage can be blocked; the default folder still works.
	}
	return { parent: "~/ao/projects", remembered: false };
}

export default function CloneRepositoryDialog({
	firstRun = false,
	backdrop = false,
	onOpenLocalFolder,
	onStartStandaloneAgent,
	onChatsImported,
	cloning = false,
	disabled,
	error,
	onBack,
	onChange,
	onClose,
	onContinue,
	onCheckDestination,
	onUseExisting,
	onCancel,
	activity = null,
	progress = null,
	onError,
	onChooseRemoteDestination,
	open,
	remote = false,
	shake: externalShake = false,
	existingProjectPaths = [],
	value,
}: {
	firstRun?: boolean;
	/** Dims and blurs the page behind, as the app's other pop-ups do (a bot's repo question). */
	backdrop?: boolean;
	onOpenLocalFolder?: () => void;
	onStartStandaloneAgent?: () => void;
	/** Set when first run may offer the import step; runs once the import finished. */
	onChatsImported?: () => void;
	cloning?: boolean;
	disabled: boolean;
	error: string | null;
	onBack: () => void;
	onChange: (value: CloneRepositoryDetails) => void;
	onClose: () => void;
	onContinue: (selection: CloneRepositorySelection) => void;
	onCheckDestination: (input: CloneRepositoryDetails, signal: AbortSignal) => Promise<CloneDestination>;
	onUseExisting: (path: string) => void;
	onCancel: () => void;
	activity?: "cloning" | "validating" | null;
	/** The git step the running clone last reported. */
	progress?: CloneProgress | null;
	onError?: (message: string) => void;
	onChooseRemoteDestination?: () => void;
	open: boolean;
	remote?: boolean;
	shake?: boolean;
	existingProjectPaths?: readonly string[];
	existingProjectNames?: readonly string[];
	value: CloneRepositoryDetails;
}) {
	const { t } = useTranslation();
	const [submitted, setSubmitted] = useState(false);
	const [destinationCheck, setDestinationCheck] = useState<DestinationCheck>({ kind: "idle" });
	const [checkAttempt, setCheckAttempt] = useState(0);
	const [elapsed, setElapsed] = useState(0);
	const repositoryCheckRequest = useRef(0);
	const destinationPickerRequest = useRef(0);
	const shakeFrame = useRef<number | null>(null);
	const shakeTimer = useRef<number | null>(null);
	const lastReportedRepositoryError = useRef<string | null>(null);
	const [choosingDestination, setChoosingDestination] = useState(false);
	const [repositoryFieldTouched, setRepositoryFieldTouched] = useState(false);
	const [shake, setShake] = useState(false);
	const [firstRunStep, setFirstRunStep] = useState<"welcome" | "import" | "github" | "sources" | "clone">(firstRun ? "welcome" : "clone");
	// Back from the project step returns to the import step only if it was shown.
	const [importOffered, setImportOffered] = useState(false);
	const [destinationPickerError, setDestinationPickerError] = useState<string | null>(null);
	const repositoryName = repositoryNameFromGitUrl(value.remoteUrl);
	const repositoryAvatar = repositoryAvatarFromGitUrl(value.remoteUrl);
	const hasRemoteUrl = value.remoteUrl.trim().length > 0;
	const hasDestination = value.destinationParent.trim().length > 0;
	const targetPath = repositoryName && hasDestination
		? joinCloneDestination(value.destinationParent.trim(), repositoryName)
		: "";
	const projectExists = Boolean(
		targetPath && existingProjectPaths.some((path) => sameProjectPath(path, targetPath)),
	);
	const urlError = hasRemoteUrl && !repositoryName ? t("createProject.cloneInvalidUrl") : null;
	const checkKey = JSON.stringify([value.remoteUrl.trim(), value.destinationParent.trim()]);
	const currentCheck = "key" in destinationCheck && destinationCheck.key === checkKey ? destinationCheck : null;
	const destination = currentCheck?.kind === "ready" ? currentCheck.destination : null;
	const duplicateError = repositoryName && projectExists ? t("createProject.cloneProjectExists") : null;
	const deferredRepositoryError = urlError ?? duplicateError;
	const inlineRepositoryError = (
		repositoryFieldTouched || submitted ? deferredRepositoryError : null
	);
	const parentError = error === inlineRepositoryError ? null : error;
	const destinationError = submitted && !hasDestination ? t("createProject.cloneDestinationRequired") : null;
	const canContinue = Boolean(
		repositoryName &&
		destination && !destination.exists &&
		hasDestination &&
		!projectExists &&
		!disabled &&
		!choosingDestination,
	);

	const clearShake = useCallback(() => {
		if (shakeFrame.current !== null) window.cancelAnimationFrame(shakeFrame.current);
		if (shakeTimer.current !== null) window.clearTimeout(shakeTimer.current);
		shakeFrame.current = null;
		shakeTimer.current = null;
		setShake(false);
	}, []);

	const triggerShake = useCallback(() => {
		clearShake();
		setShake(false);
		shakeFrame.current = window.requestAnimationFrame(() => {
			setShake(true);
			shakeFrame.current = null;
		});
		shakeTimer.current = window.setTimeout(() => {
			setShake(false);
			shakeTimer.current = null;
		}, 320);
	}, [clearShake]);

	useEffect(() => {
		if (open) return;
		repositoryCheckRequest.current += 1;
		destinationPickerRequest.current += 1;
		setSubmitted(false);
		setDestinationCheck({ kind: "idle" });
		setChoosingDestination(false);
		setRepositoryFieldTouched(false);
		setDestinationPickerError(null);
		lastReportedRepositoryError.current = null;
		clearShake();
	}, [clearShake, open]);

	useEffect(() => {
		if (!open || !inlineRepositoryError) {
			lastReportedRepositoryError.current = null;
			return;
		}
		if (lastReportedRepositoryError.current === inlineRepositoryError) return;
		lastReportedRepositoryError.current = inlineRepositoryError;
		triggerShake();
		onError?.(inlineRepositoryError);
	}, [inlineRepositoryError, onError, open, triggerShake]);

	useEffect(() => () => {
		repositoryCheckRequest.current += 1;
		destinationPickerRequest.current += 1;
		if (shakeFrame.current !== null) window.cancelAnimationFrame(shakeFrame.current);
		if (shakeTimer.current !== null) window.clearTimeout(shakeTimer.current);
	}, []);

	useEffect(() => {
		const requestId = ++repositoryCheckRequest.current;
		if (!open || !repositoryName || !hasDestination || activity) return;
		const controller = new AbortController();
		setDestinationCheck({ kind: "checking", key: checkKey });
		const timer = window.setTimeout(() => {
			void onCheckDestination({ remoteUrl: value.remoteUrl.trim(), destinationParent: value.destinationParent.trim() }, controller.signal).then((destination) => {
				if (requestId === repositoryCheckRequest.current) setDestinationCheck({ kind: "ready", key: checkKey, destination });
			}).catch((err: unknown) => {
				if (controller.signal.aborted || requestId !== repositoryCheckRequest.current) return;
				setDestinationCheck({ kind: "error", key: checkKey, message: apiErrorMessage(err, t("createProject.cloneCheckFailed")) });
			});
		}, 300);
		return () => {
			window.clearTimeout(timer);
			controller.abort();
		};
	}, [open, repositoryName, hasDestination, checkKey, checkAttempt, onCheckDestination, activity, t]);

	useEffect(() => {
		setElapsed(0);
		if (!activity) return;
		const started = Date.now();
		const timer = window.setInterval(() => setElapsed(Math.floor((Date.now() - started) / 1000)), 1000);
		return () => window.clearInterval(timer);
	}, [activity]);

	const chooseDestination = async () => {
		if (remote) {
			onChooseRemoteDestination?.();
			return;
		}
		const requestId = ++destinationPickerRequest.current;
		setDestinationPickerError(null);
		setChoosingDestination(true);
		try {
			const selected = await aoBridge.app.chooseDirectory({
				title: t("createProject.cloneChooseDestination"),
				...(value.destinationParent ? { defaultPath: value.destinationParent } : {}),
			});
			if (requestId !== destinationPickerRequest.current) return;
			if (!selected) return;
			try {
				window.localStorage.setItem(LAST_CLONE_DESTINATION_KEY, selected);
			} catch {
				// Remembering the folder is a convenience; cloning still works if
				// browser storage is unavailable.
			}
			onChange({ ...value, destinationParent: selected });
		} catch (err) {
			if (requestId !== destinationPickerRequest.current) return;
			const message = ipcErrorMessage(err, t("createProject.couldNotAdd"));
			setDestinationPickerError(message);
			triggerShake();
			onError?.(message);
		} finally {
			if (requestId === destinationPickerRequest.current) setChoosingDestination(false);
		}
	};

	const submit = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		setSubmitted(true);
		if (!canContinue) {
			if (!hasDestination) {
				const message = t("createProject.cloneDestinationRequired");
				triggerShake();
				onError?.(message);
			}
			return;
		}
		if (!remote) {
			try {
				window.localStorage.setItem(LAST_CLONE_DESTINATION_KEY, value.destinationParent.trim());
			} catch {
				// Remembering the folder is optional.
			}
		}
		onContinue({
			...value,
			remoteUrl: destination?.remoteUrl ?? value.remoteUrl.trim(),
			destinationParent: value.destinationParent.trim(),
			targetPath,
		});
	};

	useTelemetrySurface("onboarding", open && firstRun);
	return (
		<Dialog open={open} onOpenChange={(next) => !next && !disabled && !firstRun && onClose()}>
			<DialogContent showCloseButton={false} overlay={backdrop ? undefined : false} data-telemetry-surface={firstRun ? "onboarding" : undefined} onEscapeKeyDown={firstRun ? (event) => event.preventDefault() : undefined} onInteractOutside={firstRun ? (event) => event.preventDefault() : undefined} className={`flex max-h-[min(640px,calc(100svh-24px))] w-[min(560px,calc(100vw-24px))] flex-col overflow-hidden p-0 gap-0 max-w-none ${shake || externalShake ? "modal-shake" : ""}`}>
				{(() => {
					const render = (gh: GitHubState) => {
					const showRepoPicker = firstRun && gh.hasGitHub;
					// Setup is offered only once the user reaches something git-related.
					const gate = (run: () => void) => {
						if (gh.needsSetup) setFirstRunStep("github");
						else run();
					};
					const stepContent = (<>
				{firstRun && firstRunStep === "welcome" ? (
					onChatsImported ? (
						<WithImportOffer>
							{(offer) => (
								<FirstRunWelcome
									disabled={disabled}
									onNext={() => {
										setImportOffered(offer);
										setFirstRunStep(offer ? "import" : "sources");
									}}
								/>
							)}
						</WithImportOffer>
					) : (
						<FirstRunWelcome disabled={disabled} onNext={() => setFirstRunStep("sources")} />
					)
				) : null}
				{firstRun && firstRunStep === "import" && onChatsImported ? (
					<FirstRunImport
						onBack={() => setFirstRunStep("welcome")}
						onClose={onClose}
						onSkip={() => setFirstRunStep("sources")}
						onNothingToImport={() => {
							setImportOffered(false);
							setFirstRunStep("sources");
						}}
						onImported={onChatsImported}
					/>
				) : null}
				{firstRun && firstRunStep === "github" ? <FirstRunGitHubStep
					onBack={() => setFirstRunStep("sources")}
					onClose={onClose}
					onDone={() => setFirstRunStep("clone")}
				/> : null}
				{firstRun && firstRunStep === "sources" ? (
					<FirstRunSources
						disabled={disabled}
						gh={gh}
						onBack={() => setFirstRunStep(importOffered ? "import" : "welcome")}
						onClose={onClose}
						onPickRepo={(remoteUrl) => {
							onChange({ ...value, remoteUrl });
							setFirstRunStep("clone");
						}}
						onSubmitUrl={(remoteUrl) => {
							onChange({ ...value, remoteUrl });
							gate(() => setFirstRunStep("clone"));
						}}
						onOpenLocalFolder={onOpenLocalFolder}
						onStartStandaloneAgent={onStartStandaloneAgent}
					/>
				) : null}
				{!firstRun || firstRunStep === "clone" ? <>
				<div className="relative flex shrink-0 items-center gap-3 px-4 pt-3">
					<Button
						type="button"
						variant="secondary"
						size="icon"
						aria-label={t("createProject.cloneBack")}
						disabled={disabled || choosingDestination}
						onClick={firstRun ? () => setFirstRunStep("sources") : onBack}
					>
						<ChevronLeft className="size-icon-md" aria-hidden="true" />
					</Button>
					<div className="min-w-0 flex-1 pr-8">
						<DialogTitle className="text-dialog-title text-balance font-semibold text-[var(--color-text-import-title)]">
							{firstRun ? t("firstRun.startProject") : t("createProject.cloneTitle")}
						</DialogTitle>
						<DialogDescription className={firstRun ? "mt-1 text-control leading-5 text-muted-foreground" : "sr-only"}>
							{firstRun ? t("firstRun.description") : t(remote ? "remote.cloneDescription" : "createProject.cloneDescription")}
						</DialogDescription>
					</div>
					<CloseButton
						aria-label={t("createProject.cloneClose")}
						disabled={disabled || choosingDestination}
						onClick={onClose}
					/>
				</div>

				<form className="min-h-0 overflow-y-auto" onSubmit={submit}>
					<div className="space-y-4 px-4 pb-1 pt-4">
						{parentError || destinationPickerError ? (
							<div className="rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-pretty text-label leading-5 text-destructive" role="alert">
								{destinationPickerError ?? parentError}
							</div>
						) : null}

						<div className="space-y-2">
							<div className="relative">
								<Label htmlFor="cloneRepositoryUrl" className="text-control font-semibold text-[var(--color-text-import-title)]">
									{showRepoPicker ? t("firstRun.pickRepo") : t("createProject.cloneRepositoryUrl")}
								</Label>
								<AnimatePresence initial={false}>
									{inlineRepositoryError ? (
										<motion.p
											id="cloneRepositoryUrlError"
											key={urlError ? "repository-url-error" : "duplicate-project-error"}
											initial={{ opacity: 0, filter: "blur(2px)" }}
											animate={{ opacity: 1, filter: "blur(0px)" }}
											exit={{ opacity: 0, filter: "blur(2px)" }}
											transition={{ duration: MOTION_S.normal, ease: EASE_OUT }}
											className="absolute right-0 top-0 max-w-[65%] truncate overflow-hidden whitespace-nowrap text-right text-label leading-5 text-destructive"
											role="alert"
										>
											{inlineRepositoryError}
										</motion.p>
									) : null}
								</AnimatePresence>
							</div>
							{showRepoPicker ? (
								<GitHubRepoPicker disabled={disabled} value={value.remoteUrl} onChange={(remoteUrl) => onChange({ ...value, remoteUrl })} />
							) : <div className="relative">
								<Input
									id="cloneRepositoryUrl"
									autoFocus
									autoCapitalize="none"
									autoComplete="off"
									aria-describedby={`cloneRepositoryUrlHelp${inlineRepositoryError ? " cloneRepositoryUrlError" : ""}`}
									aria-invalid={urlError || duplicateError ? true : undefined}
									className={`bg-[var(--color-bg-import-card)] pl-10 pr-10 text-control ${firstRun ? "" : "font-mono"}`}
									disabled={disabled}
									placeholder={t("createProject.cloneRepositoryUrlPlaceholder")}
									spellCheck={false}
									value={value.remoteUrl}
									onChange={(event) => onChange({ ...value, remoteUrl: event.target.value })}
									onBlur={() => setRepositoryFieldTouched(true)}
								/>
								{currentCheck?.kind === "checking" ? (
									<LoaderCircle className="pointer-events-none absolute right-3 top-1/2 size-icon-md -translate-y-1/2 animate-spin text-muted-foreground" aria-label={t("createProject.cloneCheckingRepository", { defaultValue: "Checking destination" })} />
								) : null}
								<RepositoryOwnerIcon owner={repositoryAvatar?.owner ?? null} avatarUrl={repositoryAvatar?.url ?? null} />
							</div>}
							<span id="cloneRepositoryUrlHelp" className="sr-only">
								{t("createProject.cloneRepositoryUrlHelp")}
							</span>
						</div>

						<div className="space-y-2">
							<Label htmlFor="cloneDestination" className="text-control font-semibold text-[var(--color-text-import-title)]">
								{t("createProject.cloneDestination")}
							</Label>
							<div data-field="field" className="flex h-control-form items-center overflow-hidden rounded-md border border-transparent bg-[var(--color-bg-import-card)] text-control text-foreground">
								<div className="relative min-w-0 flex-1">
									<Folder className="pointer-events-none absolute left-3 top-1/2 size-icon-md -translate-y-1/2 text-[var(--color-text-import-muted)]" aria-hidden="true" />
									<Input
										id="cloneDestination"
										data-field="none"
										className={`border-transparent bg-transparent pl-10 text-control ${firstRun ? "" : "font-mono"}`}
										aria-describedby={`cloneDestinationHelp${destinationError ? " cloneDestinationError" : ""}`}
										aria-invalid={Boolean(destinationError)}
										disabled={disabled || choosingDestination}
										autoCapitalize="none"
										autoComplete="off"
										spellCheck={false}
										placeholder={t("createProject.cloneDestinationPlaceholder")}
										value={value.destinationParent}
										onChange={(event) => onChange({ ...value, destinationParent: event.target.value })}
									/>
								</div>
								<Button
									aria-label={t("createProject.cloneChooseDestination")}
									variant="ghost"
									size="none"
									className="h-full rounded-none border-0 border-l border-border/60 px-4"
									disabled={disabled || choosingDestination}
									type="button"
									onClick={() => void chooseDestination()}
								>
									{t("createProject.cloneChoose")}
								</Button>
							</div>
							<p id="cloneDestinationHelp" className="text-pretty text-label leading-5 text-[var(--color-text-import-muted)]">
								{cloning && targetPath
									? t("createProject.cloneDestinationInProgress", { path: targetPath })
									: targetPath
										? t("createProject.cloneDestinationTarget", { path: targetPath })
										: t("createProject.cloneDestinationHelp")}
							</p>
							{currentCheck?.kind === "error" ? (
								<div role="alert" className="space-y-2 text-label text-destructive">
									<p>{currentCheck.message}</p>
									<Button type="button" variant="secondary" disabled={disabled} onClick={() => setCheckAttempt((attempt) => attempt + 1)}>{t("createProject.retry")}</Button>
								</div>
							) : null}
							{destination?.exists ? (
								<div className="space-y-2 text-label" role="status">
									<p>{t("createProject.cloneDestinationConflict", { path: destination.path })}</p>
									{destination.canUseExisting ? <Button type="button" variant="secondary" disabled={disabled} onClick={() => onUseExisting(destination.path)}>{t("createProject.cloneUseExisting")}</Button> : null}
								</div>
							) : null}
							{destinationError ? (
								<p id="cloneDestinationError" className="text-pretty text-label leading-5 text-destructive" role="alert">
									{destinationError}
								</p>
							) : null}
						</div>

					</div>

					{activity ? <CloneActivityRow activity={activity} elapsed={elapsed} progress={progress} /> : null}
					<div className="flex shrink-0 justify-end gap-2 px-4 pb-4 pt-3">
						<div className="flex items-center justify-end gap-3">
							{activity === "cloning" ? <Button type="button" variant="secondary" onClick={onCancel}>{t("createProject.cloneCancel")}</Button> : null}
							<Button loading={cloning || Boolean(activity)} loadingLabel={t(activity ? "createProject.cloneWorking" : "createProject.cloning")} type="submit" variant="primary" disabled={!canContinue}>
								{t(error ? "createProject.retry" : "createProject.cloneContinue")}
							</Button>
						</div>
					</div>
				</form>
				</> : null}
					</>);
					return firstRun ? <AnimatedStepBody>{stepContent}</AnimatedStepBody> : stepContent;
					};
					return firstRun ? <WithGitHubState>{render}</WithGitHubState> : render(NO_GITHUB_STATE);
				})()}
			</DialogContent>
		</Dialog>
	);
}

export const clonePhaseKeys: Record<CloneProgress["phase"], MessageKey> = {
	enumerating_objects: "createProject.clonePhaseEnumeratingObjects",
	counting_objects: "createProject.clonePhaseCountingObjects",
	compressing_objects: "createProject.clonePhaseCompressingObjects",
	receiving_objects: "createProject.clonePhaseReceivingObjects",
	resolving_deltas: "createProject.clonePhaseResolvingDeltas",
	updating_files: "createProject.clonePhaseUpdatingFiles",
	filtering_content: "createProject.clonePhaseFilteringContent",
	retrying: "createProject.clonePhaseRetrying",
};

/**
 * One line naming the step the clone is on. A new step rises in as the last
 * one drifts up and fades away; git's percent and the timer tick in place
 * within a step.
 */
function CloneActivityRow({
	activity,
	elapsed,
	progress,
}: {
	activity: "cloning" | "validating";
	elapsed: number;
	progress: CloneProgress | null;
}) {
	const { t } = useTranslation();
	const reducedMotion = useReducedMotion();
	const phase = activity === "cloning" ? progress?.phase : undefined;
	const step = activity === "validating" ? "validating" : phase ? `${phase}:${progress?.attempt ?? 1}` : "cloning";
	const percent = phase ? progress?.percent : null;
	const label = activity === "validating"
		? t("createProject.cloneVerifying", { seconds: elapsed })
		: !phase
			? t("createProject.cloneInProgress", { seconds: elapsed })
			: percent == null
				? t("createProject.cloneStep", { step: t(clonePhaseKeys[phase]), seconds: elapsed })
				: t("createProject.cloneStepPercent", { step: t(clonePhaseKeys[phase]), percent, seconds: elapsed });
	return (
		<div className="flex items-center gap-2 px-4 pt-3 text-label leading-5 text-muted-foreground" role="status" aria-live="polite">
			<LoaderCircle className="size-icon-md shrink-0 animate-spin" aria-hidden="true" />
			<span className="relative block h-5 min-w-0 flex-1 overflow-hidden">
				<AnimatePresence initial={false}>
					<motion.span
						key={step}
						className="chat-working-shimmer absolute inset-x-0 top-0 truncate tabular-nums"
						initial={reducedMotion ? false : { opacity: 0, y: "100%" }}
						animate={{ opacity: 1, y: 0, transition: { duration: reducedMotion ? 0 : MOTION_S.slow, ease: EASE_OUT } }}
						exit={reducedMotion ? { opacity: 0, transition: { duration: 0 } } : { opacity: 0, y: "-100%", transition: { duration: MOTION_S.moderate, ease: EASE_OUT } }}
					>
						{label}
					</motion.span>
				</AnimatePresence>
			</span>
		</div>
	);
}

function RepositoryOwnerIcon({
	avatarUrl,
	owner,
}: {
	avatarUrl: string | null;
	owner: string | null;
}) {
	const [avatarState, setAvatarState] = useState<"loading" | "loaded" | "failed">("loading");
	const hasOwner = Boolean(owner);

	useEffect(() => {
		setAvatarState(avatarUrl ? "loading" : "failed");
	}, [avatarUrl]);

	const visible = hasOwner;
	const showAvatar = visible && avatarUrl && avatarState === "loaded";
	const showSkeleton = Boolean(visible && avatarUrl && avatarState === "loading");
	const showFallback = visible && (!avatarUrl || avatarState === "failed");

	return (
		<span className="pointer-events-none absolute left-3 top-1/2 z-10 flex size-4 -translate-y-1/2 items-center justify-center text-[var(--color-text-import-muted)]" aria-hidden="true">
			<span className="relative block size-4">
				{!visible ? <Link2 className="absolute inset-0 size-icon-md" /> : null}
				{avatarUrl ? (
					<img
						alt=""
						className={`${showAvatar ? "opacity-100" : "opacity-0"} absolute inset-0 size-4 rounded-full object-cover outline outline-1 -outline-offset-1 outline-black/10 transition-none dark:outline-white/10`}
						draggable={false}
						loading="eager"
						onError={() => setAvatarState("failed")}
						onLoad={() => setAvatarState("loaded")}
						referrerPolicy="no-referrer"
						src={avatarUrl}
					/>
				) : null}
				{showSkeleton ? <span className="absolute inset-0 size-4 animate-pulse rounded-full bg-muted-foreground/40" /> : null}
				{showFallback ? <span className="absolute inset-0 size-4 rounded-full bg-muted text-center text-glyph font-semibold leading-4 text-muted-foreground">{ownerInitials(owner)}</span> : null}
			</span>
		</span>
	);
}

function ownerInitials(owner: string | null): string {
	return owner?.split(/[-_\s/]+/).filter(Boolean).slice(0, 2).map((part) => part[0]?.toUpperCase() ?? "").join("") || "?";
}

export function repositoryNameFromGitUrl(raw: string): string | null {
	const value = raw.trim();
	if (!value || /\s/.test(value) || value.startsWith("-")) return null;
	let remotePath = "";
	let host = "";
	const scpMatch = value.match(/^[^/@:\s]+@[^/:\s]+:(.+)$/);
	if (scpMatch?.[1]) {
		host = value.match(/^[^/@:\s]+@([^/:\s]+):/)?.[1]?.toLowerCase() ?? "";
		remotePath = scpMatch[1];
	} else {
		try {
			const parsed = new URL(/^file:/i.test(value) ? value.replaceAll("#", "%23") : value);
			if (!["file:", "git:", "http:", "https:", "ssh:"].includes(parsed.protocol)) return null;
			if (
				(["http:", "https:"].includes(parsed.protocol) &&
					(parsed.username || parsed.password || parsed.search)) ||
				parsed.password
			) {
				return null;
			}
			host = parsed.hostname.toLowerCase();
			// URL.pathname preserves percent escapes, while Go's net/url exposes a
			// decoded URL.Path to the daemon. Decode once so this preview names the
			// exact directory the daemon will create, including escaped separators.
			remotePath = decodeURIComponent(parsed.pathname);
		} catch {
			return null;
		}
	}
	const segments = remotePath.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean);
	// The backend derives the checkout name from the final path segment. A
	// self-hosted remote can validly use a single segment, for example
	// https://git.example.com/repository.git.
	if (segments.length < 1) return null;
	if (isProviderSubpage(host, segments)) return null;
	const lastSegment = segments[segments.length - 1] ?? "";
	const name = lastSegment.replace(/\.git$/, "");
	if (!name || name === "." || name === ".." || /[\\/<>:"|?*]/.test(name)) return null;
	return name;
}

export function repositoryAvatarFromGitUrl(raw: string): { owner: string; url: string } | null {
	const remote = repositoryRemoteParts(raw);
	if (!remote) return null;
	const encodedOwner = encodeURIComponent(remote.owner);
	switch (remote.host) {
		case "github.com":
			return { owner: remote.owner, url: `https://github.com/${encodedOwner}.png?size=64` };
		case "gitlab.com":
			return { owner: remote.owner, url: `https://gitlab.com/-/avatar?username=${encodedOwner}` };
		case "bitbucket.org":
			return { owner: remote.owner, url: `https://bitbucket.org/account/${encodedOwner}/avatar/64/` };
		default:
			// Azure DevOps and self-hosted providers do not share one public avatar
			// endpoint. Unavatar knows the common provider URL shapes and the
			// initials fallback keeps this non-blocking when it cannot resolve one.
			if (isLocalOnly()) return null;
			return { owner: remote.owner, url: `https://unavatar.io/${encodeURIComponent(remote.host)}/${encodedOwner}` };
	}
}

type RepositoryRemoteParts = {
	host: string;
	owner: string;
};

function repositoryRemoteParts(raw: string): RepositoryRemoteParts | null {
	const value = raw.trim();
	if (!value || /\s/.test(value) || value.startsWith("-")) return null;

	let host = "";
	let remotePath = "";
	const scpMatch = value.match(/^[^/@:\s]+@([^/:\s]+):(.+)$/);
	if (scpMatch?.[1] && scpMatch[2]) {
		host = scpMatch[1].toLowerCase();
		remotePath = scpMatch[2];
	} else {
		try {
			const parsed = new URL(value);
			if (!["git:", "http:", "https:", "ssh:"].includes(parsed.protocol)) return null;
			if (parsed.username || parsed.password || parsed.search) return null;
			host = parsed.hostname.toLowerCase();
			remotePath = decodeURIComponent(parsed.pathname);
		} catch {
			return null;
		}
	}

	const segments = remotePath.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean);
	if (segments.length < 2) return null;
	if (isProviderSubpage(host, segments)) return null;
	const repository = segments[segments.length - 1]?.replace(/\.git$/, "");
	const owner = segments[0];
	if (!repository || !owner || repository === "." || repository === ".." || /[\\/<>:"|?*]/.test(repository)) return null;
	return { host, owner };
}

function isProviderSubpage(host: string, segments: string[]): boolean {
	const subpage = segments[2] ?? "";
	return (host === "github.com" && ["actions", "blob", "commit", "commits", "compare", "issues", "pull", "releases", "settings", "tree", "wiki"].includes(subpage)) ||
		(host === "bitbucket.org" && subpage === "pull-requests") ||
		(host === "gitlab.com" && segments.includes("merge_requests"));
}

export function joinCloneDestination(parent: string, repositoryName: string): string {
	const separator = parent.includes("\\") && !parent.includes("/") ? "\\" : "/";
	return `${parent.replace(/[\\/]+$/, "")}${separator}${repositoryName}`;
}

export function sameProjectPath(
	left: string,
	right: string,
	caseInsensitive = isMacPlatform() || isWindowsPlatform(),
): boolean {
	const normalize = (path: string) => path.replace(/[\\/]+$/, "").replaceAll("\\", "/");
	const normalizedLeft = normalize(left);
	const normalizedRight = normalize(right);
	return caseInsensitive
		? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
		: normalizedLeft === normalizedRight;
}
