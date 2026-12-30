import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { apiClient } from "../lib/api-client";
import { apiErrorException } from "../lib/api-error-exception";
import { useCloudSession } from "../lib/cloud-session";
import { signOutWithoutLinking } from "../lib/link-this-computer";
import { mobileStatusQueryKey } from "../lib/mobile-status-key";
import { ConfirmDialog } from "./ConfirmDialog";
import { fetchMobileStatus, heldByAnotherAccount } from "./settings/ConnectMobileContent";

/**
 * Sign out of Orchestrator Cloud after a confirmation, as logging out of an
 * agent asks first. The dialog sits in the account menu's root, not its
 * content: the content unmounts as soon as the menu closes.
 */
export function useConfirmedCloudSignOut() {
	const { t } = useTranslation();
	const { session, signOut } = useCloudSession();
	const accountId = session?.user.id ?? "";
	const [open, setOpen] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const isLinked = (status: Awaited<ReturnType<typeof fetchMobileStatus>>) => Boolean(status.accountLinked) && !heldByAnotherAccount(status, accountId);
	const status = useQuery({ queryKey: mobileStatusQueryKey, queryFn: fetchMobileStatus, enabled: open });
	const unlinkAndSignOut = async () => {
		if (isLinked(await fetchMobileStatus())) {
			const unlinked = await apiClient.DELETE("/api/v1/mobile/devices/{id}", { params: { path: { id: "account" } } });
			if (unlinked.error) throw apiErrorException(unlinked.error);
		}
		await signOut();
	};
	const confirm = () => {
		setBusy(true);
		setError(null);
		void signOutWithoutLinking(unlinkAndSignOut)
			.then(() => status.refetch())
			.then(() => setOpen(false), (failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)))
			.finally(() => setBusy(false));
	};
	const dialog = (
		<ConfirmDialog
			open={open}
			title={t("shell.signOutConfirmTitle")}
			description={t(status.data?.enabled && isLinked(status.data) ? "shell.signOutConfirmLinked" : "shell.signOutConfirmDescription")}
			confirmLabel={t("shell.signOut")}
			destructive
			busy={busy}
			error={error}
			onConfirm={confirm}
			onOpenChange={(next) => {
				setOpen(next);
				if (!next) setError(null);
			}}
		/>
	);
	return { requestSignOut: () => setOpen(true), signOutDialog: dialog };
}
