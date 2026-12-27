import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Trash2 } from "@/components/app-icons";
import { useCloudCp } from "../../hooks/useCloudCp";
import type { CloudCpSavedSignIn } from "../../lib/cloud-cp";
import { describeCloudError } from "../../lib/cloud-error-copy";
import { formatRelativeTime } from "../../lib/usage-format";
import { ConfirmDialog } from "../ConfirmDialog";
import { Button } from "../ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";

const KINDS = {
	website: "settings.signIns.kind.website",
	app: "settings.signIns.kind.app",
	command: "settings.signIns.kind.command",
} as const;

/** What the person signed in to on a Cloud Desktop and saved for their own sessions in this project. */
export function SavedSignInsSection({ orgId, projectId }: { orgId: string; projectId: string }) {
	const { t, i18n } = useTranslation();
	const { client, ready, baseUrl, userId } = useCloudCp(true, { bindAccount: true });
	const queryClient = useQueryClient();
	const queryKey = ["cloud-saved-sign-ins", baseUrl, userId, orgId, projectId];
	const list = useQuery({
		queryKey,
		enabled: ready,
		retry: false,
		queryFn: ({ signal }) => client.listSavedSignIns(orgId, projectId, { signal }),
	});
	const [asked, setAsked] = useState<{ userId: string; what: CloudCpSavedSignIn | "all" }>();
	const removing = asked?.userId === userId ? asked.what : undefined;
	const setRemoving = (what?: CloudCpSavedSignIn | "all") => setAsked(what && { userId, what });
	const remove = useMutation({
		mutationFn: (what: CloudCpSavedSignIn | "all") => client.deleteSavedSignIns(orgId, projectId, what === "all" ? undefined : what.id),
		onSuccess: async (left) => {
			await queryClient.cancelQueries({ queryKey });
			queryClient.setQueryData(queryKey, left);
			setRemoving(undefined);
		},
		onSettled: () => void queryClient.invalidateQueries({ queryKey }),
	});
	const signIns = list.data?.signIns ?? [];
	const now = new Date();
	const day = new Intl.DateTimeFormat(i18n.language, { day: "numeric", month: "short" });
	const describe = (one: CloudCpSavedSignIn) => [
		t(KINDS[one.kind]),
		one.lastUsedAt ? t("settings.signIns.lastUsed", { when: formatRelativeTime(one.lastUsedAt, now, i18n.language) }) : t("settings.signIns.notUsed"),
		t("settings.signIns.ends", { date: day.format(new Date(one.expiresAt)) }),
		...(one.sessions.length > 0 ? [t("settings.signIns.inUse", { sessions: one.sessions.map((session) => session.name).join(", ") })] : []),
	].join(" · ");

	return (
		<>
			<SettingsSection
				title={t("settings.signIns.title")}
				titleHidden
				grouped
				toolbar={(
					<p className="px-(--settings-row-inset) pb-3 text-pretty text-control leading-4 text-settings-muted">{t("settings.signIns.description")}</p>
				)}
				action={signIns.length > 1 ? (
					<Button onClick={() => setRemoving("all")} size="sm" type="button" variant="quiet">{t("settings.signIns.removeAll")}</Button>
				) : undefined}
			>
				{!ready ? (
					<div className="settings-row-bar text-sm text-muted-foreground">{t("settings.cloudProject.signIn")}</div>
				) : list.isError && !list.data ? (
					<div className="settings-row-bar text-xs text-destructive" role="alert">{describeCloudError(list.error, t, t("settings.signIns.loadFailed")).summary}</div>
				) : list.isPending ? (
					<div className="settings-row-bar text-sm text-muted-foreground">{t("common.loading")}</div>
				) : signIns.length === 0 ? (
					<div className="settings-row-bar text-sm text-muted-foreground">{t("settings.signIns.empty")}</div>
				) : signIns.map((one) => (
					<SettingsRow key={one.id} data-testid="saved-sign-in" label={one.name} description={describe(one)}>
						<Tooltip>
							<TooltipTrigger asChild>
								<Button aria-label={t("settings.signIns.removeLabel", { name: one.name })} onClick={() => setRemoving(one)} size="icon-sm" type="button" variant="destructive-ghost">
									<Trash2 aria-hidden="true" className="size-icon-sm" />
								</Button>
							</TooltipTrigger>
							<TooltipContent>{t("settings.signIns.removeLabel", { name: one.name })}</TooltipContent>
						</Tooltip>
					</SettingsRow>
				))}
			</SettingsSection>
			<ConfirmDialog
				open={removing !== undefined}
				onOpenChange={(open) => {
					if (open || remove.isPending) return;
					setRemoving(undefined);
					remove.reset();
				}}
				title={removing === "all" ? t("settings.signIns.removeAllTitle") : t("settings.signIns.removeTitle", { name: removing?.name ?? "" })}
				description={t("settings.signIns.removeDescription")}
				confirmLabel={t("settings.signIns.remove")}
				destructive
				busy={remove.isPending}
				error={remove.error ? describeCloudError(remove.error, t, t("settings.signIns.removeFailed")).summary : null}
				onConfirm={() => { if (removing) remove.mutate(removing); }}
			/>
		</>
	);
}
