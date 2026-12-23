import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useCloudCp } from "../../hooks/useCloudCp";
import { useCloudGitHubAccount, useGitHubDisconnectImpact } from "../../hooks/useCloudGitHubAccount";
import { describeCloudError } from "../../lib/cloud-error-copy";
import { AccountAvatar } from "../CloudAccount";
import { CloudErrorDetails } from "../CloudErrorDetails";
import { ConfirmDialog } from "../ConfirmDialog";
import { GitHubIcon } from "../GitHubIcon";
import { SettingsRow } from "../settings/SettingsRow";
import { SettingsSection } from "../settings/SettingsSection";
import { Button } from "../ui/button";

export function ProfileConnectors() {
	const { t } = useTranslation();
	const { ready, baseUrl, userId } = useCloudCp();
	if (!ready || userId === "") return null;
	return (
		<SettingsSection title={t("profile.connectors.title")} sectionId="profileConnectors" grouped>
			<GitHubConnectorRow key={`${baseUrl}:${userId}`} />
		</SettingsSection>
	);
}

function GitHubConnectorRow() {
	const { t } = useTranslation();
	const github = useCloudGitHubAccount();
	const [disconnecting, setDisconnecting] = useState(false);
	const { connection } = github;
	const name = t("profile.connectors.github");

	let status;
	let action: { label: string; ariaLabel?: string; run: () => void; primary?: boolean } | null = null;
	if (github.connecting) {
		status = t("profile.connectors.waiting");
		action = { label: t("confirm.cancel"), run: github.cancelConnect };
	} else if (connection === null) {
		status = t("profile.connectors.unsupported");
	} else if (connection === undefined) {
		if (github.loading) status = t("common.loading");
		else {
			status = <span className="text-destructive">{describeCloudError(github.loadError, t, t("profile.connectors.loadFailed")).summary}</span>;
			action = { label: t("profile.retry"), run: github.refetch };
		}
	} else if (connection.connected) {
		status = (
			<span className="flex min-w-0 items-center gap-1.5">
				<AccountAvatar user={{ displayName: connection.login, email: connection.login ?? "", avatarUrl: connection.avatarUrl }} />
				<span className="truncate">{connection.login}</span>
			</span>
		);
		action = { label: t("profile.connectors.disconnect"), ariaLabel: t("profile.connectors.disconnectLabel"), run: () => setDisconnecting(true) };
	} else {
		status = connection.authorizationEnded
			? t("profile.connectors.ended", { login: connection.login })
			: t("profile.connectors.description");
		action = connection.authorizationEnded
			? { label: t("profile.connectors.authorize"), run: () => void github.connect(), primary: true }
			: { label: t("profile.connectors.connect"), ariaLabel: t("profile.connectors.connectLabel"), run: () => void github.connect() };
	}

	return (
		<div className="flex w-full flex-col">
			<SettingsRow
				className="rounded-none"
				leading={<GitHubIcon className="size-icon-md text-settings-muted" />}
				label={name}
				description={<div aria-live="polite">{status}</div>}
			>
				{action ? (
					<Button
						size="sm"
						variant={action.primary ? "primary" : "secondary"}
						aria-label={action.ariaLabel}
						onClick={(event) => {
							// The second click of a double-click on Connect lands on Cancel.
							if (event.detail > 1) return;
							action.run();
						}}
					>
						{action.label}
					</Button>
				) : null}
			</SettingsRow>
			{github.connectError ? (
				<div role="alert" className="flex flex-col gap-1 px-3 pt-0 pb-4 text-xs leading-relaxed text-destructive">
					{github.connectError.summary}
					<CloudErrorDetails detail={github.connectError.detail} />
				</div>
			) : null}
			<DisconnectGitHubDialog open={disconnecting} login={connection?.login ?? ""} disconnect={github.disconnect} onOpenChange={setDisconnecting} />
		</div>
	);
}

function DisconnectGitHubDialog({ open, login, disconnect, onOpenChange }: {
	open: boolean;
	login: string;
	disconnect: () => Promise<void>;
	onOpenChange: (open: boolean) => void;
}) {
	const { t } = useTranslation();
	const impact = useGitHubDisconnectImpact(open);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const confirm = async () => {
		setBusy(true);
		setError(null);
		try {
			await disconnect();
			onOpenChange(false);
		} catch (cause) {
			setError(describeCloudError(cause, t, t("profile.connectors.disconnectFailed")).summary);
		} finally {
			setBusy(false);
		}
	};

	let affected;
	if (impact.isFetching) affected = <p role="status">{t("profile.connectors.impactLoading")}</p>;
	else if (impact.isError || !impact.data) {
		affected = (
			<div role="alert" className="flex flex-col items-start gap-2">
				<p>{t(impact.isError ? "profile.connectors.impactFailed" : "profile.connectors.impactUnsupported")}</p>
				{impact.isError ? <Button size="sm" variant="secondary" onClick={() => void impact.refetch()}>{t("profile.retry")}</Button> : null}
			</div>
		);
	} else if (impact.data.length === 0) affected = <p>{t("profile.connectors.impactNone")}</p>;
	else {
		affected = (
			<>
				<p>{t("profile.connectors.impactProjects")}</p>
				<ul className="max-h-40 overflow-y-auto" aria-label={t("profile.connectors.impactListLabel")} tabIndex={0}>
					{impact.data.map((project) => (
						<li key={project.projectId} className="flex items-baseline justify-between gap-3 py-0.5">
							<span className="min-w-0 truncate text-foreground" title={project.displayName}>{project.displayName}</span>
							<span className="shrink-0">
								{project.people > 0 ? t("profile.connectors.impactPeople", { count: project.people }) : t("profile.connectors.impactOnlyYou")}
							</span>
						</li>
					))}
				</ul>
				<p>{t("profile.connectors.impactRestore")}</p>
			</>
		);
	}

	return (
		<ConfirmDialog
			open={open}
			destructive
			initialFocus="cancel"
			title={t("profile.connectors.disconnectTitle")}
			description={t("profile.connectors.disconnectDescription", { login })}
			confirmLabel={t("profile.connectors.disconnect")}
			confirmAriaLabel={t("profile.connectors.disconnectLabel")}
			confirmDisabled={impact.isFetching}
			busy={busy}
			busyLabel={t("profile.connectors.disconnecting")}
			error={error}
			onConfirm={() => void confirm()}
			onOpenChange={(next) => {
				setError(null);
				onOpenChange(next);
			}}
		>
			<div className="flex flex-col gap-3 text-control leading-5 text-settings-muted">
				<p>{t("profile.connectors.disconnectBot")}</p>
				{affected}
			</div>
		</ConfirmDialog>
	);
}
