import {
	ArrowRight,
	ArrowRightLeft,
	ArrowUp,
	Check,
	ChevronLeft,
	Cloud,
	Ellipsis,
	FileText,
	Folder,
	GitPullRequest,
	Layers,
	MousePointer2,
	Pause,
	Pencil,
	Play,
	Plus,
	Search,
	Server,
	Settings,
	Smartphone,
	Users,
	type AppIcon,
} from "@/components/app-icons";
import { useReducedMotion } from "motion/react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { Trans, useTranslation } from "react-i18next";
import type { MessageKey } from "../../i18n";
import { isLocalOnly } from "../../lib/local-only";
import { cn } from "../../lib/utils";
import { AgentAvatar } from "../AgentAvatar";
import { AOMascot } from "../AOMascot";
import { LatticeLoader } from "../chat/LatticeLoader";
import { Button } from "../ui/button";
import { Pressable } from "../ui/pressable";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { compileScene } from "./showcase-timeline";

const SCENE_SECONDS = 5.8;
const STILL_SECONDS = 5.3;
const BOARD = { width: 800, height: 860 } as const;
const MAX_SCALE = 1.15;
const PROJECT_FILE = "redirect.ts";
const TEST_FILE = "redirect.test.ts";
const BRANCH = "fix/auth-redirect";
const ACCOUNTS = { work: "work@acme.dev", home: "me@home.dev" } as const;
const MODELS = { claude: ["Opus 5.6", "Sonnet 5.6", "Haiku 5.5"], codex: ["GPT-5.6 Sol", "GPT-5.6 Luna", "GPT-5.4 Mini"] } as const;
const RAIL = ["claude-code", "codex", "opencode", "cursor", "gemini", "copilot"] as const;
const MACHINES = { laptop: "MacBook Pro", remote: "mac-mini" } as const;
const PULL_REQUEST = 44;

type SceneRow = { id: string; icon: AppIcon; title: MessageKey; detail: MessageKey; Scene: () => ReactNode; needsInternet?: boolean };
const ALL_SCENES: readonly SceneRow[] = [
	{ id: "phone", icon: Smartphone, title: "firstRun.showcasePhone", detail: "firstRun.showcasePhoneDetail", Scene: PhoneScene, needsInternet: true },
	{ id: "accounts", icon: Users, title: "firstRun.showcaseAccounts", detail: "firstRun.showcaseAccountsDetail", Scene: AccountsScene },
	{ id: "agents", icon: ArrowRightLeft, title: "firstRun.showcaseAgents", detail: "firstRun.showcaseAgentsDetail", Scene: AgentsScene },
	{ id: "cloud", icon: Cloud, title: "firstRun.showcaseCloud", detail: "firstRun.showcaseCloudDetail", Scene: CloudScene, needsInternet: true },
];
const SCENES = isLocalOnly() ? ALL_SCENES.filter((scene) => !scene.needsInternet) : ALL_SCENES;

export type Showcase = {
	index: number;
	run: number;
	playing: boolean;
	seconds: RefObject<number>;
	progress: RefObject<HTMLSpanElement | null>;
	pick: (index: number) => void;
	next: () => void;
	togglePlaying: () => void;
};

export function useShowcase(): Showcase {
	const [state, setState] = useState({ index: 0, run: 0, playing: true, picked: false });
	const progress = useRef<HTMLSpanElement | null>(null);
	const seconds = useRef(0);
	const pick = useCallback((index: number) => {
		seconds.current = 0;
		setState((current) => ({ index, run: current.run + 1, playing: true, picked: true }));
	}, []);
	const next = useCallback(() => {
		seconds.current = 0;
		setState((current) => ({
			...current,
			index: current.picked ? current.index : (current.index + 1) % SCENES.length,
			run: current.run + 1,
		}));
	}, []);
	const togglePlaying = useCallback(() => setState((current) => ({ ...current, playing: !current.playing })), []);
	return { index: state.index, run: state.run, playing: state.playing, seconds, progress, pick, next, togglePlaying };
}

