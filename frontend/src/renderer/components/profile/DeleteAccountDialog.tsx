import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { useCloudCp } from "../../hooks/useCloudCp";
import { CloudCpError, type CloudCpAccountDeletionOrganization, type CloudCpAccountDeletionPreview } from "../../lib/cloud-cp";
import { useCloudSession } from "../../lib/cloud-session";
import { ConfirmDialog } from "../ConfirmDialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";

function names(orgs: CloudCpAccountDeletionOrganization[]): string {
	return orgs.map((org) => org.displayName).join(", ");
}

function deletionError(error: unknown, t: TFunction): string {
	if (!(error instanceof CloudCpError) || error.status === 0) return t("profile.offline");
	switch (error.code) {
		case "confirmation_mismatch":
			return t("profile.delete.mismatch");
		case "account_deletion_blocked":
			return error.message || t("profile.delete.failed");
		case "rate_limited":
			return t("profile.delete.rateLimited");
	}
	if (error.status === 404 || error.status === 405 || error.status === 501) return t("profile.delete.unavailable");
	return t("profile.delete.failed");
}

/** What deleting the account removes, as the control plane counts it. */
function DeletionSummary({ preview }: { preview: CloudCpAccountDeletionPreview }) {
	const { t } = useTranslation();
	const canceled = preview.organizationsDeleted.some((org) => org.subscriptionCanceled);
	return (
		<div className="flex flex-col gap-2 text-control leading-5 text-muted-foreground">
			<p>{t("profile.delete.removes")}</p>
			<ul className="flex list-disc flex-col gap-1 ps-5" data-testid="account-deletion-summary">
				<li>{t("profile.delete.itemAccount")}</li>
				<li>{t("profile.delete.itemSessions", { count: preview.sessions })}</li>
				<li>{t("profile.delete.itemSkills", { count: preview.personalSkills })}</li>
				<li>{t("profile.delete.itemSecrets")}</li>
				{preview.organizationsDeleted.length > 0 ? (
					<li>
						{t("profile.delete.itemOrgsDeleted", { names: names(preview.organizationsDeleted) })}
						{canceled ? ` ${t("profile.delete.itemSubscriptions")}` : null}
					</li>
				) : null}
				{preview.organizationsLeft.length > 0 ? (
					<li>{t("profile.delete.itemOrgsLeft", { names: names(preview.organizationsLeft) })}</li>
				) : null}
			</ul>
		</div>
	);
}

/**
 * Deleting the Cloud account for good: it says what goes, refuses while the
 * account is the only owner of an organization others are in, and asks for
 * the account's email typed back. Once deleted it signs out.
 */
export function DeleteAccountDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const { client, ready, baseUrl, userId } = useCloudCp();
	const { signOut, session } = useCloudSession();
	const signedIn = useRef(session?.user.id);
	signedIn.current = session?.user.id;
	const inputRef = useRef<HTMLInputElement>(null);
	const [typed, setTyped] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	// The account deleted here, until this app is signed out of it.
	const [deleted, setDeleted] = useState<string | null>(null);

	const preview = useQuery({
		queryKey: ["cloud-account-deletion", baseUrl, userId],
		enabled: open && ready,
		retry: false,
		staleTime: 0,
		queryFn: ({ signal }) => client.getAccountDeletion({ signal }),
	});

	useEffect(() => {
		if (open) return;
		setTyped("");
		setError(null);
	}, [open]);

	const data = preview.data;
	const blocked = (data?.blockers.length ?? 0) > 0;
	const matches = data !== undefined && typed.trim().toLowerCase() === data.confirmation.toLowerCase();

	const leave = () => {
		onOpenChange(false);
		void navigate({ to: "/" });
	};

	// Signs this app out of the deleted account, unless another account
	// signed in since; a failure says so and Sign out tries again.
	const signOutDeleted = async (account: string) => {
		if (signedIn.current !== account) {
			leave();
			return;
		}
		try {
			await signOut();
			leave();
		} catch (failure) {
			setError(t("profile.delete.signOutFailed", { message: failure instanceof Error ? failure.message : String(failure) }));
		}
	};

	const confirm = async () => {
		setBusy(true);
		setError(null);
		try {
			if (deleted) {
				await signOutDeleted(deleted);
				return;
			}
			if (!data || !matches || blocked) return;
			try {
				await client.deleteAccount({ confirmation: typed.trim() });
			} catch (failure) {
				if (!(failure instanceof CloudCpError && failure.code === "account_deleted")) throw failure;
			}
			setDeleted(userId);
			await signOutDeleted(userId);
		} catch (failure) {
			if (failure instanceof CloudCpError && failure.code === "account_deletion_blocked") void preview.refetch();
			setError(deletionError(failure, t));
		} finally {
			setBusy(false);
		}
	};

	let body;
	if (deleted) {
		body = <p role="status" className="text-control leading-5 text-muted-foreground">{t("profile.delete.deleted")}</p>;
	} else if (data) {
		body = (
			<div className="flex flex-col gap-3">
				<DeletionSummary preview={data} />
				{blocked ? (
					<p role="alert" className="text-control leading-5 text-destructive">
						{t("profile.delete.blocked", { names: names(data.blockers) })}
					</p>
				) : (
					<div className="flex flex-col gap-1.5">
						<Label htmlFor="delete-account-confirmation">
							{t("profile.delete.confirmLabel", { email: data.confirmation })}
						</Label>
						<Input
							ref={inputRef}
							id="delete-account-confirmation"
							autoComplete="off"
							spellCheck={false}
							value={typed}
							disabled={busy}
							onChange={(event) => setTyped(event.target.value)}
							onKeyDown={(event) => {
								if (event.key === "Enter" && matches) {
									event.preventDefault();
									void confirm();
								}
							}}
						/>
					</div>
				)}
			</div>
		);
	} else if (preview.isError) {
		const unavailable = preview.error instanceof CloudCpError && [404, 405, 501].includes(preview.error.status);
		body = <p role="alert" className="text-control leading-5 text-destructive">{t(unavailable ? "profile.delete.unavailable" : "profile.delete.loadFailed")}</p>;
	} else {
		body = <p role="status" className="text-control leading-5 text-muted-foreground">{t("common.loading")}</p>;
	}

	return (
		<ConfirmDialog
			open={open}
			destructive
			title={t("profile.delete.title")}
			description={t("profile.delete.intro")}
			confirmLabel={deleted ? t("shell.signOut") : t("profile.delete.confirm")}
			busy={busy}
			busyLabel={t("profile.delete.deleting")}
			confirmDisabled={!deleted && (!matches || blocked)}
			initialFocus="cancel"
			initialFocusRef={data && !blocked ? inputRef : undefined}
			error={error}
			onConfirm={() => void confirm()}
			onOpenChange={onOpenChange}
		>
			{body}
		</ConfirmDialog>
	);
}
