import * as Dialog from "@radix-ui/react-dialog";
import { type AppIcon, Folder, GitPullRequest, List, MessageSquare, Settings, ShieldCheck, Star } from "@/components/app-icons";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { type Bot, type BotSettings, useSetBotObjective, useUpdateBot } from "../../hooks/useBots";
import { agentLabel } from "../../lib/agent-options";
import { apiErrorMessage } from "../../lib/api-client";
import { cn } from "../../lib/utils";
import { type BotChatStyle, useBotChatStyle, useUiStore } from "../../stores/ui-store";
import { ProviderMark } from "../chat/ProviderMark";
import { NAV_ROW_HIGHLIGHT_HOST_CLASS, NavRowHighlight } from "../NavRowHighlight";
import { SettingsOptionMenu } from "../settings/SettingsOptionMenu";
import { SettingsRow } from "../settings/SettingsRow";
import { SettingsSection } from "../settings/SettingsSection";
import { Button } from "../ui/button";
import { CloseButton } from "../ui/close-button";
import { DialogHeader, settingsDialogBodyClass, settingsDialogHeaderClass, settingsDialogSurfaceClass } from "../ui/dialog";
import { Input } from "../ui/input";
import { Pressable } from "../ui/pressable";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { BotMascot } from "./BotMascot";
import { BotReposSection } from "./BotPanel";
import { StandaloneBotOpsProvider, standaloneBotView } from "./bot-ops";
import { DeleteBotDialog } from "./DeleteBotDialog";

/**
 * The one settings save the dialog's sections share. A save sends the whole
 * settings object, so while one is in flight every settings control waits:
 * the next save then starts from the settings that save stored, and cannot
 * put back a value the first one changed.
 */
type SettingsSave = ReturnType<typeof useUpdateBot>;

type SectionId = "general" | "objective" | "repos" | "pullRequests" | "approvals";

/** The longest objective the bots API takes, in bytes; the field counts characters, so the API has the last word. */
const MAX_OBJECTIVE_LENGTH = 8000;

function SaveError({ error }: { error: unknown }) {
	const { t } = useTranslation();
	return error ? <p role="alert" className="text-sm text-error">{apiErrorMessage(error, t("bots.saveFailed"))}</p> : null;
}

/**
 * The bot's name, saved when the field is left or Enter is pressed; Escape puts
 * it back. While the field holds an unsaved edit it carries `data-name-edit`, so
 * the dialog's Escape undoes the edit instead of closing.
 */
function NameRow({ bot }: { bot: Bot }) {
	const { t } = useTranslation();
	const update = useUpdateBot();
	const [name, setName] = useState(bot.name);
	// Escape blurs the field before the restored name renders; this stops that blur from saving the edit.
	const cancelled = useRef(false);
	useEffect(() => setName(bot.name), [bot.name]);
	const save = () => {
		const next = name.trim();
		if (cancelled.current || !next || next === bot.name) {
			cancelled.current = false;
			setName(bot.name);
			return;
		}
		update.mutate({ botId: bot.id, name: next });
	};
	return (
		<SettingsRow label={t("bots.name")} description={update.error ? <SaveError error={update.error} /> : undefined}>
			<Input
				aria-label={t("bots.name")}
				value={name}
				maxLength={64}
				disabled={update.isPending}
				data-name-edit={name !== bot.name ? "" : undefined}
				onChange={(event) => setName(event.target.value)}
				onBlur={save}
				onKeyDown={(event) => {
					if (event.key === "Enter") event.currentTarget.blur();
					if (event.key === "Escape") {
						cancelled.current = true;
						setName(bot.name);
						event.currentTarget.blur();
					}
				}}
				className="w-56 max-w-full"
			/>
		</SettingsRow>
	);
}

/** How this bot's chat is drawn: its replies in bubbles, or the full chat. Saved on this machine. */
function ChatStyleRow({ bot }: { bot: Bot }) {
	const { t } = useTranslation();
	const style = useBotChatStyle(bot.id);
	const setStyle = useUiStore((state) => state.setBotChatStyle);
	const options: { value: BotChatStyle; label: string; icon: ReactNode }[] = [
		{ value: "bubbles", label: t("bots.settings.chatStyle.bubbles"), icon: <MessageSquare aria-hidden="true" /> },
		{ value: "full", label: t("bots.settings.chatStyle.full"), icon: <List aria-hidden="true" /> },
	];
	return (
		<SettingsRow label={t("bots.settings.chatStyle.label")} description={t("bots.settings.chatStyle.hint")}>
			<SettingsOptionMenu aria-label={t("bots.settings.chatStyle.label")} value={style} options={options} onChange={(next) => setStyle(bot.id, next)} />
		</SettingsRow>
	);
}

