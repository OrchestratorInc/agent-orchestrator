import { type RefObject, useEffect, useImperativeHandle, useState } from "react";
import { useTranslation } from "react-i18next";
import { Cloud, Laptop, LoaderCircle, Monitor, WandSparkles } from "@/components/app-icons";
import { useEnsureCloudTwin } from "../hooks/useCloudTwin";
import type { RunsOnChoices, RunsOnOption } from "../hooks/useRunsOn";
import { apiErrorMessage } from "../lib/api-client";
import { sessionUiKey } from "../lib/hosts";
import { fullFromRefusal, placeOf, RUNS_ON_AUTO, RUNS_ON_CLOUD, RUNS_ON_COMPUTER, type RunsOn, type RunsOnGate, useRunsOnPick } from "../lib/runs-on";
import { cn } from "../lib/utils";
import { useUiStore } from "../stores/ui-store";
import type { WorkspaceSummary } from "../types/workspace";
import { SettingsOptionMenu, type SettingsOption } from "./settings/SettingsOptionMenu";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle, settingsDialogBodyClass, settingsDialogContentClass, settingsDialogFooterClass, settingsDialogHeaderClass } from "./ui/dialog";

const AUTO = "auto";
const ICONS = { computer: Laptop, cloud: Cloud, host: Monitor } as const;

export function useRunsOnLabel() {
	const { t } = useTranslation();
	return (option: Pick<RunsOnOption, "kind" | "name">) =>
		option.kind === "cloud" ? t("shell.cloudProjectBadge") : option.kind === "computer" ? t("remote.thisComputer") : option.name ?? "";
}

/** The places as menu options, Auto first; a host that is offline shows but can't be picked. */
export function useRunsOnMenu(choices: RunsOnChoices): SettingsOption<string>[] {
	const { t } = useTranslation();
	const label = useRunsOnLabel();
	return [
		{ value: AUTO, label: t("runsOn.auto"), icon: <WandSparkles aria-hidden="true" className="size-icon-sm text-muted-foreground" /> },
		...choices.options.map((option) => {
			const Icon = ICONS[option.kind];
			return {
				value: option.id,
				label: option.offline ? t("runsOn.offlineHost", { host: label(option) }) : label(option),
				icon: <Icon aria-hidden="true" className="size-icon-sm text-muted-foreground" />,
				disabled: option.offline,
			};
		}),
	];
}

/**
 * "Runs on" for a new session: Auto, this computer, Cloud, or a remote host by
 * name. It starts on the orchestrator's setting. Picking a place switches the
 * page to the project there, keeping what was typed, so the agent and model
 * menus are that place's own; the first pick of Cloud gives the project its
 * place in Cloud. When the plan has no room, picking Cloud asks what to do.
 */