export function ShowcaseList({ showcase }: { showcase: Showcase }) {
	const { t } = useTranslation();
	return (
		<ul className="flex flex-col gap-1">
			{SCENES.map(({ id, icon: Icon, title, detail }, index) => {
				const selected = index === showcase.index;
				return (
					<li key={id}>
						<Pressable
							aria-pressed={selected}
							className={cn(
								"group relative flex w-full items-start gap-3 overflow-hidden rounded-lg p-3 transition-colors duration-fast hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
								selected && "bg-muted",
							)}
							onClick={() => showcase.pick(index)}
						>
							<span aria-hidden="true" className={cn("flex h-5 items-center", selected ? "text-foreground" : "text-muted-foreground")}>
								<Icon className="size-icon-md" />
							</span>
							<span className="min-w-0 flex-1">
								<span className={cn("block text-sm font-medium group-hover:text-foreground", selected ? "text-foreground" : "text-muted-foreground")}>{t(title)}</span>
								<span className="block pt-0.5 text-pretty text-xs text-muted-foreground">{t(detail)}</span>
							</span>
							{selected ? <span ref={showcase.progress} aria-hidden="true" className="showcase-progress" /> : null}
						</Pressable>
					</li>
				);
			})}
		</ul>
	);
}

export function ShowcaseStage({ showcase }: { showcase: Showcase }) {
	const { t } = useTranslation();
	const still = useReducedMotion() === true;
	const stageRef = useRef<HTMLDivElement>(null);
	const [size, setSize] = useState<{ width: number; height: number } | null>(null);
	const { index, run, playing, togglePlaying } = showcase;
	const { id, Scene } = SCENES[index];
	useLayoutEffect(() => {
		const stage = stageRef.current;
		if (!stage) return;
		const measure = () => setSize({ width: stage.clientWidth, height: stage.clientHeight });
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(stage);
		return () => observer.disconnect();
	}, []);
	const scale = size ? Math.min(MAX_SCALE, size.width / BOARD.width, size.height / BOARD.height) : 0;
	return (
		<div ref={stageRef} className="relative min-h-0 min-w-0 flex-1 overflow-hidden" data-testid="onboarding-showcase" data-scene={id}>
			{size ? (
				<div
					aria-hidden="true"
					inert
					className="showcase-board"
					style={{ "--board-scale": scale } as CSSProperties}
				>
					<ScenePlayer key={`${id}:${run}`} still={still} playing={playing} seconds={showcase.seconds} progress={showcase.progress} onEnd={showcase.next}>
						<Scene />
					</ScenePlayer>
				</div>
			) : null}
			{still ? null : (
				<Tooltip>
					<TooltipTrigger asChild>
						<Button
							type="button"
							variant="quiet"
							size="icon-sm"
							className="absolute right-4 bottom-3.5 z-30"
							aria-label={t(playing ? "firstRun.showcasePause" : "firstRun.showcasePlay")}
							onClick={togglePlaying}
						>
							{playing ? <Pause aria-hidden="true" className="size-icon-sm" /> : <Play aria-hidden="true" className="size-icon-sm" />}
						</Button>
					</TooltipTrigger>
					<TooltipContent>{t(playing ? "firstRun.showcasePause" : "firstRun.showcasePlay")}</TooltipContent>
				</Tooltip>
			)}
		</div>
	);
}