function GeneralSection({ bot, onDelete }: { bot: Bot; onDelete: () => void }) {
	const { t } = useTranslation();
	const agent = bot.settings.orchestrator?.agent || bot.settings.worker?.agent;
	const model = (bot.settings.orchestrator?.agent ? bot.settings.orchestrator.agentConfig : bot.settings.worker?.agentConfig)?.model;
	return (
		<div className="flex flex-col gap-4.5">
			<SettingsSection title={t("bots.settings.general")} titleHidden grouped>
				<NameRow bot={bot} />
				{agent ? (
					<SettingsRow label={t("bots.agent")}>
						<span className="flex min-w-0 items-center gap-2 text-sm text-foreground">
							<ProviderMark provider={agent} />
							<span className="truncate">{agentLabel(agent)}</span>
							{model ? <span className="truncate text-xs text-muted-foreground">{model}</span> : null}
						</span>
					</SettingsRow>
				) : null}
				<ChatStyleRow bot={bot} />
			</SettingsSection>
			<SettingsSection title={t("bots.settings.delete")} titleHidden grouped>
				<SettingsRow label={<span className="text-error">{t("bots.settings.delete")}</span>} description={t("bots.settings.deleteHint")}>
					<Button variant="destructive-ghost" size="sm" onClick={onDelete}>{t("bots.delete.confirm")}</Button>
				</SettingsRow>
			</SettingsSection>
		</div>
	);
}

/**
 * What the bot works toward across every conversation. The field shows the
 * objective the bot follows (the default one until the user sets their own)
 * and saves when it is left; its home session reads it from OBJECTIVE.md,
 * which Orchestrator rewrites at once. The switch is the user's permission
 * for the bot to change it; only the user can turn it on or off.
 */
function ObjectiveSection({ bot, update }: { bot: Bot; update: SettingsSave }) {
	const { t } = useTranslation();
	// The text saves through the objective route alone, so it never writes
	// back other settings read earlier, such as a permission revoked since.
	const setObjective = useSetBotObjective();
	const busy = update.isPending || setObjective.isPending;
	const own = bot.settings.objective ?? "";
	const [value, setValue] = useState(bot.objective);
	// A draft the user has not saved yet. The bot can change its own objective
	// and the dialog's bot refreshes on a poll; only an untouched field follows.
	const [dirty, setDirty] = useState(false);
	useEffect(() => {
		if (!dirty) setValue(bot.objective);
	}, [bot.objective, dirty]);
	const saveObjective = (objective: string) => {
		const next = objective.trim();
		if (!next || next === bot.objective) {
			setDirty(false);
			setValue(bot.objective);
			return;
		}
		// A failed save keeps the draft, so it can be saved again.
		setObjective.mutate({ botId: bot.id, objective: next }, { onSuccess: () => setDirty(false) });
	};
	return (
		<div className="flex flex-col gap-4.5">
			<SettingsSection title={t("bots.settings.objective")} titleHidden grouped>
				<div className="flex flex-col gap-2 px-3 py-3">
					<p className="text-sm text-muted-foreground">{t("bots.settings.objectiveHint")}</p>
					<Textarea
						aria-label={t("bots.settings.objective")}
						value={value}
						maxLength={MAX_OBJECTIVE_LENGTH}
						rows={6}
						disabled={busy}
						onChange={(event) => {
							setDirty(true);
							setValue(event.target.value);
						}}
						onBlur={() => saveObjective(value)}
					/>
					{own ? (
						<div>
							<Button
								variant="ghost"
								size="sm"
								disabled={busy}
								onClick={() => {
									setDirty(false);
									setObjective.mutate({ botId: bot.id, objective: "" });
								}}
							>
								{t("bots.settings.objectiveReset")}
							</Button>
						</div>
					) : null}
				</div>
				<SettingsRow label={t("bots.settings.objectiveEditable")} description={t("bots.settings.objectiveEditableHint")}>
					<Switch
						id={`bot-${bot.id}-objectiveEditable`}
						aria-label={t("bots.settings.objectiveEditable")}
						checked={bot.settings.objectiveEditable ?? false}
						disabled={busy}
						onCheckedChange={(checked) => update.mutate({ botId: bot.id, settings: { ...bot.settings, objectiveEditable: checked || undefined } })}
					/>
				</SettingsRow>
			</SettingsSection>
			<SaveError error={setObjective.error ?? update.error} />
		</div>
	);
}

type PRSwitch = "autoReview" | "workersRequestReview" | "autoInjectCI" | "autoInjectReview";

/**
 * The PR settings each worker the bot starts takes, as a project's workers
 * take the project's: review, and CI and review feedback sent to the worker.
 * A change applies to workers started after it; each worker keeps its own
 * switches in its session panel.
 */
