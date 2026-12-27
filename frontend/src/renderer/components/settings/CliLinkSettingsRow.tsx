import { useEffect, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import type { CliLinkStatus, CliLinkView } from "../../../shared/cli-link";
import { aoBridge } from "../../lib/bridge";
import { ConfirmDialog } from "../ConfirmDialog";
import { Button } from "../ui/button";
import { SettingsRow } from "./SettingsRow";

export function CliLinkSettings() {
	const { t } = useTranslation();
	const [view, setView] = useState<CliLinkView | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [confirm, setConfirm] = useState<{ action: "link" | "unlink"; target: string | null } | null>(null);

	const refresh = () => {
		setBusy(true);
		return aoBridge.cliLink.inspect().then((next) => {
			setView(next);
			setError(null);
		}).catch((cause: unknown) => {
			setView(null);
			setError(cause instanceof Error ? cause.message : "Could not check the ao command.");
		}).finally(() => setBusy(false));
	};
	const runAction = async (action: "link" | "unlink" | "addToPath", target: string | null, confirmed: boolean) => {
		setBusy(true);
		setError(null);
		try {
			const result = action === "addToPath" ? await aoBridge.cliLink.addToPath()
				: action === "unlink" ? await aoBridge.cliLink.unlink(confirmed, target)
				: await aoBridge.cliLink.link(confirmed, target);
			if (result.ok) setConfirm(null);
			await refresh();
			if (!result.ok) setError(result.message);
		} catch (cause) {
			await refresh();
			setError(cause instanceof Error ? cause.message : "Could not update the ao command.");
		} finally {
			setBusy(false);
		}
	};

	useEffect(() => {
		void refresh();
	}, []);

	if (view && !view.ok && view.hidden) return null;

	const status: CliLinkStatus | null = view?.ok ? view.status : null;
	const kind = status?.current.kind;
	const linked = kind === "linked";
	const blocked = kind === "foreign" || Boolean(status?.shadowedBy);
	const canUnlink = (status?.current.kind === "linked" && status.current.managed !== false) || kind === "stale";
	const canAddToPath = Boolean(linked && !blocked && status && !status.onPath && status.pathSetup && !status.pathSetup.added);
	const short = (value: string) => status?.home && value.startsWith(`${status.home}/`) ? `~${value.slice(status.home.length)}` : value;
	const info = view?.ok ? view.status.message : error ? null : view ? view.message : t("settings.cliLink.loading");

	return (
		<div className="flex w-full flex-col">
			<SettingsRow
				activatesControl={false}
				label={t("settings.cliLink.label")}
				description={
					<>
						{status ? (
							<Trans
								i18nKey={blocked ? "settings.cliLink.foreign"
									: kind === "missing" ? "settings.cliLink.missing"
									: kind === "stale" ? "settings.cliLink.stale"
									: status.onPath ? "settings.cliLink.linked"
									: status.pathSetup?.added ? "settings.cliLink.pathAdded"
									: status.pathSetup ? "settings.cliLink.offPathSetup"
									: "settings.cliLink.offPath"}
								values={{ path: short((blocked && status.shadowedBy) || status.linkPath), file: short(status.pathSetup?.file ?? "") }}
								components={{ code: <code className="rounded bg-muted px-1 py-px font-mono text-caption text-settings-label" /> }}
							/>
						) : null}
						{info ? ` ${info}` : null}
						{error ? <span role="alert" className="text-error"> {error}</span> : null}
					</>
				}
			>
				<div className="flex items-center gap-1.5">
					{canUnlink ? (
						<Button type="button" variant="secondary" disabled={busy} onClick={() => {
							if (!status || status.current.kind === "missing") return;
							setError(null);
							setConfirm({ action: "unlink", target: status.current.target });
						}}>
							{t("settings.cliLink.unlink")}
						</Button>
					) : null}
					{canAddToPath ? (
						<Button type="button" variant="primary" disabled={busy} onClick={() => void runAction("addToPath", null, false)}>
							{t("settings.cliLink.addToPath")}
						</Button>
					) : null}
					{status && !linked ? (
						<Button type="button" variant="primary" disabled={busy || blocked || !status.proposedTarget} onClick={() => {
							setError(null);
							if (status.current.kind === "missing") void runAction("link", null, false);
							else setConfirm({ action: "link", target: status.current.target });
						}}>
							{t(kind === "stale" ? "settings.cliLink.relink" : "settings.cliLink.link")}
						</Button>
					) : null}
				</div>
			</SettingsRow>
			<ConfirmDialog
				open={confirm !== null}
				title={t(confirm?.action === "unlink" ? "settings.cliLink.confirmUnlinkTitle" : "settings.cliLink.confirmLinkTitle")}
				description={t(confirm?.action === "unlink" ? "settings.cliLink.confirmUnlinkDescription" : "settings.cliLink.confirmLinkDescription", { path: short(status?.linkPath ?? "") })}
				confirmLabel={t("confirm.confirm")}
				busy={busy}
				error={error}
				onOpenChange={(open) => {
					if (!open) { setConfirm(null); setError(null); }
				}}
				onConfirm={() => {
					if (confirm) void runAction(confirm.action, confirm.target, true);
				}}
			/>
		</div>
	);
}
