import { focusManager, useQuery, useQueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Check, LoaderCircle, Play, SquareTerminal, X } from "@/components/app-icons";
import { useCloudCp } from "../../hooks/useCloudCp";
import { useCloudMeUserId } from "../../hooks/useCloudMeUserId";
import { CloudCpError } from "../../lib/cloud-cp";
import type { CloudCpCommandRun, CloudCpCommandRunList, CloudCpRunCommandRequest } from "../../lib/cloud-cp/types";
import { describeCloudError } from "../../lib/cloud-error-copy";
import { cn } from "../../lib/utils";
import { ConfirmDialog } from "../ConfirmDialog";
import { Button } from "../ui/button";
import { CHAT_BOX_CLASS, ChatBoxHeader } from "./ChatBox";

type RunCommand = (input: CloudCpRunCommandRequest, idempotencyKey: string) => Promise<void>;

type CommandRunControls = {
	runs: readonly CloudCpCommandRun[];
	canRun: boolean;
	userId?: string;
	stop: (runId: string) => Promise<void>;
	ask: (command: string, sourceId: string) => void;
	sentRuns: ReadonlySet<string>;
	sendToAgent?: (text: string, runId: string) => Promise<void>;
};

type AskedRun = { id: string; scope: string; command: string; sourceId: string; start: RunCommand };

export const CommandRunsContext = createContext<CommandRunControls | undefined>(undefined);
export const CommandSourceContext = createContext<string | undefined>(undefined);

const SHELL_LANGUAGES = new Set(["bash", "sh", "shell", "zsh"]);
const RUN_POLL_MS = 1_500;
const QUICK_RUN_POLLS = 10;
const LONG_RUN_POLL_MS = 5_000;
const RUNS_REFRESH_MS = 60_000;
const SENT_OUTPUT_CHARS = 16_000;
const PREVIEW_COLUMNS = 50;
const DANGERS = ["delete", "force_push", "deploy", "root", "download_and_run", "hidden"] as const;

const isActive = (run: CloudCpCommandRun) => run.state === "running" || run.state === "stopping";