function PullRequestsSection({ bot, update }: { bot: Bot; update: SettingsSave }) {
	const { t } = useTranslation();
	const settings = bot.settings;
	const save = (key: PRSwitch, checked: boolean) => {
		const next: BotSettings = { ...settings, [key]: checked };
		update.mutate({ botId: bot.id, settings: next });
	};
	const rows: { key: PRSwitch; label: string; description: string; checked: boolean }[] = [
		{ key: "autoReview", label: t("settings.project.autoReviewToggle"), description: t("settings.project.autoReviewDescription"), checked: settings.autoReview ?? false },
		{ key: "workersRequestReview", label: t("settings.project.workersRequestReviewToggle"), description: t("settings.project.workersRequestReviewDescription"), checked: settings.workersRequestReview ?? false },
		{ key: "autoInjectCI", label: t("inspector.ci.autoInject"), description: t("inspector.ci.autoInjectDescription"), checked: settings.autoInjectCI ?? true },
		{ key: "autoInjectReview", label: t("inspector.review.autoInject"), description: t("inspector.review.autoInjectDescription"), checked: settings.autoInjectReview ?? true },
	];
	return (
		<div className="flex flex-col gap-2">
			<SettingsSection title={t("settings.project.pullRequests")} titleHidden grouped>
				{rows.map((row) => (
					<SettingsRow key={row.key} label={row.label} description={row.description}>
						<Switch
							id={`bot-${bot.id}-${row.key}`}
							aria-label={row.label}
							checked={row.checked}
							disabled={update.isPending}
							onCheckedChange={(checked) => save(row.key, checked)}
						/>
					</SettingsRow>
				))}
			</SettingsSection>
			<SaveError error={update.error} />
		</div>
	);
}

/** How many sessions the bot may start for one request before it asks; 0 never asks. */
function ApprovalsSection({ bot, update }: { bot: Bot; update: SettingsSave }) {
	const { t } = useTranslation();
	const saved = bot.settings.askBeforeSessions ?? 0;
	const [value, setValue] = useState(String(saved));
	useEffect(() => setValue(String(saved)), [saved]);
	const save = () => {
		const next = Math.max(0, Math.floor(Number(value)) || 0);
		setValue(String(next));
		if (next !== saved) update.mutate({ botId: bot.id, settings: { ...bot.settings, askBeforeSessions: next || undefined } });
	};
	return (
		<SettingsSection title={t("bots.settings.approvals")} titleHidden grouped>
			<SettingsRow
				label={t("bots.settings.askBefore")}
				description={update.error ? <SaveError error={update.error} /> : t("bots.settings.askBeforeHint")}
			>
				{/* The same compact number box as a project step's time limit: digits
				    only, no spinner, ↑/↓ step it (Shift by 10). */}
				<Input
					aria-label={t("bots.settings.askBefore")}
					autoComplete="off"
					inputMode="numeric"
					maxLength={2}
					value={value}
					disabled={update.isPending}
					onChange={(event) => setValue(event.target.value.replace(/[^0-9]/g, ""))}
					onBlur={save}
					onKeyDown={(event) => {
						if (event.key === "Enter") event.currentTarget.blur();
						if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
						event.preventDefault();
						const step = event.shiftKey ? 10 : 1;
						const current = Number(value) || 0;
						setValue(String(Math.min(99, Math.max(0, event.key === "ArrowUp" ? current + step : current - step))));
					}}
					className="h-7 w-12 px-2 text-right text-xs tabular-nums"
				/>
			</SettingsRow>
		</SettingsSection>
	);
}

/**
 * A bot's settings, in the same dialog project settings use: its sections at
 * the left, the open one at the right. It holds what the bots API already
 * saves and the bot already follows: name, its objective, its repos, its workers' PR
 * settings, and how many sessions it starts before asking. The bot's look stays
 * in its side panel. Every change saves through the bots API.
 */
/** A standalone bot's repos, as the settings group lists them. */
function StandaloneBotRepos({ bot }: { bot: Bot }) {
	return (
		<StandaloneBotOpsProvider bot={bot}>
			<BotReposSection bot={standaloneBotView(bot)} hideTitle grouped />
		</StandaloneBotOpsProvider>
	);
}