function ScenePlayer({ still, playing, seconds, progress, onEnd, children }: {
	still: boolean;
	playing: boolean;
	seconds: RefObject<number>;
	progress: RefObject<HTMLSpanElement | null>;
	onEnd: () => void;
	children: ReactNode;
}) {
	const ref = useRef<HTMLDivElement>(null);
	const apply = useRef<(seconds: number) => void>(() => {});
	useLayoutEffect(() => {
		const root = ref.current;
		if (!root) return;
		root.dataset.settling = "";
		apply.current = compileScene(root, BOARD.width);
		apply.current(still ? STILL_SECONDS : seconds.current);
		root.getBoundingClientRect();
		delete root.dataset.settling;
		const bar = progress.current;
		if (!bar || still) return;
		bar.style.transform = `scaleX(${seconds.current / SCENE_SECONDS})`;
		return () => { bar.style.removeProperty("transform"); };
	}, [progress, seconds, still]);
	useLayoutEffect(() => {
		if (still || playing) return;
		const paused = ref.current?.getAnimations?.({ subtree: true }) ?? [];
		for (const animation of paused) animation.pause();
		return () => { for (const animation of paused) animation.play(); };
	}, [playing, still]);
	useEffect(() => {
		if (still || !playing) return;
		let last = performance.now();
		let frame = requestAnimationFrame(function tick(now) {
			seconds.current += Math.min(0.1, Math.max(0, now - last) / 1000);
			last = now;
			if (seconds.current >= SCENE_SECONDS) {
				onEnd();
				return;
			}
			apply.current(seconds.current);
			if (progress.current) progress.current.style.transform = `scaleX(${seconds.current / SCENE_SECONDS})`;
			frame = requestAnimationFrame(tick);
		});
		return () => cancelAnimationFrame(frame);
	}, [onEnd, playing, progress, seconds, still]);
	return (
		<div ref={ref} className="showcase">
			<div className="showcase-scene" data-cue={still ? "0-99" : `0.02-${SCENE_SECONDS - 0.25}`}>{children}</div>
		</div>
	);
}

function Pointer({ path, clicks, until }: { path: string; clicks: string[]; until: number }) {
	return (
		<>
			{clicks.map((click) => <span key={click} className="showcase-ripple" data-ripple={click} />)}
			<span className="showcase-fade" data-cue={`0-${until}`}>
				<span className="showcase-pointer" data-path={path}><MousePointer2 className="size-icon-lg" /></span>
			</span>
		</>
	);
}

function Working({ cue }: { cue: string }) {
	const { t } = useTranslation();
	return (
		<div className="showcase-line showcase-fade" data-cue={cue}>
			<span className="showcase-live"><LatticeLoader /></span>
			{t("status.working")}
		</div>
	);
}

function PullRequestChip({ cue }: { cue: string }) {
	const { t } = useTranslation();
	return <div className="showcase-pr" data-cue={cue}><GitPullRequest />{t("firstRun.showcasePrOpen", { number: PULL_REQUEST })}</div>;
}

function EditedLine({ cue, file, added, removed }: { cue?: string; file: string; added: number; removed?: number }) {
	const { t } = useTranslation();
	return (
		<div className="showcase-line" data-cue={cue}>
			<Pencil />
			<span>{t("firstRun.showcaseEdited", { file })}</span>
			<span className="showcase-added">{`+${added}`}</span>
			{removed ? <span className="showcase-removed">{`-${removed}`}</span> : null}
		</div>
	);
}

function ReadLine() {
	const { t } = useTranslation();
	return <div className="showcase-line"><FileText />{t("firstRun.showcaseRead", { file: PROJECT_FILE })}</div>;
}

function AgentMark({ provider, account }: { provider: string; account?: "work" | "home" }) {
	return (
		<span className="showcase-mark">
			<AgentAvatar provider={provider} className="size-icon-sm" decorative />
			{account ? <b data-account={account}>{ACCOUNTS[account][0].toUpperCase()}</b> : null}
		</span>
	);
}

function ModelChip({ provider, model, account }: { provider: string; model: string; account?: "work" | "home" }) {
	const { t } = useTranslation();
	return <><AgentMark provider={provider} account={account} />{model}<small>{t("settings.models.effortLevel.high")}</small></>;
}