export function useCommandRuns({ orgId, sessionId, enabled, sendToAgent }: {
	orgId?: string;
	sessionId: string;
	enabled: boolean;
	sendToAgent?: (text: string, clientMessageId: string, runId: string) => Promise<unknown>;
}): { controls?: CommandRunControls; dialogs: ReactNode } {
	const { client, ready, baseUrl, userId } = useCloudCp();
	const meUserId = useCloudMeUserId(enabled);
	const queryClient = useQueryClient();
	const queryKey = useMemo(() => ["cloud-command-runs", baseUrl, userId, orgId, sessionId], [baseUrl, orgId, sessionId, userId]);
	const listed = enabled && ready && Boolean(orgId);
	const { data } = useQuery<CloudCpCommandRunList>({
		queryKey,
		enabled: listed,
		refetchOnMount: "always",
		refetchOnWindowFocus: "always",
		retry: 1,
		queryFn: ({ signal }) => client.listCommandRuns(orgId!, sessionId, { signal }),
	});
	const refreshList = listed && data?.runs.some(isActive);
	// Not refetchInterval: every put below would start its wait again.
	useEffect(() => {
		if (!refreshList) return;
		const timer = setInterval(() => {
			if (focusManager.isFocused()) void queryClient.invalidateQueries({ queryKey, exact: true });
		}, RUNS_REFRESH_MS);
		return () => clearInterval(timer);
	}, [refreshList, queryClient, queryKey]);
	const put = useCallback((run: CloudCpCommandRun) => queryClient.setQueryData<CloudCpCommandRunList>(queryKey, (current) =>
		current && { ...current, runs: [run, ...current.runs.filter((other) => other.id !== run.id)] }), [queryClient, queryKey]);
	const active = data?.runs.filter(isActive).map((run) => run.id) ?? [];
	useQuery({
		queryKey: [...queryKey, "active", ...[...active].sort()],
		enabled: enabled && ready && active.length > 0,
		retry: false,
		refetchInterval: ({ state }) => state.dataUpdateCount < QUICK_RUN_POLLS ? RUN_POLL_MS : LONG_RUN_POLL_MS,
		queryFn: async ({ signal }) => {
			const runs = await Promise.allSettled(active.map((runId) => client.getCommandRun(orgId!, sessionId, runId, { signal })));
			signal.throwIfAborted();
			for (const run of runs) if (run.status === "fulfilled") put(run.value);
			return active.length;
		},
	});
	const send = useRef(sendToAgent);
	useEffect(() => { send.current = sendToAgent; });
	const canSend = sendToAgent !== undefined;
	const scope = queryKey.join("\n");
	const [asked, setAsked] = useState<readonly AskedRun[]>([]);
	const [sentRuns, setSentRuns] = useState<ReadonlySet<string>>(new Set());
	const sendIds = useRef(new Map<string, string>());
	const controls = useMemo((): CommandRunControls | undefined => {
		if (!enabled || !orgId || !data) return undefined;
		const keep = async (run: CloudCpCommandRun) => {
			await queryClient.cancelQueries({ queryKey });
			put(run);
		};
		const start: RunCommand = async (input, idempotencyKey) => {
			try {
				await keep(await client.runCommand(orgId, sessionId, input, { idempotencyKey }));
			} catch (error) {
				void queryClient.invalidateQueries({ queryKey, exact: true });
				throw error;
			}
		};
		return {
			runs: data.runs,
			canRun: data.canRun,
			userId: meUserId,
			ask: (command, sourceId) => setAsked((current) => [...current.filter((run) => run.scope !== scope), { id: crypto.randomUUID(), scope, command, sourceId, start }]),
			sentRuns,
			stop: async (runId) => { await keep(await client.stopCommandRun(orgId, sessionId, runId)); },
			sendToAgent: canSend ? async (text, runId) => {
				const sendId = sendIds.current.get(runId) ?? crypto.randomUUID();
				sendIds.current.set(runId, sendId);
				await send.current?.(text, sendId, runId);
				setSentRuns((current) => new Set(current).add(runId));
			} : undefined,
		};
	}, [canSend, client, data, enabled, meUserId, orgId, put, queryClient, queryKey, scope, sentRuns, sessionId]);
	// Another session's dialog stays mounted, closed: its request may still be on its way.
	const dialogs = asked.map((run) => (
		<RunCommandDialog key={run.id} run={run} open={run.scope === scope && controls?.canRun === true} onClose={() => setAsked((current) => current.filter((other) => other !== run))} />
	));
	return { controls, dialogs };
}

export function useCanRunCommand(language: string | undefined, command: string): boolean {
	const controls = useContext(CommandRunsContext);
	return Boolean(controls?.canRun && SHELL_LANGUAGES.has(language?.toLowerCase() ?? "") && command.trim() !== "");
}

export function useCommandSourceId(start: number | undefined, language: string | undefined): string | undefined {
	const controls = useContext(CommandRunsContext);
	const messageId = useContext(CommandSourceContext);
	if (!controls || !messageId || start === undefined || !SHELL_LANGUAGES.has(language?.toLowerCase() ?? "")) return undefined;
	return `${messageId}:${start}`;
}

export function RunCommandButton({ command, sourceId }: { command: string; sourceId: string }) {
	const { t } = useTranslation();
	const controls = useContext(CommandRunsContext);
	const run = latestRun(controls, sourceId, command);
	if (!controls?.canRun || command.trim() === "") return null;
	return (
		<Button type="button" variant="quiet" size="xs" disabled={run !== undefined && isActive(run)} onClick={() => controls.ask(command, sourceId)} aria-label={t("chat.commandRun.runLabel")}>
			<Play aria-hidden="true" className="size-icon-sm" />
			{t("chat.commandRun.run")}
		</Button>
	);
}