export function BotSettingsDialog({ bot, open, onOpenChange }: {
	bot: Bot;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const { t } = useTranslation();
	const [section, setSection] = useState<SectionId>("general");
	const [deleting, setDeleting] = useState(false);
	const settingsSave = useUpdateBot();
	useEffect(() => {
		if (open) setSection("general");
	}, [open]);
	const nav: { id: SectionId; label: string; icon: AppIcon }[] = [
		{ id: "general", label: t("bots.settings.general"), icon: Settings },
		{ id: "objective", label: t("bots.settings.objective"), icon: Star },
		{ id: "repos", label: t("bots.repos.title"), icon: Folder },
		{ id: "pullRequests", label: t("settings.project.pullRequests"), icon: GitPullRequest },
		{ id: "approvals", label: t("bots.settings.approvals"), icon: ShieldCheck },
	];
	const title = nav.find((item) => item.id === section)?.label ?? "";
	return (
		<>
			<Dialog.Root open={open} onOpenChange={onOpenChange}>
				<Dialog.Portal>
					<Dialog.Overlay className="dialog-overlay z-[calc(var(--z-overlay)-1)] animate-overlay-in motion-reduce:animate-none" />
					<Dialog.Content
						aria-modal="true"
						data-bot-settings=""
						// Escape in a name being edited undoes the edit (the field's own handler); the dialog stays open.
						// Any other field saves on blur, and a closing dialog unmounts it without one: blur it first,
						// so a value typed just before Escape (such as Ask before starting) is saved.
						onEscapeKeyDown={(event) => {
							if (event.target instanceof Element && event.target.closest("[data-name-edit]")) {
								event.preventDefault();
								return;
							}
							if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
						}}
						// A click on the backdrop closes the dialog too, and can unmount a field before
						// it loses focus: blur it first here as well, so the value typed is saved.
						onPointerDownOutside={() => {
							if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
						}}
						className={cn(
							settingsDialogSurfaceClass,
							"fixed left-1/2 top-1/2 z-overlay h-[min(40rem,calc(100vh-3rem))] w-(--size-settings-dialog-wide) max-h-none -translate-x-1/2 -translate-y-1/2 origin-center overflow-hidden p-0 animate-modal-in motion-reduce:animate-none sm:rounded-lg",
						)}
					>
						<div className="flex h-full min-h-0">
							<aside className="flex w-50 shrink-0 flex-col border-r border-(--color-border-settings-dialog-header) bg-card px-2 py-3">
								<p className="flex min-w-0 items-center gap-2 px-2 pb-3 pt-1 text-sm font-semibold text-foreground">
									<BotMascot color={bot.color} size="sm" />
									<span className="min-w-0 truncate">{bot.name}</span>
								</p>
								<nav aria-label={t("settings.navSectionsAria")} className="flex flex-col gap-0.5">
									{nav.map(({ id, label, icon: Icon }) => (
										<Pressable
											key={id}
											aria-current={section === id ? "page" : undefined}
											data-active={section === id}
											className={cn(NAV_ROW_HIGHLIGHT_HOST_CLASS, "flex h-7.5 w-full items-center gap-2.25 rounded-lg px-2.5 text-control font-medium text-muted-foreground")}
											onClick={() => setSection(id)}
										>
											<NavRowHighlight active={section === id} />
											<Icon aria-hidden="true" className="relative z-[1] size-icon-sm shrink-0" />
											<span className="relative z-[1] min-w-0 flex-1 truncate">{label}</span>
										</Pressable>
									))}
								</nav>
							</aside>
							<div className="flex min-w-0 flex-1 flex-col bg-card">
								<DialogHeader className={cn(settingsDialogHeaderClass, "flex h-auto shrink-0 flex-row items-center justify-between border-b-0 pb-0 pl-(--size-modal-padding) pr-3 pt-4")}>
									<Dialog.Title className="settings-dialog-title">{title}</Dialog.Title>
									<Dialog.Description className="sr-only">{t("bots.settings.description", { name: bot.name })}</Dialog.Description>
									<CloseButton aria-label={t("settings.close")} onClick={() => onOpenChange(false)} />
								</DialogHeader>
								<div className={cn(settingsDialogBodyClass, "settings-dialog-body flex-1 gap-4.5 px-(--size-modal-padding) pb-5 pt-3.5")}>
									{section === "general" ? (
										<GeneralSection
											bot={bot}
											onDelete={() => {
												onOpenChange(false);
												setDeleting(true);
											}}
										/>
									) : section === "objective" ? (
										<ObjectiveSection bot={bot} update={settingsSave} />
									) : section === "repos" ? (
										<StandaloneBotRepos bot={bot} />
									) : section === "pullRequests" ? (
										<PullRequestsSection bot={bot} update={settingsSave} />
									) : (
										<ApprovalsSection bot={bot} update={settingsSave} />
									)}
								</div>
							</div>
						</div>
					</Dialog.Content>
				</Dialog.Portal>
			</Dialog.Root>
			<DeleteBotDialog bot={bot} open={deleting} onOpenChange={setDeleting} />
		</>
	);
}