function DesktopWindow({ children, status, menu, chip, draft, className }: {
	children: ReactNode;
	status: ReactNode;
	menu?: ReactNode;
	chip?: ReactNode;
	draft?: ReactNode;
	className?: string;
}) {
	const { t } = useTranslation();
	const placeholder = t("chat.welcome.cloudPlaceholder");
	return (
		<div className={cn("showcase-window", className)}>
			<div className="showcase-sidebar">
				<div className="showcase-lights"><i /><i /><i /></div>
				<div className="showcase-brand"><AOMascot className="size-5" />{t("shell.orchestrator")}</div>
				<div className="showcase-heading">{t("shell.projects")}</div>
				<div className="showcase-project"><Folder />{t("firstRun.projectPlaceholder")}</div>
				<div className="showcase-session" data-selected=""><span className="showcase-status">{status}</span><span>{t("firstRun.exampleTask2")}</span></div>
				<div className="showcase-session"><span className="showcase-status"><i className="showcase-dot" /></span><span>{t("firstRun.exampleTask1")}</span></div>
				<div className="showcase-session"><span className="showcase-status"><i className="showcase-ring" /></span><span>{t("firstRun.exampleTask3")}</span></div>
			</div>
			<div className="showcase-panel">
				<div className="showcase-title">{t("firstRun.exampleTask2")}<Ellipsis /></div>
				<div className="showcase-chat">{children}</div>
				<div className="showcase-composer">
					<div className="showcase-draft">{draft ?? <span className="showcase-placeholder">{placeholder}</span>}</div>
					<div className="showcase-tools">
						<Plus />
						<span className="showcase-chip" data-anchor="chip" data-toggle={menu ? "0.64-2.12" : undefined}>{chip ?? <ModelChip provider="claude-code" model={MODELS.claude[0]} />}</span>
						<span className="showcase-send" data-anchor="send" data-toggle={draft ? "2.25-3.13" : undefined}><ArrowUp /></span>
					</div>
					{menu}
				</div>
			</div>
		</div>
	);
}

function PhoneRow({ status, title, time, project, machine, pr }: { status: ReactNode; title: string; time: string; project: string; machine: string; pr?: number }) {
	return (
		<div className="showcase-worker">
			<div><span className="showcase-status">{status}</span><b>{title}</b><time>{time}</time></div>
			<div><span>{project}</span>{pr ? <em><GitPullRequest />{`#${pr}`}</em> : null}<span>{machine}</span></div>
		</div>
	);
}

function PhoneScene() {
	const { t } = useTranslation();
	const project = t("firstRun.projectPlaceholder");
	const task = t("firstRun.exampleTask2");
	const question = t("firstRun.syncQuestion");
	const answer = t("firstRun.syncAnswer");
	const live = <span className="showcase-live"><LatticeLoader /></span>;
	return (
		<div className="showcase-phone">
			<div className="showcase-screen">
				<div className="showcase-statusbar"><span>{"9:41"}</span><i /></div>
				<div className="showcase-page">
					<div className="showcase-phone-actions"><span><GitPullRequest /></span><span><Settings /></span></div>
					<h5>{t("inspector.workers")}</h5>
					<div className="showcase-filters"><span data-selected=""><Check />{t("firstRun.showcaseAllMachines")}</span><span>{MACHINES.laptop}</span><span>{MACHINES.remote}</span></div>
					<PhoneRow
						status={<><span className="showcase-fade" data-cue="0-0.2">{live}</span><span className="showcase-alert showcase-fade" data-cue="0.2-99">{"!"}</span></>}
						title={task} time={t("inspector.workersTime.now")} project={project} machine={MACHINES.laptop}
					/>
					<PhoneRow status={live} title={t("firstRun.exampleTask4")} time={t("inspector.workersTime.minutes", { n: 1 })} project={project} machine={MACHINES.remote} />
					<PhoneRow status={<i className="showcase-ring" />} title={t("firstRun.exampleTask1")} time={t("inspector.workersTime.minutes", { n: 2 })} project={project} machine={MACHINES.laptop} pr={41} />
					<PhoneRow status={<i className="showcase-ring" />} title={t("firstRun.exampleTask3")} time={t("inspector.workersTime.hours", { n: 1 })} project={project} machine={MACHINES.laptop} />
					<div className="showcase-tabs"><div><span data-selected=""><Layers />{t("inspector.workers")}</span><span><Folder />{t("shell.projects")}</span></div><i><Pencil /></i></div>
				</div>
				<div className="showcase-notification" data-anchor="notification" data-cue="0.3-1.87">
					<AOMascot className="size-9" />
					<span><b>{task}</b>{question}</span>
					<time>{t("inspector.workersTime.now")}</time>
				</div>
				<div className="showcase-page showcase-pushed" data-cue="1.66-99">
					<div className="showcase-phone-header"><i><ChevronLeft /></i><span><b>{task}</b>{project}</span></div>
					<div className="showcase-chat">
						<div className="showcase-user">{task}</div>
						<ReadLine />
						<div>{t("firstRun.showcaseFinding")}</div>
						<div className="showcase-user" data-cue="3.3-99">{answer}</div>
						<div className="showcase-stack"><Working cue="3.5-4.16" /><div data-cue="4.2-99">{t("firstRun.showcaseFixed")}</div></div>
						<PullRequestChip cue="4.5-99" />
					</div>
					<div className="showcase-phone-composer" data-cue="3.35-99">{t("firstRun.showcaseMessage")}<i /></div>
					<div className="showcase-question" data-cue="2-3.25">
						<b>{question}</b>
						<div data-anchor="answer" data-toggle="3-9"><i><Check /></i>{answer}</div>
						<div><i /> {t("firstRun.showcaseHome")}</div>
					</div>
				</div>
				<span className="showcase-ripple" data-touch="" data-ripple="1.42,195,92" />
				<span className="showcase-ripple" data-touch="" data-ripple="2.95,150,736" />
			</div>
		</div>
	);
}

