import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Plus } from "@/components/app-icons";
import { useCloudCp } from "../../hooks/useCloudCp";
import { useCloudOrg } from "../../hooks/useCloudOrg";
import { CloudCpError } from "../../lib/cloud-cp";
import type { CloudCpSecretScope, CloudCpToolConnection } from "../../lib/cloud-cp/types";
import { describeCloudError } from "../../lib/cloud-error-copy";
import { formatRelativeTime } from "../../lib/usage-format";
import { ConfirmDialog } from "../ConfirmDialog";
import { ToolSignInDialog, toolLabel } from "../ToolSignInDialog";
import { Button } from "../ui/button";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";

export function PersonalToolSignInsSection({ titleHidden }: { titleHidden?: boolean }) {
	const orgId = useCloudOrg().org?.id ?? "";
	return <ToolSignInsSection key={orgId} orgId={orgId} scope="me" titleHidden={titleHidden} />;
}

export function ToolSignInsSection({ orgId, scope, titleHidden }: { orgId: string; scope: CloudCpSecretScope; titleHidden?: boolean }) {
	const { t, i18n } = useTranslation();
	const { client, ready, baseUrl, userId } = useCloudCp();
	const queryClient = useQueryClient();
	const projectId = scope === "me" ? undefined : scope.projectId;
	const queryKey = ["cloud-tool-connections", baseUrl, userId, orgId, projectId ?? "me"];
	const connections = useQuery({
		queryKey,
		enabled: ready && orgId !== "",
		retry: false,
		queryFn: ({ signal }) => client.listToolConnections(orgId, scope, { signal }),
	});
	const [adding, setAdding] = useState(false);
	const [removing, setRemoving] = useState<CloudCpToolConnection>();
	const [removeBusy, setRemoveBusy] = useState(false);
	const [removeError, setRemoveError] = useState("");
	const refresh = () => queryClient.invalidateQueries({ queryKey });
	const editable = connections.data?.editable === true;
	const now = new Date();

	const signOut = async () => {
		if (!removing) return;
		setRemoveBusy(true);
		setRemoveError("");
		try {
			await client.deleteToolConnection(orgId, scope, removing.id).catch((caught: unknown) => {
				if (!(caught instanceof CloudCpError) || caught.status !== 404) throw caught;
			});
			setRemoving(undefined);
			await refresh();
		} catch (caught) {
			setRemoveError(describeCloudError(caught, t, t("toolSignIn.signOutFailed")).summary);
		} finally {
			setRemoveBusy(false);
		}
	};

	const describe = (connection: CloudCpToolConnection) => [
		...(connection.status === "sign_in_needed" ? [t("toolSignIn.ended.connection")] : []),
		...(connection.aws ? [`${connection.aws.accountId} · ${connection.aws.roleName}`] : connection.account ? [connection.account] : []),
		...(scope !== "me" && connection.createdBy ? [t("toolSignIn.by", { name: connection.createdBy })] : []),
		...(connection.expiresAt && connection.status === "connected" ? [t("toolSignIn.until", { date: new Date(connection.expiresAt).toLocaleDateString(i18n.language) })] : []),
		connection.lastUsedAt ? t("toolSignIn.lastUsed", { when: formatRelativeTime(connection.lastUsedAt, now, i18n.language) }) : t("toolSignIn.neverUsed"),
	].join(" · ");

	return (
		<>
			<SettingsSection
				title={t("toolSignIn.title")}
				sectionId="tools"
				titleHidden={titleHidden}
				toolbar={<p className="px-(--settings-row-inset) pb-3 text-pretty text-control leading-4 text-settings-muted">{t(scope === "me" ? "toolSignIn.personalDescription" : "toolSignIn.projectDescription")}</p>}
				grouped
				action={editable ? (
					<Button onClick={() => setAdding(true)} size="sm" type="button" variant="quiet">
						<Plus aria-hidden="true" className="size-icon-md" />
						{t("toolSignIn.add")}
					</Button>
				) : undefined}
			>
				{!ready ? (
					<div className="settings-row-bar text-sm text-muted-foreground">{t("settings.cloudProject.signIn")}</div>
				) : connections.isError ? (
					<div className="settings-row-bar text-xs text-destructive" role="alert">{describeCloudError(connections.error, t, t("toolSignIn.loadFailed")).summary}</div>
				) : connections.isPending ? (
					<div className="settings-row-bar text-sm text-muted-foreground">{t("common.loading")}</div>
				) : connections.data.connections.length === 0 ? (
					<div className="settings-row-bar text-sm text-muted-foreground">{t("toolSignIn.empty")}</div>
				) : connections.data.connections.map((connection) => (
					<SettingsRow key={connection.id} data-testid="tool-connection" label={toolLabel(connection.tool)} description={describe(connection)}>
						{editable ? (
							<Button disabled={removeBusy} onClick={() => setRemoving(connection)} size="sm" type="button" variant="destructive-ghost" aria-label={t("toolSignIn.signOutOf", { tool: toolLabel(connection.tool) })}>
								{t("toolSignIn.signOut")}
							</Button>
						) : null}
					</SettingsRow>
				))}
			</SettingsSection>
			{adding ? (
				<ToolSignInDialog
					orgId={orgId}
					projectId={projectId}
					audiences={[projectId ? "project" : "personal"]}
					onClose={() => setAdding(false)}
					onSignedIn={() => void refresh()}
				/>
			) : null}
			<ConfirmDialog
				open={removing !== undefined}
				onOpenChange={(open) => { if (!open) { setRemoving(undefined); setRemoveError(""); } }}
				title={removing ? t("toolSignIn.signOutTitle", { tool: toolLabel(removing.tool) }) : ""}
				description={t("toolSignIn.signOutDescription")}
				confirmLabel={t("toolSignIn.signOut")}
				destructive
				busy={removeBusy}
				error={removeError || null}
				onConfirm={() => void signOut()}
			/>
		</>
	);
}