function RunCommandDialog({ run: { id, command, sourceId, start }, open, onClose }: { run: AskedRun; open: boolean; onClose: () => void }) {
	const { t } = useTranslation();
	const [dangers, setDangers] = useState<string[]>();
	const [wake, setWake] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const rows = command.split("\n").reduce((total, line) => total + Math.max(1, Math.ceil(line.length / PREVIEW_COLUMNS)), 0);

	const confirm = async () => {
		setBusy(true);
		setError("");
		try {
			await start({ command, sourceId, ...(dangers ? { confirmDangerous: true } : {}), ...(wake ? { wake: true } : {}) }, id);
			onClose();
		} catch (caught) {
			if (caught instanceof CloudCpError && caught.code === "COMMAND_NEEDS_CONFIRMATION" && !dangers) {
				const reasons = caught.details?.reasons;
				setDangers(Array.isArray(reasons) ? reasons.filter((reason) => typeof reason === "string") : []);
			} else if (caught instanceof CloudCpError && caught.code === "SESSION_PAUSED" && !wake) setWake(true);
			else setError(describeCloudError(caught, t, t("chat.commandRun.startFailed")).summary);
		} finally {
			setBusy(false);
		}
	};

	const known = DANGERS.filter((danger) => dangers?.includes(danger));
	return (
		<ConfirmDialog
			key={`${dangers ? "danger" : "first"}:${wake}`}
			open={open}
			onOpenChange={(open) => { if (!open) onClose(); }}
			title={t(dangers ? "chat.commandRun.dangerTitle" : "chat.commandRun.title")}
			description={t("chat.commandRun.description")}
			confirmLabel={t(dangers ? "chat.commandRun.runAnyway" : wake ? "chat.commandRun.wakeAndRun" : "chat.commandRun.run")}
			destructive={dangers !== undefined}
			initialFocus="cancel"
			busy={busy}
			error={error || null}
			onConfirm={() => void confirm()}
		>
			<div className="grid gap-2">
				<pre className="m-0 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-panel border border-border bg-background px-3 py-2 font-mono text-xs leading-normal text-foreground" data-testid="command-to-run">{command}</pre>
				{rows > 12 ? <p className="text-xs text-muted-foreground">{t("chat.commandRun.readAll")}</p> : null}
				{dangers ? (
					<ul className="grid gap-1 text-xs text-warning" role="alert">
						{known.map((danger) => <li key={danger}>{t(`chat.commandRun.dangers.${danger}`)}</li>)}
						{known.length === 0 || known.length < new Set(dangers).size ? <li>{t("chat.commandRun.dangers.other")}</li> : null}
					</ul>
				) : null}
				{wake ? <p className="text-xs text-muted-foreground" role="status">{t("chat.commandRun.paused")}</p> : null}
			</div>
		</ConfirmDialog>
	);
}

function latestRun(controls: CommandRunControls | undefined, sourceId: string, command: string) {
	const own = controls?.runs.filter((run) => run.sourceId === sourceId && run.command === command) ?? [];
	const active = own.filter(isActive);
	return (active.length > 0 ? active : own).reduce<CloudCpCommandRun | undefined>((latest, run) => !latest || run.createdAt > latest.createdAt ? run : latest, undefined);
}

export function commandOutputMessage(run: CloudCpCommandRun, intro: string, cut: string): string {
	const output = run.output.trimEnd();
	const shown = output.slice(-SENT_OUTPUT_CHARS);
	const fence = (text: string) => "`".repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((ticks) => ticks[0].length + 1)));
	const block = (text: string, language = "") => `${fence(text)}${language}\n${text}\n${fence(text)}`;
	return [
		intro,
		block(run.command, "sh"),
		...(run.message ? [block(run.message)] : []),
		...(shown ? [...(run.outputTruncated || shown.length < output.length ? [cut] : []), block(shown)] : []),
	].join("\n\n");
}

