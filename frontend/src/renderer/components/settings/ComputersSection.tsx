import { LoaderCircle, Monitor, MoreHorizontal } from "@/components/app-icons";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useCloudGate } from "../../hooks/useCloudGate";
import { useCloudMeUserId } from "../../hooks/useCloudMeUserId";
import { cloudComputersQueryKey, useComputers, useComputersScope } from "../../hooks/useComputers";
import { CloudCpError, type CloudCpComputer } from "../../lib/cloud-cp";
import { useCloudSession } from "../../lib/cloud-session";
import { ConfirmDialog } from "../ConfirmDialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";

type ComputerAction = "wake" | "sleep" | "deepSleep";

/** The outer component reads only the daemon cloud gate, so a local-only app never mounts the cloud hooks. */
export function ComputersSection({ titleHidden }: { titleHidden?: boolean }) {
	const { cloudEnabled } = useCloudGate();
	if (!cloudEnabled) return null;
	return <ComputersSectionInner titleHidden={titleHidden} />;
}

/** The control plane's access answer, else derived from owner and members (an older control plane). */
export function mayUseComputer(computer: CloudCpComputer, userId: string | undefined): boolean {
	if (computer.access) return computer.access.use;
	if (!userId) return false;
	if (computer.owner) return computer.owner.id === userId;
	return computer.shared?.all === true || (computer.shared?.members ?? []).some((member) => member.id === userId);
}

function ComputersSectionInner({ titleHidden }: { titleHidden?: boolean }) {
	const { t } = useTranslation();
	const { status } = useCloudSession();
	const scope = useComputersScope();
	const computers = useComputers();
	const userId = useCloudMeUserId();
	const queryClient = useQueryClient();
	const [busy, setBusy] = useState<Record<string, ComputerAction>>({});
	const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
	const [confirming, setConfirming] = useState<{ computer: CloudCpComputer; deep: boolean } | null>(null);

	const put = (updated: CloudCpComputer) =>
		queryClient.setQueriesData<CloudCpComputer[]>({ queryKey: cloudComputersQueryKey }, (current) =>
			current?.map((computer) => (computer.id === updated.id ? updated : computer)));

	const run = async (computer: CloudCpComputer, action: ComputerAction, force = false) => {
		setBusy((current) => ({ ...current, [computer.id]: action }));
		setRowErrors(({ [computer.id]: _cleared, ...rest }) => rest);
		try {
			put(action === "wake"
				? await scope.client.wakeComputer(scope.orgId, computer.id)
				: await scope.client.sleepComputer(scope.orgId, computer.id, { deep: action === "deepSleep", force }));
		} catch (error) {
			const reason = error instanceof CloudCpError && error.code === "COMPUTER_FORBIDDEN"
				? t("computers.forbidden")
				: error instanceof Error && error.message ? error.message : t("computers.actionFailed");
			setRowErrors((errors) => ({ ...errors, [computer.id]: reason }));
		} finally {
			setBusy(({ [computer.id]: _done, ...rest }) => rest);
			void queryClient.invalidateQueries({ queryKey: cloudComputersQueryKey });
		}
	};
	const sleep = (computer: CloudCpComputer, deep: boolean) => {
		if (computer.sessions.running > 0) setConfirming({ computer, deep });
		else void run(computer, deep ? "deepSleep" : "sleep");
	};

	if (status !== "authenticated") {
		return (
			<SettingsSection title={t("computers.title")} sectionId="computers" titleHidden={titleHidden} grouped>
				<p className="settings-row-bar text-sm text-settings-muted">{t("computers.signIn")}</p>
			</SettingsSection>
		);
	}

	const list = computers.data ?? [];
	return (
		<>
			<SettingsSection title={t("computers.title")} description={t("computers.description")} sectionId="computers" titleHidden={titleHidden} grouped>
				{computers.isLoading ? (
					<div className="settings-row-bar justify-start gap-2 text-sm text-settings-muted" role="status">
						<LoaderCircle className="size-icon-sm animate-spin" aria-hidden="true" />
						<span>{t("computers.loading")}</span>
					</div>
				) : computers.isError ? (
					<SettingsRow label={t("computers.title")} description={<span className="text-error" role="alert">{t("computers.loadFailed")}</span>}>
						<Button type="button" variant="quiet" size="sm" onClick={() => void computers.refetch()}>{t("computers.retry")}</Button>
					</SettingsRow>
				) : list.length === 0 ? (
					<p className="settings-row-bar text-pretty text-sm text-settings-muted">{t("computers.empty")}</p>
				) : null}
				{list.map((computer) => (
					<ComputerRow
						key={computer.id}
						computer={computer}
						userId={userId}
						busy={busy[computer.id]}
						error={rowErrors[computer.id]}
						onWake={() => void run(computer, "wake")}
						onSleep={(deep) => sleep(computer, deep)}
					/>
				))}
			</SettingsSection>
			<ConfirmDialog
				open={confirming !== null}
				title={confirming ? t(confirming.deep ? "computers.deepSleepConfirmTitle" : "computers.sleepConfirmTitle", { name: confirming.computer.name }) : ""}
				description={confirming ? t(confirming.deep ? "computers.deepSleepConfirmBody" : "computers.sleepConfirmBody") : ""}
				confirmLabel={t(confirming?.deep ? "computers.deepSleep" : "computers.sleep")}
				onOpenChange={(open) => { if (!open) setConfirming(null); }}
				onConfirm={() => {
					const target = confirming;
					setConfirming(null);
					if (target) void run(target.computer, target.deep ? "deepSleep" : "sleep", true);
				}}
			/>
		</>
	);
}