function AccountRow({ account, inUse, used, limit }: { account: "work" | "home"; inUse: string; used: string; limit?: number }) {
	const { t } = useTranslation();
	return (
		<div className="showcase-account">
			<b data-account={account}>{ACCOUNTS[account][0].toUpperCase()}</b>
			<div>
				<div>
					<span>{ACCOUNTS[account]}</span>
					<span className="showcase-in-use showcase-fade" data-cue={inUse}>{t("firstRun.showcaseInUse")}</span>
					<span className="showcase-stack">
						<span className="showcase-fade" data-cue={`0-${limit ?? 99}`} data-percent={used} data-percent-label={t("contextMeter.percentUsed", { percent: "%n" })} />
						{limit ? <span className="showcase-limit showcase-fade" data-cue={`${limit}-99`}>{t("usage.cloudLimits.limitReached")}</span> : null}
					</span>
				</div>
				<div className="showcase-meter" data-toggle={limit ? `${limit}-99` : undefined}><i data-meter={used} /></div>
			</div>
		</div>
	);
}

function AccountsScene() {
	const { t } = useTranslation();
	return (
		<>
			<DesktopWindow
				className="showcase-window-accounts"
				status={<><span className="showcase-live showcase-fade" data-cue="0-4.6"><LatticeLoader /></span><i className="showcase-dot showcase-fade" data-cue="4.6-99" /></>}
				chip={(
					<span className="showcase-stack">
						<span className="showcase-model showcase-fade" data-cue="0-2.9"><ModelChip provider="claude-code" model={MODELS.claude[0]} account="work" /></span>
						<span className="showcase-model showcase-fade" data-cue="2.9-99"><ModelChip provider="claude-code" model={MODELS.claude[0]} account="home" /></span>
					</span>
				)}
			>
				<div className="showcase-user">{t("firstRun.exampleTask2")}</div>
				<ReadLine />
				<div className="showcase-stack">
					<Working cue="0-2.25" />
					<div className="showcase-moved" data-cue="2.4-99">{t("chat.accountHandoff", { email: ACCOUNTS.home })}<span>{t("chat.accountHandoffRetried")}</span></div>
				</div>
				<div className="showcase-stack"><Working cue="3.4-4.05" /><EditedLine cue="4.1-99" file={PROJECT_FILE} added={6} removed={2} /></div>
				<div data-cue="4.6-99">{t("firstRun.showcaseFixed")}</div>
			</DesktopWindow>
			<div className="showcase-card showcase-accounts">
				<div className="showcase-card-title"><AgentMark provider="claude-code" />{t("firstRun.showcaseAccountsHeading", { agent: "Claude Code" })}</div>
				<AccountRow account="work" inUse="0-2.73" used="0,0.86;1.25,0.88;2.2,1" limit={2.2} />
				<AccountRow account="home" inUse="2.73-99" used="0,0.12;3.2,0.12;5.4,0.17" />
				<div className="showcase-account"><span>{t("settings.agentAccounts.handoff")}</span><span className="showcase-switch" data-anchor="switch" data-toggle="0.9-99"><i /></span></div>
			</div>
			<Pointer path="0,560,800;0.7,@switch;1.2,@switch;1.56,700,800" clicks={["0.8,@switch"]} until={1.43} />
		</>
	);
}

