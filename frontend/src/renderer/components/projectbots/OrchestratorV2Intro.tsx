import { Folder, LoaderCircle } from "@/components/app-icons";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { type ReactNode, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { onboardingPanelDescriptionClass, onboardingPanelTitleClass } from "../../lib/onboarding-ui";
import { cn } from "../../lib/utils";
import { BotMascot } from "../bots/BotMascot";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog";

// The drawing follows the first-run illustration: the app as thin lines, the
// foreground at three strengths, monospace labels and no fills. The stage
// classes (styles.css) remap the theme to those line tokens; only the
// orchestrators' faces keep their colour. Names in it are sample data.

const SCENE_MS = 4200;
const EASE_OUT = [0.22, 1, 0.36, 1] as const;
const EASE_IN_OUT = [0.65, 0, 0.35, 1] as const;

type Project = { name: string; look: string; session?: string };
const PROJECTS: Project[] = [
	{ name: "web-app", look: "blue", session: "Fix login" },
	{ name: "api", look: "green.drummer", session: "Rate limits" },
	{ name: "docs", look: "violet.pianist" },
];

function Working() {
	return <LoaderCircle className="size-icon-xs shrink-0 animate-spin text-muted-foreground" aria-hidden="true" />;
}

function Window({ children, main }: { children: ReactNode; main?: ReactNode }) {
	return (
		<div className="absolute inset-x-6 top-3 bottom-9 flex overflow-hidden rounded-lg border border-input font-mono text-caption">
			<div className="flex w-40 shrink-0 flex-col gap-0.5 border-r border-border p-2">{children}</div>
			<div className="flex min-w-0 flex-1 flex-col gap-2 p-3 text-muted-foreground">{main}</div>
		</div>
	);
}

function Row({ icon, name, selected }: { icon: ReactNode; name: ReactNode; selected?: boolean }) {
	return (
		<div className={cn("flex h-6 items-center gap-1.5 rounded-sm px-1 text-foreground", selected && "ring-1 ring-input")}>
			<span className="relative inline-flex size-icon-sm shrink-0 items-center justify-center">{icon}</span>
			<span className="min-w-0 truncate">{name}</span>
		</div>
	);
}

function SessionLine({ label }: { label: string }) {
	return (
		<div className="flex h-5 items-center gap-1.5 pl-6 text-muted-foreground">
			<Working />
			<span className="truncate">{label}</span>
		</div>
	);
}

function Line({ children, strong, end }: { children: ReactNode; strong?: boolean; end?: boolean }) {
	return <div className={cn("max-w-[85%] rounded-md border border-border px-2 py-1", strong && "text-foreground", end && "self-end")}>{children}</div>;
}

function SectionLabel({ children }: { children: ReactNode }) {
	return <div className="mb-1 h-4 px-1 text-passive">{children}</div>;
}

/** Scene 1: the list's label and folders become the orchestrators' label and faces. */
function BecomeOrchestrators({ reduce }: { reduce: boolean }) {
	const { t } = useTranslation();
	const fade = (delay: number) => ({
		initial: { opacity: reduce ? 1 : 0 },
		animate: { opacity: 1 },
		transition: { duration: reduce ? 0 : 0.6, delay: reduce ? 0 : delay, ease: EASE_OUT },
	});
	const out = (delay: number) => ({
		initial: { opacity: 1 },
		animate: { opacity: 0 },
		transition: { duration: reduce ? 0 : 0.6, delay: reduce ? 0 : delay, ease: EASE_OUT },
	});
	return (
		<Window>
			<SectionLabel>
				<span className="relative inline-block">
					<motion.span className="absolute left-0" {...out(0.9)}>{t("shell.projects")}</motion.span>
					<motion.span {...fade(0.9)}>{t("shell.orchestrators")}</motion.span>
				</span>
			</SectionLabel>
			{PROJECTS.map((project, index) => (
				<div key={project.name}>
					<Row
						name={project.name}
						icon={
							<>
								<motion.span className="absolute inset-0 inline-flex items-center justify-center text-muted-foreground" {...out(1.4 + index * 0.25)}>
									<Folder className="size-icon-sm" aria-hidden="true" />
								</motion.span>
								<motion.span className="absolute inset-0 inline-flex items-center justify-center" {...fade(1.4 + index * 0.25)}>
									<BotMascot color={project.look} baton={false} size="xs" className="size-icon-sm" />
								</motion.span>
							</>
						}
					/>
					{project.session ? <SessionLine label={project.session} /> : null}
				</div>
			))}
		</Window>
	);
}

function OrchestratorList({ first }: { first: { name: ReactNode; look: string } }) {
	const { t } = useTranslation();
	return (
		<>
			<SectionLabel>{t("shell.orchestrators")}</SectionLabel>
			<Row selected name={first.name} icon={<BotMascot color={first.look} baton={false} size="xs" className="size-icon-sm" />} />
			<SessionLine label="Fix login" />
			{PROJECTS.slice(1).map((project) => (
				<Row key={project.name} name={project.name} icon={<BotMascot color={project.look} baton={false} size="xs" className="size-icon-sm" />} />
			))}
		</>
	);
}

/** Scene 2: opening one restarts it in Chat, its earlier conversation kept. */
function RestartInChat() {
	const { t } = useTranslation();
	return (
		<Window main={<><Line>{t("projectBots.intro.drawing.earlier")}</Line><div className="flex items-center gap-1.5"><Working />{t("projectBots.intro.drawing.restarting")}</div></>}>
			<OrchestratorList first={{ name: "web-app", look: "blue" }} />
		</Window>
	);
}

/** Scene 3: it is named and given a look once. */
function SetUp({ reduce }: { reduce: boolean }) {
	const { t } = useTranslation();
	const target = "Shipper";
	const [typed, setTyped] = useState(reduce ? target : "");
	const [look, setLook] = useState(reduce ? "amber.singer" : "blue");
	useEffect(() => {
		if (reduce) return;
		const timers = [...target].map((_, index) => window.setTimeout(() => setTyped(target.slice(0, index + 1)), 400 + index * 110));
		timers.push(window.setTimeout(() => setLook("amber.singer"), 2000));
		return () => timers.forEach((timer) => window.clearTimeout(timer));
	}, [reduce]);
	const name = typed.length === target.length ? target : "web-app";
	return (
		<Window
			main={
				<>
					<Line strong>{`${t("projectBots.intro.drawing.name")} · ${typed}`}</Line>
					<Line><span className="inline-flex items-center gap-1.5">{`${t("projectBots.intro.drawing.look")} · `}<BotMascot color={look} baton={false} size="xs" className="size-icon-sm" /></span></Line>
					<Line>{t("projectBots.intro.drawing.objective")}</Line>
				</>
			}
		>
			<OrchestratorList first={{ name, look }} />
		</Window>
	);
}

/** Scene 4: back to work, its sessions on the left. */
function BackToWork() {
	const { t } = useTranslation();
	return (
		<Window main={<><Line strong end>{t("projectBots.intro.drawing.ask")}</Line><Line strong>{t("projectBots.intro.drawing.reply")}</Line></>}>
			<SectionLabel>{t("shell.orchestrators")}</SectionLabel>
			<Row selected name="Shipper" icon={<BotMascot color="amber.singer" baton={false} size="xs" className="size-icon-sm" />} />
			<SessionLine label="Fix login" />
			<SessionLine label="Checkout tests" />
			{PROJECTS.slice(1).map((project) => (
				<Row key={project.name} name={project.name} icon={<BotMascot color={project.look} baton={false} size="xs" className="size-icon-sm" />} />
			))}
		</Window>
	);
}

const CAPTION_KEYS = ["projectBots.intro.step1", "projectBots.intro.step2", "projectBots.intro.step3", "projectBots.intro.step4"] as const;

/**
 * Shown once when the Orchestrator V2 switch turns on: what changes, as a
 * short drawing of the app. It decides nothing, so its only action is
 * Continue; the ✕ closes it too.
 */
export function OrchestratorV2Intro({ open, onOpenChange, onContinue }: { open: boolean; onOpenChange: (open: boolean) => void; onContinue?: () => void }) {
	const { t } = useTranslation();
	const reduce = useReducedMotion() ?? false;
	const [scene, setScene] = useState(0);
	useEffect(() => {
		if (!open) return;
		setScene(0);
		const timer = window.setInterval(() => setScene((current) => (current + 1) % CAPTION_KEYS.length), SCENE_MS);
		return () => window.clearInterval(timer);
	}, [open]);
	const scenes = [<BecomeOrchestrators key="0" reduce={reduce} />, <RestartInChat key="1" />, <SetUp key="2" reduce={reduce} />, <BackToWork key="3" />];
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="max-w-[min(560px,calc(100vw-24px))] gap-0 p-0" data-orchestrator-v2-intro="">
				<DialogTitle className={onboardingPanelTitleClass}>{t("projectBots.intro.title")}</DialogTitle>
				<DialogDescription className={onboardingPanelDescriptionClass}>{t("projectBots.intro.description")}</DialogDescription>
				<div className="first-run-onboarding">
					<div className="onboarding-preview-stage relative mx-4 h-60 overflow-hidden" aria-hidden="true">
						<AnimatePresence mode="popLayout" initial={false}>
							<motion.div
								key={scene}
								className="absolute inset-0"
								initial={{ opacity: 0 }}
								animate={{ opacity: 1 }}
								exit={{ opacity: 0 }}
								transition={{ duration: reduce ? 0 : 0.45, ease: EASE_IN_OUT }}
							>
								{scenes[scene]}
							</motion.div>
						</AnimatePresence>
						<p className="absolute inset-x-6 bottom-2 text-center font-sans text-label text-muted-foreground">{t(CAPTION_KEYS[scene])}</p>
					</div>
				</div>
				<p className="sr-only" aria-live="polite">{t(CAPTION_KEYS[scene])}</p>
				<div className="flex justify-center gap-1 pt-2" aria-hidden="true">
					{CAPTION_KEYS.map((key, index) => (
						<span key={key} className={cn("h-0.5 w-4 rounded-full", index === scene ? "bg-foreground" : "bg-border")} />
					))}
				</div>
				<div className="flex justify-end px-4 pt-3 pb-4">
					<Button type="button" variant="primary" onClick={() => (onContinue ? onContinue() : onOpenChange(false))}>{t("projectBots.intro.continue")}</Button>
				</div>
			</DialogContent>
		</Dialog>
	);
}