function ComputerRow({ computer, userId, busy, error, onWake, onSleep }: {
	computer: CloudCpComputer;
	userId: string | undefined;
	busy: ComputerAction | undefined;
	error: string | undefined;
	onWake: () => void;
	onSleep: (deep: boolean) => void;
}) {
	const { t } = useTranslation();
	const inFlight = Boolean(computer.transition) || busy !== undefined || computer.state === "creating";
	const stateLabel = computer.transition ? t(`computers.transition.${computer.transition}`) : t(`computers.state.${computer.state}`);
	const who = computer.owner
		? computer.owner.id === userId ? t("computers.ownerYou") : t("computers.ownedBy", { email: computer.owner.email })
		: computer.shared?.all ? t("computers.sharedAll") : t("computers.sharedWith", { names: (computer.shared?.members ?? []).map((member) => member.email).join(", ") });
	const image = computer.image.desiredVersion > computer.image.version
		? t("computers.imageMove", { name: computer.image.name, version: computer.image.version, next: computer.image.desiredVersion })
		: t("computers.image", { name: computer.image.name, version: computer.image.version });
	const canUse = mayUseComputer(computer, userId);
	const asleep = computer.state === "asleep" || computer.state === "deep_sleep" || computer.state === "error";
	const description = (
		<>
			<span className="inline-flex items-center gap-1.5" data-computer-state={computer.transition ?? computer.state} role={inFlight ? "status" : undefined}>
				{inFlight ? (
					<LoaderCircle className="size-icon-xs animate-spin text-status-working" aria-hidden="true" />
				) : (
					<span
						aria-hidden="true"
						className={computer.state === "awake"
							? "size-2 shrink-0 rounded-full bg-status-ready"
							: computer.state === "error"
								? "size-2 shrink-0 rounded-full bg-destructive"
								: "size-2 shrink-0 rounded-full bg-status-idle"}
					/>
				)}
				{stateLabel}
			</span>
			<span aria-hidden="true">{" · "}</span>
			<span data-computer-owner="">{who}</span>
			<span aria-hidden="true">{" · "}</span>
			<span>{image}</span>
			<span aria-hidden="true">{" · "}</span>
			<span className="tabular-nums">{t("computers.sessions", { running: computer.sessions.running, max: computer.maxSessions })}</span>
			{computer.state === "error" && computer.lastError ? (
				<span className="mt-0.5 block text-error" role="alert">{computer.lastError.message}</span>
			) : null}
			{error ? <span className="mt-0.5 block text-error" role="alert">{error}</span> : null}
		</>
	);
	const label = (
		<span className="inline-flex items-center gap-2">
			<span className="truncate">{computer.name}</span>
			{computer.managedBy ? (
				<Badge data-computer-managed="">{t("computers.managedBy", { name: computer.managedBy.replace(/^oac:/, "") })}</Badge>
			) : null}
		</span>
	);
	return (
		<SettingsRow icon={Monitor} label={label} description={description} data-computer={computer.id}>
			{canUse && computer.state !== "creating" && computer.state !== "deleted" ? (
				<DropdownMenu modal={false}>
					<DropdownMenuTrigger asChild>
						<Button type="button" variant="quiet" size="icon-sm" aria-label={t("computers.actions", { name: computer.name })} disabled={inFlight}>
							<MoreHorizontal className="size-icon-md" aria-hidden="true" />
						</Button>
					</DropdownMenuTrigger>
					<DropdownMenuContent align="end" className="w-44">
						{asleep ? <DropdownMenuItem onSelect={onWake}>{t("computers.wake")}</DropdownMenuItem> : null}
						{computer.state === "awake" ? <DropdownMenuItem onSelect={() => onSleep(false)}>{t("computers.sleep")}</DropdownMenuItem> : null}
						{computer.state === "awake" || computer.state === "asleep" ? (
							<DropdownMenuItem onSelect={() => onSleep(true)}>{t("computers.deepSleep")}</DropdownMenuItem>
						) : null}
					</DropdownMenuContent>
				</DropdownMenu>
			) : null}
		</SettingsRow>
	);
}