function AgentsScene() {
	const { t } = useTranslation();
	const models = (agent: keyof typeof MODELS, cue: string) => (
		<div className="showcase-fade" data-cue={cue}>
			{MODELS[agent].map((model, index) => <div key={model} className="showcase-option" data-selected={index === 0 ? "" : undefined}>{model}{index === 0 ? <Check /> : null}</div>)}
		</div>
	);
	return (
		<>
			<DesktopWindow
				className="showcase-window-agents"
				status={<><span className="showcase-live showcase-fade" data-cue="3.25-4.7"><LatticeLoader /></span><i className="showcase-dot showcase-fade" data-cue="0-3.25,4.7-99" /></>}
				chip={(
					<span className="showcase-stack">
						<span className="showcase-model showcase-fade" data-cue="0-2.1"><ModelChip provider="claude-code" model={MODELS.claude[0]} /></span>
						<span className="showcase-model showcase-fade" data-cue="2.1-99"><ModelChip provider="codex" model={MODELS.codex[0]} /></span>
					</span>
				)}
				draft={(
					<span className="showcase-stack">
						<span className="showcase-placeholder showcase-fade" data-cue="0-2.23,3.13-99">{t("chat.welcome.cloudPlaceholder")}</span>
						<span className="showcase-fade" data-cue="2.23-3.13"><span data-typed="2.25,2.8" data-text={t("firstRun.showcaseFollowUp")} /><i className="showcase-caret" /></span>
					</span>
				)}
				menu={(
					<div className="showcase-card showcase-menu" data-cue="0.73-2.12">
						<div className="showcase-search"><Search />{t("agentSwitch.search")}</div>
						<div className="showcase-rail">
							{RAIL.map((provider, index) => (
								<span key={provider} data-anchor={provider} data-toggle={index === 0 ? "0-1.45" : index === 1 ? "1.45-99" : undefined}><AgentAvatar provider={provider} className="size-5" decorative /></span>
							))}
						</div>
						<div className="showcase-stack">{models("claude", "0-1.45")}{models("codex", "1.45-99")}</div>
					</div>
				)}
			>
				<div className="showcase-user">{t("firstRun.exampleTask2")}</div>
				<EditedLine file={PROJECT_FILE} added={6} removed={2} />
				<div>{t("firstRun.showcaseFixed")}</div>
				<div className="showcase-user" data-cue="3.15-99">{t("firstRun.showcaseFollowUp")}</div>
				<div className="showcase-switched" data-cue="3.25-99">
					<span className="showcase-stack">
						<span className="showcase-fade" data-cue="0-3.6">{t("agentSwitch.switching")}</span>
						<span className="showcase-handoff showcase-fade" data-cue="3.6-99">
							{t("agentSwitch.switched")}
							<span><AgentMark provider="claude-code" />{MODELS.claude[0]}</span>
							<ArrowRight />
							<span data-selected=""><AgentMark provider="codex" />{MODELS.codex[0]}</span>
						</span>
					</span>
				</div>
				<div className="showcase-stack"><Working cue="3.9-4.35" /><EditedLine cue="4.4-99" file={TEST_FILE} added={48} /></div>
				<div data-cue="4.7-99">{t("firstRun.showcaseTestsAdded")}</div>
			</DesktopWindow>
			<Pointer path="0,520,790;0.57,@chip;0.9,@chip;1.35,@codex;2.12,@codex;2.4,470,780;2.55,470,780;2.99,@send;3.3,@send;3.7,620,800" clicks={["0.6,@chip", "1.4,@codex", "3.06,@send"]} until={3.5} />
		</>
	);
}

function MoveStep({ from, to, children }: { from: number; to: number; children: ReactNode }) {
	return (
		<div className="showcase-step">
			<span className="showcase-stack">
				<span className="showcase-live showcase-fade" data-cue={`${from}-${to}`}><LatticeLoader /></span>
				<span className="showcase-done showcase-fade" data-cue={`${to}-99`}><Check /></span>
			</span>
			{children}
		</div>
	);
}

