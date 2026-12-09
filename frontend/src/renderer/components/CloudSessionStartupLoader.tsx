import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ScriptRun } from "../lib/cloud-script-runs";
import { dragStyle } from "./PageTopbar";
import { cn } from "../lib/utils";
import { humanBubbleClass } from "./chat/ChatTimelineItems";
import { CoderWorkspaceLinkButton } from "./CoderWorkspaceLinkButton";
import { formatElapsed } from "./BackgroundTasks";
import { ScriptRunPanel } from "./ScriptRunPanel";
import { Button } from "./ui/button";
import { MultiStepLoader } from "./ui/multi-step-loader";

/** Shown once a start has run this long, as most finish well within it. */
export const CLOUD_STARTUP_ELAPSED_AFTER_MS = 15_000;
/** A start past this is slow enough to say so and offer a way out. */
export const CLOUD_STARTUP_SLOW_MS = 5 * 60_000;

export function CloudSessionStartupLoader({
	activeIndex = 0,
	completed = false,
	startupNote,
	coderWorkspaceUrl,
	setupRun,
	queuedMessage,
	startedAt,
	onArchive,
}: {
	/** When this start began (ms): the screen shows how long it has run. */
	startedAt?: number;
	/**
	 * Stops a slow start for good. The control plane gives up on a start that
	 * never finishes and offers Retry, but until then archiving is the way out.
	 */
	onArchive?: () => void;
	activeIndex?: number;
	completed?: boolean;
	startupNote?: string;
	/** Bring-your-own Coder workspace page, linked beside the workspace step. */
	coderWorkspaceUrl?: string;
	/** The project's Setup run while it runs or after it failed, shown under the steps. */
	setupRun?: ScriptRun;
	/**
	 * The person's first message to a Chat session this screen covers: the chat
	 * would show it at once, and it waits for the workspace, so it shows here.
	 */
	queuedMessage?: string;
}) {
	const { t } = useTranslation();
	const queuedMessageLabel = useId();
	// Ticks once a second while timing; each render reads the clock itself.
	const [, setTick] = useState(0);
	const timing = startedAt !== undefined && !completed;
	useEffect(() => {
		if (!timing) return;
		const update = () => {
			if (!document.hidden) setTick((tick) => tick + 1);
		};
		const timer = window.setInterval(update, 1_000);
		document.addEventListener("visibilitychange", update);
		return () => {
			window.clearInterval(timer);
			document.removeEventListener("visibilitychange", update);
		};
	}, [timing]);
	const elapsedMs = timing ? Date.now() - startedAt : 0;
	const slow = elapsedMs >= CLOUD_STARTUP_SLOW_MS;
	const timeline = timing && elapsedMs >= CLOUD_STARTUP_ELAPSED_AFTER_MS ? (
		<div className="flex flex-col items-start gap-2" data-testid="cloud-session-startup-elapsed">
			<p className="text-xs tabular-nums text-muted-foreground" role="timer">{t("terminal.sessionLoader.elapsed", { time: formatElapsed(elapsedMs) })}</p>
			{slow ? <>
				<p className="text-xs leading-relaxed text-muted-foreground" role="status">{t("terminal.sessionLoader.slow")}</p>
				{onArchive ? <Button type="button" size="sm" variant="secondary" onClick={onArchive}>{t("shell.archiveSession")}</Button> : null}
			</> : null}
		</div>
	) : null;
	const panel = setupRun && !completed ? <ScriptRunPanel className="w-full" run={setupRun} /> : null;
	// Kept through the completion fade, so nothing jumps as the screen leaves.
	const message = queuedMessage ? (
		<figure aria-labelledby={queuedMessageLabel} className="flex min-w-0 flex-col items-center gap-1.5">
			<figcaption id={queuedMessageLabel} className="text-xs text-muted-foreground">{t("terminal.sessionLoader.queuedMessage")}</figcaption>
			{/* The chat's queued message: the agent has not seen it yet. */}
			<p data-queued="" className={cn(humanBubbleClass(true), "max-h-40 overflow-y-auto break-words whitespace-pre-wrap")}>{queuedMessage}</p>
		</figure>
	) : null;
	const wide = Boolean(panel || message);
	const loader = <MultiStepLoader
		ariaLabel={t("terminal.sessionLoader.label")}
		activeIndex={completed ? 3 : activeIndex}
		className={wide ? "self-center" : startupNote ? "w-full max-w-none" : undefined}
		complete={completed}
		steps={[
			t("terminal.sessionLoader.workspace"),
			t("terminal.sessionLoader.worker"),
			t("terminal.sessionLoader.repositoryAgent"),
			t("terminal.sessionLoader.terminal"),
		]}
		stepAccessories={coderWorkspaceUrl ? [<CoderWorkspaceLinkButton key="workspace" url={coderWorkspaceUrl} />] : undefined}
	/>;
	return (
		<div
			// Cover session chrome while staying below app dialogs and menus.
			// A long Setup log scrolls the screen rather than clipping the steps.
			className={cn("absolute inset-0 z-chrome grid place-items-center bg-background", wide && "overflow-y-auto", completed && "cloud-session-loader--complete pointer-events-none")}
			data-testid="cloud-session-loader-screen"
			data-startup-cover=""
		>
			{/* The loader covers the session header; on macOS keep its edge draggable. */}
			{dragStyle ? <div aria-hidden="true" className="absolute inset-x-0 top-0 h-toolbar" style={dragStyle} /> : null}
			{startupNote || wide || timeline ? (
				<div className={cn("flex max-w-[calc(100%-2rem)] flex-col gap-4", wide ? "w-[36rem] py-6" : "w-80")}>
					{message}
					{loader}
					{startupNote ? (
						<p className="text-xs leading-relaxed text-muted-foreground" data-testid="cloud-session-startup-note">
							{startupNote} {t("cloud.startupError.stillRetrying")}
						</p>
					) : null}
					{timeline}
					{panel}
				</div>
			) : loader}
		</div>
	);
}