export function RunsOnPicker({ choices, project, disabled, triggerClassName, gate, onGo }: {
	choices: RunsOnChoices;
	/** The project the page is on now. */
	project: WorkspaceSummary;
	disabled?: boolean;
	triggerClassName?: string;
	/** Filled in for the page, which asks it around a send. */
	gate?: RefObject<RunsOnGate | undefined>;
	onGo: (hostId: string | undefined, projectId: string) => void;
}) {
	const { t } = useTranslation();
	const label = useRunsOnLabel();
	const options = useRunsOnMenu(choices);
	const ensureTwin = useEnsureCloudTwin();
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const [preparing, setPreparing] = useState(false);
	/** The question on screen, and what a send that waits for its answer is told. */
	const [asking, setAsking] = useState<{ full: RunsOnChoices["full"]; busy?: boolean; answer?: (go: boolean) => void }>();
	const settle = (goOn: boolean) => {
		setAsking(undefined);
		asking?.answer?.(goOn);
	};
	const homeKey = choices.places.rowKey(sessionUiKey(choices.home.id, choices.home.hostId));
	const pick = useRunsOnPick();
	const opened = pick.key === homeKey;
	const picked = opened ? pick.picked : undefined;
	const setPicked = (next: string | undefined) => useRunsOnPick.setState({ key: homeKey, picked: next });
	const value = picked ?? (choices.setting || AUTO);
	const here = placeOf(project);
	const go = (option: RunsOnOption | undefined) => {
		if (option?.project && option.id !== here) onGo(option.project.hostId, option.project.id);
	};
	const find = (id: RunsOn) => choices.options.find((option) => option.id === id);

	// Once per orchestrator: the page opens where its setting, or Auto, says. Later changes are the person's.
	useEffect(() => {
		if (disabled || opened) return;
		setPicked(undefined);
		const wanted = find(choices.setting || choices.auto.place);
		if (wanted && !wanted.offline && !(wanted.id === RUNS_ON_CLOUD && choices.full && choices.options.length > 1)) go(wanted);
	});

	const prepareCloud = async (option: RunsOnOption) => {
		const computer = find(RUNS_ON_COMPUTER)?.project;
		if (option.project) return go(option);
		if (!computer) return;
		setPreparing(true);
		try {
			onGo(undefined, await ensureTwin(computer));
		} catch (error) {
			setPicked(undefined);
			showGlobalToast(t("runsOn.cloudFailed"), apiErrorMessage(error, ""), "error");
		} finally {
			setPreparing(false);
		}
	};
	const choose = async (next: string) => {
		// A plan that was full may have room by now.
		const full = next === RUNS_ON_CLOUD && choices.full ? await choices.stillFull() : undefined;
		if (full) return setAsking({ full });
		setPicked(next);
		if (next === AUTO) return go(find(choices.auto.place));
		const option = find(next);
		if (option) void (option.kind === "cloud" ? prepareCloud(option) : go(option));
	};
	useImperativeHandle(gate, () => ({
		before: () => value === AUTO && choices.auto.ask && here === RUNS_ON_COMPUTER
			? new Promise<boolean>((answer) => setAsking({ full: choices.full, busy: true, answer }))
			: Promise.resolve(true),
	}));
	// Cloud refused the task: when its plan is why, the person decides.
	const { refused } = pick;
	useEffect(() => {
		if (!refused) return;
		useRunsOnPick.setState({ refused: undefined });
		const full = here === RUNS_ON_CLOUD ? fullFromRefusal(refused) : undefined;
		if (full) setAsking({ full });
	}, [refused, here]);
	const place = choices.options.find((option) => option.id === here);
	const Icon = preparing ? LoaderCircle : value === AUTO ? WandSparkles : ICONS[place?.kind ?? "computer"];
	const text = preparing
		? t("runsOn.preparing")
		: value === AUTO ? t("runsOn.autoPlace", { place: place ? label(place) : "" }) : place ? label(place) : "";
	return (
		<>
			<SettingsOptionMenu
				aria-label={t("runsOn.trigger", { place: text })}
				value={value}
				options={options}
				onChange={(next) => void choose(next)}
				disabled={disabled || preparing}
				menuAlign="start"
				menuClassName="w-56 max-h-72"
				triggerClassName={cn(triggerClassName, "w-fit shrink-0")}
				showCaret={false}
				renderTrigger={() => (
					<span className="inline-flex min-w-0 items-center gap-1.5" data-runs-on={value}>
						<Icon aria-hidden="true" className={cn("size-icon-sm shrink-0 text-muted-foreground", preparing && "animate-spin")} />
						<span className="min-w-0 truncate">{text}</span>
					</span>
				)}
			/>
			{asking ? (
				<CloudFullDialog
					full={asking.full}
					busy={asking.busy}
					onWait={() => settle(false)}
					onRunHere={find(RUNS_ON_COMPUTER) ? () => {
						settle(true);
						// A send that waited goes on where the page already is.
						if (asking.answer) return;
						setPicked(RUNS_ON_COMPUTER);
						go(find(RUNS_ON_COMPUTER));
					} : undefined}
				/>
			) : null}
		</>
	);
}

/** Cloud has no room for one more worker: wait, run it on this computer, or see the plans. */
export function CloudFullDialog({ full, busy = false, onWait, onRunHere }: {
	full: RunsOnChoices["full"];
	/** This computer is busy too, so running here is said to be slower. */
	busy?: boolean;
	onWait: () => void;
	onRunHere?: () => void;
}) {
	const { t } = useTranslation();
	const openSettings = useUiStore((state) => state.openGlobalSettings);
	return (
		<Dialog open onOpenChange={(open) => !open && onWait()}>
			<DialogContent className={cn(settingsDialogContentClass, "w-[min(440px,calc(100vw-24px))]")} data-dialog-layout="confirm">
				<div className={settingsDialogHeaderClass}>
					<DialogTitle>{full === "plan" ? t("runsOn.noPlanTitle") : t("runsOn.fullTitle")}</DialogTitle>
				</div>
				<div className={settingsDialogBodyClass}>
					<DialogDescription>
						{full === "plan" ? t("runsOn.noPlanBody") : full === "payment" ? t("runsOn.paymentBody") : full === "hours" ? t("runsOn.hoursBody") : t("runsOn.slotsBody")}
						{busy ? ` ${t("runsOn.busyBody")}` : ""}
					</DialogDescription>
				</div>
				<div className={settingsDialogFooterClass}>
					<Button onClick={onWait} type="button" variant="ghost">{t("runsOn.wait")}</Button>
					<Button
						onClick={() => {
							onWait();
							openSettings("billing");
						}}
						type="button"
						variant="secondary"
					>
						{t("runsOn.seePlans")}
					</Button>
					{onRunHere ? <Button autoFocus onClick={onRunHere} type="button" variant="primary">{busy ? t("runsOn.runHereAnyway") : t("runsOn.runHere")}</Button> : null}
				</div>
			</DialogContent>
		</Dialog>
	);
}

/** An orchestrator's setting for where its new workers run. */
export function WorkersRunOnMenu({ choices, disabled, onChange }: { choices: RunsOnChoices; disabled?: boolean; onChange: (runsOn: RunsOn) => void }) {
	const { t } = useTranslation();
	const options = useRunsOnMenu(choices);
	return (
		<SettingsOptionMenu
			aria-label={t("runsOn.setting")}
			value={choices.setting || AUTO}
			options={options}
			onChange={(value) => onChange(value === AUTO ? RUNS_ON_AUTO : value)}
			disabled={disabled}
			menuClassName="w-56 max-h-72"
			triggerClassName="max-w-3/5 shrink-0"
		/>
	);
}