function PlaceCard({ cue, icon: Icon, name, provider, title, children, className }: { cue: string; icon: AppIcon; name: string; provider: string; title: string; children: ReactNode; className: string }) {
	return (
		<div className={cn("showcase-card showcase-place", className)} data-cue={cue}>
			<div><Icon />{name}</div>
			<b><AgentMark provider={provider} />{title}</b>
			<div className="showcase-stack">{children}</div>
		</div>
	);
}

function Activity({ cue, children }: { cue: string; children: ReactNode }) {
	return <span className="showcase-line showcase-fade" data-cue={cue}><span className="showcase-live"><LatticeLoader /></span>{children}</span>;
}

function CloudScene() {
	const { t } = useTranslation();
	return (
		<>
			<div className="showcase-room">
				<div className="showcase-base showcase-fade" data-cue="2.35-99" />
				<div className="showcase-shut showcase-fade" data-cue="3.57-99" />
				<div className="showcase-lid" data-path="0,0,0,1;2.2,0,0,1;2.8,0,0,0.6" data-shut="3.1,3.7">
					<div className="showcase-bezel showcase-fade" data-cue="2.3-99" />
					<DesktopWindow status={<><span className="showcase-live showcase-fade" data-cue="0-0.95"><LatticeLoader /></span><i className="showcase-ring showcase-fade" data-cue="0.95-99" /></>}>
						<div className="showcase-user">{t("firstRun.exampleTask2")}</div>
						<ReadLine />
						<div>{t("firstRun.showcaseFinding")}</div>
						<Working cue="0-0.95" />
					</DesktopWindow>
				</div>
			</div>
			<div className="showcase-card showcase-move" data-cue="0-2.15">
				<h5>{t("move.title")}</h5>
				<p><Trans t={t} i18nKey="move.summaryExisting" values={{ project: t("firstRun.projectPlaceholder") }} components={{ project: <b /> }} /></p>
				<div className="showcase-stack">
					<p className="showcase-fade" data-cue="0-0.85">{t("move.noteAgentWorking")}</p>
					<div className="showcase-fade" data-cue="0.85-99">
						<MoveStep from={0.88} to={1.09}>{t("move.step.stop")}</MoveStep>
						<MoveStep from={1.09} to={1.41}>{t("move.step.export", { branch: BRANCH })}</MoveStep>
						<MoveStep from={1.41} to={1.74}>{t("move.step.import")}</MoveStep>
						<MoveStep from={1.74} to={1.95}>{t("move.step.complete")}</MoveStep>
					</div>
				</div>
				<div className="showcase-buttons">
					<span>{t("confirm.cancel")}</span>
					<span className="showcase-stack" data-anchor="move" data-primary="">
						<span className="showcase-fade" data-cue="0-0.85">{t("move.submit")}</span>
						<span className="showcase-fade" data-cue="0.85-99">{t("move.moving")}</span>
					</span>
				</div>
			</div>
			<div data-path="0,0,0;3.6,0,0;4.2,0,150">
				<PlaceCard className="showcase-place-start" cue="2.6-99" icon={Cloud} name={t("remote.aoCloud")} provider="claude-code" title={t("firstRun.exampleTask2")}>
					<Activity cue="0-3.87">{t("firstRun.sandboxEditing", { file: PROJECT_FILE })}</Activity>
					<Activity cue="3.87-4.6">{t("firstRun.showcaseRunningTests")}</Activity>
					<span className="showcase-line showcase-opened showcase-fade" data-cue="4.6-99"><GitPullRequest />{t("firstRun.showcasePrOpen", { number: PULL_REQUEST })}</span>
				</PlaceCard>
				<PlaceCard className="showcase-place-end" cue="2.73-99" icon={Server} name={MACHINES.remote} provider="codex" title={t("firstRun.exampleTask4")}>
					<Activity cue="0-4.27">{t("firstRun.sandboxEditing", { file: "search.ts" })}</Activity>
					<Activity cue="4.27-99">{t("firstRun.showcaseRunningTests")}</Activity>
				</PlaceCard>
			</div>
			<Pointer path="0,560,760;0.6,@move;1.2,@move;1.7,640,770" clicks={["0.7,@move"]} until={1.47} />
		</>
	);
}