export function CommandRunOutput({ command, sourceId }: { command: string; sourceId: string }) {
	const { t } = useTranslation();
	const controls = useContext(CommandRunsContext);
	const run = latestRun(controls, sourceId, command);
	const pre = useRef<HTMLPreElement>(null);
	const atEnd = useRef(true);
	const [stopping, setStopping] = useState(false);
	const [sending, setSending] = useState(false);
	const [error, setError] = useState<{ about: string; text: string }>();
	const output = run?.output ?? "";
	const runId = run?.id;
	useEffect(() => { atEnd.current = true; }, [runId]);
	useEffect(() => {
		const node = pre.current;
		if (node && atEnd.current) node.scrollTop = node.scrollHeight;
	}, [output, runId]);
	if (!controls || !run) return null;

	const active = isActive(run);
	const about = `${run.id}:${active}`;
	const failed = run.state === "failed" || (run.state === "exited" && run.exitCode !== 0);
	const state = run.state === "exited"
		? run.exitCode === 0 ? t("chat.commandRun.finished") : t("chat.commandRun.exited", { code: run.exitCode ?? "?" })
		: t(`chat.commandRun.states.${run.state}`);
	const attempt = async (work: () => Promise<unknown>, setBusy: (busy: boolean) => void) => {
		setBusy(true);
		setError(undefined);
		try {
			await work();
		} catch (caught) {
			setError({ about, text: describeCloudError(caught, t, t("chat.commandRun.actionFailed")).summary });
		} finally {
			setBusy(false);
		}
	};
	const send = controls.sendToAgent;
	const sent = controls.sentRuns.has(run.id);

	return (
		<div className={cn(CHAT_BOX_CLASS, "mt-0 mb-2.5")} data-testid="command-run" data-excerpt-exclude="" data-chat-find-exclude="">
			<ChatBoxHeader
				icon={active ? <LoaderCircle aria-hidden="true" className="size-icon-sm shrink-0 animate-spin motion-reduce:animate-none" /> : <SquareTerminal aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />}
				label={(
					<span className={cn("flex min-w-0 items-center gap-1", failed && "text-destructive", !active && !failed && run.state === "exited" && "text-success")} role="status">
						{failed ? <X aria-hidden="true" className="size-icon-xs shrink-0" /> : run.state === "exited" ? <Check aria-hidden="true" className="size-icon-xs shrink-0" /> : null}
						<span className="truncate">{run.startedBy.userId && run.startedBy.userId !== controls.userId ? t("chat.commandRun.byPerson", { state, name: run.startedBy.name }) : state}</span>
					</span>
				)}
				title={run.directory || undefined}
				extra={active ? (
					controls.canRun ? (
						<Button type="button" variant="quiet" size="xs" disabled={stopping || run.state === "stopping"} onClick={() => void attempt(() => controls.stop(run.id), setStopping)}>
							{t("chat.commandRun.stop")}
						</Button>
					) : null
				) : send ? (
					<Button type="button" variant="quiet" size="xs" disabled={sending || sent} onClick={() => void attempt(() => send(commandOutputMessage(run, t("chat.commandRun.sentIntro", { state }), t("chat.commandRun.sentCut")), run.id), setSending)}>
						{t(sent ? "chat.commandRun.sent" : "chat.commandRun.sendOutput")}
					</Button>
				) : null}
				copyText={output ? output : undefined}
				copyLabel={t("chat.commandRun.copyOutput")}
			/>
			{output ? (
				<pre ref={pre} onScroll={({ currentTarget: node }) => { atEnd.current = node.scrollHeight - node.scrollTop - node.clientHeight < 48; }} data-no-swipe-nav="" className="scrollbar-none m-0 max-h-64 overflow-auto whitespace-pre-wrap break-words px-3 pt-1 pb-3 font-mono text-xs leading-normal text-muted-foreground">{output}</pre>
			) : (
				<p className="m-0 px-3 pb-3 text-xs text-muted-foreground">{run.message || t(active ? "chat.commandRun.waiting" : "chat.commandRun.noOutput")}</p>
			)}
			{output && (run.message || run.outputTruncated) ? (
				<p className="m-0 px-3 pb-3 text-xs text-muted-foreground">{run.message || t("chat.commandRun.truncated")}</p>
			) : null}
			{error?.about === about ? <p className="m-0 px-3 pb-3 text-xs text-destructive" role="alert">{error.text}</p> : null}
		</div>
	);
}
