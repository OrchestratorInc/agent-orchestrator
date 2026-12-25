import { CalendarClock, ChevronRight, Ellipsis, Eye, Gauge, Package, PanelLeft, Plus, Search } from "@/components/app-icons";
import { useReducedMotion } from "motion/react";
import { type CSSProperties, memo, type ReactNode, useEffect, useRef, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { play } from "../../../../../packages/shared/orchestrator/bot-idle";
import { type Pose, rest } from "../../lib/bot-figure";
import { botBubbleColorVar } from "../../lib/bot-palette";
import { MOTION_MS } from "../../lib/motion";
import { cn } from "../../lib/utils";
import { AgentAvatar } from "../AgentAvatar";
import { BotMascot } from "../bots/BotMascot";
import { FollowUpFiredLabel } from "../bots/OrchestratorFollowUpLine";
import { BotWorkingBubble, type WorkingPhrase } from "../chat/BotWorkingBubble";
import { REPLY_BUBBLE_CLASS } from "../chat/chatBubble";
import { humanBubbleClass } from "../chat/ChatTimelineItems";
import { PULL_REQUEST_CHIP_CLASS } from "../chat/PullRequestLink";
import { WorkingSweep } from "../chat/WorkingSweep";
import { prStateIcon } from "../PRPills";
import { SessionActivityGlyph, SessionMarkerIcon } from "../SessionMarkerGlyph";
import { type Body, BOT_SIZE, dropIn, hop, nudge, type Pile, seenY, stepPile } from "./bot-pile";

const CAST = [
	{ name: "Pico", look: "teal.pianist" },
	{ name: "Otto", look: "amber.drummer" },
	{ name: "Lyra", look: "violet.arranger" },
	{ name: "Remy", look: "orange.guitarist" },
	{ name: "Echo", look: "green.listener" },
	{ name: "Juno", look: "red" },
	{ name: "Mika", look: "blue.tuner" },
	{ name: "Nova", look: "pink.singer" },
	{ name: "Fitz", look: "teal.trumpeter" },
	{ name: "Bash", look: "violet.crash" },
	{ name: "Suki", look: "blue" },
	{ name: "Dex", look: "red.drummer" },
	{ name: "Wren", look: "green.singer" },
	{ name: "Kip", look: "amber.tuner" },
	{ name: "Zola", look: "pink.pianist" },
	{ name: "Ravi", look: "blue.guitarist" },
	{ name: "Tess", look: "orange.arranger" },
	{ name: "Milo", look: "violet.listener" },
	{ name: "Cleo", look: "red.trumpeter" },
	{ name: "Gus", look: "green.crash" },
] as const;

/** The bots' layer, `scale-72`. */
const STAGE_SCALE = 0.72;
const ROW = { face: 32, x: 35, y: 154, pitch: 54 };
const between = (min: number, max: number) => min + Math.random() * (max - min);
const GRINS: readonly Pose[] = [{ eyes: "smile" }, { eyes: "squint" }, { dx: -1 }, { dx: 1 }, { dy: -1 }, rest];

type Face = { play: () => void; hold: (pose: Pose) => void };

const Bot = memo(function Bot({ look, index, onNode, onFace }: {
	look: string;
	index: number;
	onNode: (index: number, node: HTMLDivElement | null) => void;
	onFace: (index: number, face: Face) => void;
}) {
	const [pose, setPose] = useState<Pose>(rest);
	useEffect(() => {
		let timer: number | undefined;
		onFace(index, {
			hold: (next) => {
				window.clearTimeout(timer);
				setPose(next);
			},
			play: () => {
				window.clearTimeout(timer);
				let step = 0;
				const next = () => {
					const frame = play[step++];
					setPose(frame ? frame[1] : rest);
					if (frame) timer = window.setTimeout(next, frame[0]);
				};
				next();
			},
		});
		return () => window.clearTimeout(timer);
	}, [index, onFace]);
	return (
		<div ref={(node) => onNode(index, node)} className="invisible absolute top-0 left-0 -mt-14 -ml-14">
			<BotMascot color={look} pose={pose} className="block size-28" />
		</div>
	);
});

const SCENES = ["repos", "routines", "watches", "objective"] as const;
type Scene = (typeof SCENES)[number];

const SCRIPT = {
	repos: { ask: "projectBots.intro.demo.reposAsk", beats: [900, 1500, 2800], before: "projectBots.intro.demo.reposBefore", after: "projectBots.intro.demo.reposAfter" },
	routines: { ask: "projectBots.intro.demo.routineAsk", beats: [2000, 3000], before: "projectBots.intro.demo.routineBefore", after: "projectBots.intro.demo.routineAfter" },
	watches: { ask: "projectBots.intro.demo.watchAsk", beats: [600, 1800, 2800], before: "projectBots.intro.demo.watchBefore", after: "projectBots.intro.demo.watchAfter" },
	objective: { ask: undefined, beats: [1300, 3000], before: "projectBots.intro.demo.objectiveBefore", after: "projectBots.intro.demo.objectiveAfter" },
} as const satisfies Record<Scene, { ask?: string; beats: readonly number[]; before: string; after: string }>;

type Chat = { turn: number; asked: boolean; step: number; working?: WorkingPhrase };

const colorOf = (index: number) => CAST[index].look.split(".")[0];

function pickTeam(): number[] {
	const team: number[] = [];
	for (const index of CAST.map((_, i) => i).sort(() => Math.random() - 0.5)) {
		if (team.length < SCENES.length && !team.some((other) => colorOf(other) === colorOf(index))) team.push(index);
	}
	return team;
}

const PrOpen = prStateIcon.open;

function PrChip({ children }: { children?: ReactNode }) {
	return (
		<span data-pr-chip="" className={PULL_REQUEST_CHIP_CLASS}>
			<PrOpen.icon aria-hidden="true" className={cn("size-icon-sm shrink-0 self-center", PrOpen.className)} />
			<span>{children}</span>
		</span>
	);
}

/** Drawn as WorkerUpdates draws a worker's card in a bot's chat. */
function WorkerCard({ name, working }: { name: string; working: boolean }) {
	return (
		<div className="chat-reply-enter chat-agent-card flex w-fit max-w-100 min-w-0 items-center gap-2.5 px-3 py-2.5 text-sm leading-body-md text-foreground">
			<AgentAvatar decorative provider="claude-code" className="size-icon-md shrink-0" />
			<span className={cn("min-w-0 flex-1 truncate", working && "chat-working-sweep-host")}>
				<span className={cn(working && "text-muted-foreground")}>{name}</span>
				{working ? <WorkingSweep text={name} /> : null}
			</span>
			<span className="flex size-icon-sm shrink-0 items-center justify-center">
				{working ? <SessionActivityGlyph state="working" /> : <SessionMarkerIcon marker="ready" />}
			</span>
			<ChevronRight className="size-icon-md shrink-0 text-passive" />
		</div>
	);
}

function Reply({ above, below, children }: { above?: boolean; below?: boolean; children: ReactNode }) {
	return (
		<div data-bubble-row="" className="flex">
			<div
				data-bubble-join-above={above ? "" : undefined}
				data-bubble-join-below={below ? "" : undefined}
				className={cn("chat-reply-enter", REPLY_BUBBLE_CLASS)}
			>
				{children}
			</div>
		</div>
	);
}

/** Drawn as OrchestratorFollowUpLine draws a watch the bot set up. */
function WatchLine() {
	const { t } = useTranslation();
	return (
		<div className="chat-reply-enter flex min-w-0 items-center gap-1.5 pt-1.5 text-caption text-muted-foreground">
			<Eye className="size-icon-xs shrink-0" />
			<span className="truncate">{t("followUps.line.watching", { what: "#231", condition: t("followUps.pr.ciFinished") })}</span>
		</div>
	);
}

function SceneReplies({ scene, step }: { scene: Scene; step: number }) {
	const { t } = useTranslation();
	const pr = { pr: <PrChip /> };
	switch (scene) {
		case "repos":
			return (
				<>
					{step >= 1 ? (
						<div className="flex flex-col items-start gap-0.5 pb-1">
							<WorkerCard name={t("projectBots.intro.demo.reposWeb")} working={step < 3} />
							<WorkerCard name={t("projectBots.intro.demo.reposDocs")} working={step < 3} />
						</div>
					) : null}
					{step >= 2 ? <Reply below={step >= 3}>{t("projectBots.intro.demo.reposStarted")}</Reply> : null}
					{step >= 3 ? <Reply above><Trans t={t} i18nKey="projectBots.intro.demo.reposReady" components={pr} /></Reply> : null}
				</>
			);
		case "watches":
			return (
				<>
					{step >= 1 ? <Reply>{t("projectBots.intro.demo.watchSet")}</Reply> : null}
					{step >= 2 ? <WatchLine /> : null}
					{step >= 3 ? (
						<div className="flex flex-col gap-1.5 pt-5">
							<FollowUpFiredLabel kind="watch" />
							<Reply><Trans t={t} i18nKey="projectBots.intro.demo.watchFired" components={pr} /></Reply>
						</div>
					) : null}
				</>
			);
		case "routines":
			return (
				<>
					{step >= 1 ? <Reply below={step >= 2}>{t("projectBots.intro.demo.routineSet")}</Reply> : null}
					{step >= 2 ? <Reply above>{t("projectBots.intro.demo.result")}</Reply> : null}
				</>
			);
		case "objective":
			return (
				<>
					{step >= 1 ? <Reply below={step >= 2}><Trans t={t} i18nKey="projectBots.intro.demo.objectiveTested" components={pr} /></Reply> : null}
					{step >= 2 ? <Reply above>{t("projectBots.intro.demo.objectiveAsk")}</Reply> : null}
				</>
			);
	}
}

/** Drawn as ProjectBotsSidebar draws a bot's row, without its face: the bot that lands there is the face. */
function SidebarRow({ name, detail, active, unread, working, shown }: {
	name: string;
	detail: string;
	active: boolean;
	unread: boolean;
	working: boolean;
	shown: boolean;
}) {
	const { t } = useTranslation();
	return (
		<div className={cn("relative h-12 rounded-lg transition-opacity duration-moderate ease-out motion-reduce:transition-none", active && "bg-interactive-active", shown ? "opacity-100" : "opacity-0")}>
			<div className="absolute top-1.5 right-14 left-13 flex h-5 items-center gap-1 text-sm text-foreground">
				<span className={cn("truncate", (active || unread) && "font-medium")}>{name}</span>
				<ChevronRight className="size-icon-xs shrink-0 text-muted-foreground" />
			</div>
			<span className={cn("absolute right-10 bottom-1.5 left-13 truncate text-caption", unread ? "text-foreground" : "text-passive")}>{detail}</span>
			<div className="absolute inset-y-1.5 right-2 flex flex-col items-end text-caption tabular-nums">
				<span className="flex h-5 items-center text-muted-foreground">{t("inspector.workersTime.now")}</span>
				{working ? (
					<span className="inline-flex px-1.5"><SessionActivityGlyph state="working" /></span>
				) : unread ? (
					<span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 font-medium leading-none text-primary-foreground">1</span>
				) : null}
			</div>
		</div>
	);
}

function ChatPage({ bot, chat }: { bot: (typeof CAST)[number]; chat: Chat }) {
	const { t } = useTranslation();
	const scene = SCENES[chat.turn];
	const { ask } = SCRIPT[scene];
	return (
		<div data-bot-bubbles="" style={{ "--bot-bubble": botBubbleColorVar(bot.look) } as CSSProperties}>
			<div data-bubble-turn="" className="px-5 pt-4">
				<div key={scene} data-bubble-stack="" className="flex flex-col">
					{ask && chat.asked ? (
						<div data-bubble-user="" className="flex justify-end">
							<div className={cn("chat-human-message-enter", humanBubbleClass())}>{t(ask)}</div>
						</div>
					) : null}
					<SceneReplies scene={scene} step={chat.step} />
					{chat.working ? <BotWorkingBubble face={<BotMascot color={bot.look} size="sm" />} phrase={chat.working} /> : null}
				</div>
			</div>
		</div>
	);
}

export function BotCast() {
	const { t } = useTranslation();
	const reduce = useReducedMotion() ?? false;
	const [team] = useState(pickTeam);
	const stage = useRef<HTMLDivElement>(null);
	const nodes = useRef<(HTMLDivElement | null)[]>([]);
	const faces = useRef<Face[]>([]);
	const [onNode] = useState(() => (index: number, node: HTMLDivElement | null) => {
		nodes.current[index] = node;
	});
	const [onFace] = useState(() => (index: number, face: Face) => {
		faces.current[index] = face;
	});
	const [landed, setLanded] = useState(0);
	const [alone, setAlone] = useState(false);
	const [done, setDone] = useState(0);
	const [chat, setChat] = useState<Chat>();

	useEffect(() => {
		const width = (stage.current?.clientWidth ?? 0) / STAGE_SCALE;
		const height = (stage.current?.clientHeight ?? 0) / STAGE_SCALE;
		const pile: Pile = { bodies: [], width, height, floor: true };
		const dropped: (Body | undefined)[] = CAST.map(() => undefined);
		const seat = (row: number) => ({
			x: ROW.x / STAGE_SCALE,
			y: (ROW.y + row * ROW.pitch) / STAGE_SCALE,
			scale: ROW.face / BOT_SIZE / STAGE_SCALE,
		});
		const draw = () => {
			dropped.forEach((body, index) => {
				const node = nodes.current[index];
				if (!node || !body) return;
				node.style.visibility = "visible";
				node.style.transform = `translate(${body.x}px, ${seenY(pile, body)}px) matrix(${1 + body.flat}, ${body.skew}, ${body.skew}, ${1 - body.flat}, 0, 0) rotate(${body.angle}rad) scale(${body.scale})`;
			});
		};

		if (reduce || !width) {
			team.forEach((index, row) => {
				dropped[index] = { ...dropIn(width, 0.5), ...seat(row), angle: 0, spin: 0 };
			});
			draw();
			setAlone(true);
			setLanded(team.length);
			setDone(1);
			setChat({ turn: 0, asked: true, step: SCRIPT[SCENES[0]].beats.length });
			return;
		}

		// One clock for the pile and the chats, which stops while the window is hidden.
		let clock = 0;
		let last = 0;
		let frame = 0;
		let waiting: { at: number; go: () => void }[] = [];
		const wait = (ms: number) => new Promise<void>((go) => waiting.push({ at: clock + ms / 1000, go }));
		const tick = (now: number) => {
			const seconds = last ? Math.min(0.034, (now - last) / 1000) : 0;
			last = now;
			clock += seconds;
			if (pile.bodies.length) {
				stepPile(pile, seconds);
				draw();
			}
			const due = waiting.filter((item) => item.at <= clock);
			waiting = waiting.filter((item) => item.at > clock);
			for (const item of due) item.go();
			frame = requestAnimationFrame(tick);
		};
		frame = requestAnimationFrame(tick);

		let picked = false;
		const fidget = async (index: number, body: Body) => {
			await wait(between(300, 900));
			while (!picked) {
				if (body.touching && Math.random() < 0.1) hop(body);
				if (Math.random() < 0.3) {
					faces.current[index]?.play();
					await wait(between(900, 1600));
				} else {
					faces.current[index]?.hold(GRINS[Math.floor(Math.random() * GRINS.length)]);
					await wait(between(500, 1100));
				}
			}
		};

		const land = async (index: number, row: number) => {
			await wait(520);
			setLanded(row + 1);
			faces.current[index]?.hold(rest);
		};

		const playChat = async (turn: number) => {
			const { ask, beats } = SCRIPT[SCENES[turn]];
			setChat({ turn, asked: false, step: 0 });
			await wait(350);
			if (ask) {
				setChat({ turn, asked: true, step: 0 });
				await wait(450);
			}
			setChat({ turn, asked: true, step: 0, working: ask ? "thinking" : "working" });
			await wait(1000);
			for (const [index, pause] of beats.entries()) {
				setChat({ turn, asked: true, step: index + 1 });
				if (index === beats.length - 1) setDone((count) => Math.max(count, turn + 1));
				await wait(pause);
			}
		};

		void (async () => {
			setLanded(0);
			setAlone(false);
			setDone(0);
			setChat(undefined);
			await wait(MOTION_MS.slow);
			const order = CAST.map((_, index) => index).sort(() => Math.random() - 0.5);
			const places = CAST.map((_, index) => (index + between(0.2, 0.8)) / CAST.length).sort(() => Math.random() - 0.5);
			for (const [turn, index] of order.entries()) {
				const body = dropIn(width, places[turn]);
				dropped[index] = body;
				pile.bodies.push(body);
				void fidget(index, body);
				await wait(between(50, 110));
			}
			await wait(1500);

			picked = true;
			for (const [row, index] of team.entries()) {
				const body = dropped[index]!;
				faces.current[index]?.hold({ eyes: "smile" });
				hop(body, 0);
				await wait(150);
				nodes.current[index]!.style.zIndex = "1";
				body.target = seat(row);
				body.vy = -500;
				body.flatSpeed -= 5;
				nudge(pile, body);
				void land(index, row);
				await wait(110);
			}
			await wait(200);
			pile.floor = false;
			await wait(1300);
			setAlone(true);
			pile.bodies = team.map((index) => dropped[index]!);
			void wait(1500).then(() => {
				pile.bodies = [];
			});

			for (let turn = 0; ; turn = (turn + 1) % SCENES.length) await playChat(turn);
		})();

		// Dropping what was waiting ends the scene.
		return () => {
			waiting = [];
			picked = true;
			cancelAnimationFrame(frame);
		};
	}, [reduce, team]);

	const open = chat ? CAST[team[chat.turn]] : undefined;
	return (
		<div
			ref={stage}
			role="img"
			aria-label={t("projectBots.intro.previewLabel")}
			data-bot-cast=""
			className="relative h-93 w-full shrink-0 select-none overflow-hidden border-b border-(--color-border-settings-dialog) bg-sidebar"
		>
			<div aria-hidden="true" className="pointer-events-none absolute inset-0 flex">
				<div className="relative w-60 shrink-0">
					<PanelLeft className="absolute top-4.5 left-51.5 size-icon-md text-muted-foreground" />
					<div className="absolute top-16.25 left-5 flex gap-4 text-muted-foreground">
						<CalendarClock className="size-icon-sm" />
						<Package className="size-icon-sm" />
						<Gauge className="size-icon-sm" />
					</div>
					<Search className="absolute top-16.25 left-51.5 size-icon-sm text-muted-foreground" />
					<div className="absolute top-23.5 right-2.25 left-2.25">
						<div className="flex h-9 items-center gap-0.5 pr-1 pl-1.5 text-sm font-medium text-foreground">
							<span className="flex-1">{t("shell.orchestrators")}</span>
							<span className="inline-flex size-6 items-center justify-center"><Plus className="size-icon-sm text-muted-foreground" /></span>
							<span className="inline-flex size-6 items-center justify-center"><Ellipsis className="size-icon-sm text-muted-foreground" /></span>
						</div>
						<div className="flex flex-col gap-1.5">
							{SCENES.map((scene, row) => (
								<SidebarRow
									key={scene}
									name={CAST[team[row]].name}
									detail={t(done > row ? SCRIPT[scene].after : SCRIPT[scene].before)}
									active={chat?.turn === row}
									working={chat?.turn === row && Boolean(chat.working)}
									unread={chat !== undefined && scene === "objective" && done <= row && chat.turn !== row}
									shown={landed > row}
								/>
							))}
						</div>
					</div>
				</div>
				<div className="flex min-w-0 flex-1 flex-col pl-1.75">
					<div className="flex h-12.5 shrink-0 items-center gap-2 px-4 text-sm font-semibold text-foreground">
						{open ? <><BotMascot color={open.look} size="sm" />{open.name}</> : null}
					</div>
					<div className="min-h-0 flex-1 overflow-hidden rounded-tl-lg bg-background dark:bg-black/15">
						{open && chat ? <ChatPage bot={open} chat={chat} /> : null}
					</div>
				</div>
			</div>
			<div aria-hidden="true" className="pointer-events-none absolute inset-0 origin-top-left scale-72">
				{CAST.map((member, index) =>
					alone && !team.includes(index) ? null : <Bot key={member.name} index={index} look={member.look} onNode={onNode} onFace={onFace} />,
				)}
			</div>
		</div>
	);
}
