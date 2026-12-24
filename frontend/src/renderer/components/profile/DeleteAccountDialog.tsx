import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { useCloudCp } from "../../hooks/useCloudCp";
import { CloudCpError, type CloudCpAccountDeletionOrganization, type CloudCpAccountDeletionPreview } from "../../lib/cloud-cp";
import { deleteCloudAccount, getAccountDeletionPreview } from "../../lib/cloud-profile";
import { useCloudSession } from "../../lib/cloud-session";
import { useUiStore } from "../../stores/ui-store";
import { AppLink } from "../AppLink";
import { ConfirmDialog } from "../ConfirmDialog";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";

const GITHUB_INSTALLATIONS_URL = "https://github.com/settings/installations";

function names(orgs: CloudCpAccountDeletionOrganization[]): string {
	return orgs.map((org) => org.displayName).join(", ");
}

function deletionError(error: unknown, t: TFunction): string {
	if (!(error instanceof CloudCpError) || error.status === 0) return t("profile.delete.unconfirmed");
	switch (error.code) {
		case "confirmation_mismatch":
			return t("profile.delete.mismatch");
		case "account_deletion_blocked": {
			const orgs = error.details?.organizations;
			return Array.isArray(orgs)
				? t("profile.delete.blocked", { names: names(orgs as CloudCpAccountDeletionOrganization[]) })
				: t("profile.delete.failed");
		}
		case "rate_limited":
			return t("profile.delete.rateLimited");
		case "account_changed":
			return t("profile.accountChanged");
		case "reauthentication_required":
			return t("profile.delete.reauthenticate");
		case "provider_unavailable":
			return t("profile.delete.failed");
		case undefined:
			break;
	}
	if (error.status === 404 || error.status === 405 || error.status === 501) return t("profile.delete.unavailable");
	// Only this answer says nothing was deleted; any other may have lost a deletion that went through.
	if (error.code === "account_deletion_incomplete") return t("profile.delete.failed");
	return t("profile.delete.unconfirmed");
}

/** What deleting the account removes, as the control plane counts it, and what stays. */
function DeletionSummary({ preview }: { preview: CloudCpAccountDeletionPreview }) {
	const { t } = useTranslation();
	const canceled = preview.organizationsDeleted.filter((org) => org.subscriptionCanceled);
	return (
		<div className="flex flex-col gap-2 text-control leading-5 text-muted-foreground">
			<p>{t("profile.delete.removes")}</p>
			<ul className="flex list-disc flex-col gap-1 ps-5" data-testid="account-deletion-summary">
				<li>{t("profile.delete.itemAccount")}</li>
				<li>{t("profile.delete.itemSessions", { count: preview.sessions })}</li>
				<li>{t("profile.delete.itemProjects")}</li>
				<li>{t("profile.delete.itemGuestSessions")}</li>
				<li>{t("profile.delete.itemSkills", { count: preview.personalSkills })}</li>
				<li>{t("profile.delete.itemSecrets")}</li>
				<li>{t("profile.delete.itemName")}</li>
				<li>{t("profile.delete.itemOther")}</li>
				{preview.organizationsDeleted.length > 0 ? (
					<li>
						{t("profile.delete.itemOrgsDeleted", { names: names(preview.organizationsDeleted) })}
						{canceled.length > 0 ? ` ${t("profile.delete.itemSubscriptions", { names: names(canceled) })}` : null}
					</li>
				) : null}
				{preview.organizationsLeft.length > 0 ? (
					<li>
						{t("profile.delete.itemOrgsLeft", { names: names(preview.organizationsLeft) })}{" "}
						{t("profile.delete.itemTeamSessions")}
					</li>
				) : null}
			</ul>
			<p>{t("profile.delete.stays")}</p>
			<ul className="flex list-disc flex-col gap-1 ps-5" data-testid="account-deletion-stays">
				<li>{t("profile.delete.staysMessages")}</li>
				<li>{t("profile.delete.staysPrompts")}</li>
				<li>{t("profile.delete.staysPullRequests")}</li>
				<li>{t("profile.delete.staysGitHub")}</li>
				<li>{t("profile.delete.staysTyped")}</li>
				<li>{t("profile.delete.staysAgents")}</li>
			</ul>
			<p>{t("profile.delete.kept")}</p>
			<ul className="flex list-disc flex-col gap-1 ps-5" data-testid="account-deletion-kept">
				<li>{t("profile.delete.keptRecord")}</li>
				<li>{t("profile.delete.keptFingerprints")}</li>
				<li>{t("profile.delete.keptGitHubId")}</li>
				<li>{t("profile.delete.keptGitHubEvents")}</li>
				<li>{t("profile.delete.keptPayments")}</li>
				<li>{t("profile.delete.keptEmails")}</li>
				<li>{t("profile.delete.keptLogs")}</li>
			</ul>
			<p data-testid="account-deletion-github-app">
				<Trans
					t={t}
					i18nKey="profile.delete.gitHubApp"
					components={{ settings: <AppLink href={GITHUB_INSTALLATIONS_URL} systemBrowser noHoverPreview className="text-(--color-text-markdown-link) hover:underline" /> }}
				/>
			</p>
		</div>
	);
}

/**
 * Deleting the Cloud account for good: it says what goes, refuses while the
 * account is the only owner of an organization others are in, and asks for
 * the account's email typed back, after a sign-in in the last few minutes,
 * which the control plane requires. Once deleted it signs out.
 */
export function DeleteAccountDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const { ready, baseUrl, userId } = useCloudCp();
	const { session, signIn, signOutAccount } = useCloudSession();
	const inputRef = useRef<HTMLInputElement>(null);
	// What was typed, and the error shown, belong to one account on one
	// control plane: another signed in meanwhile starts from nothing.
	const scope = `${baseUrl}|${userId}`;
	const [draft, setDraft] = useState({ scope, value: "" });
	const typed = draft.scope === scope ? draft.value : "";
	const setTyped = (value: string) => setDraft({ scope, value });
	const [busy, setBusy] = useState(false);
	const [shownError, setShownError] = useState<{ scope: string; message: string } | null>(null);
	const error = shownError?.scope === scope ? shownError.message : null;
	const setError = (message: string | null) => setShownError(message === null ? null : { scope, message });
	// The account deleted here, until this app is signed out of it; another
	// account signed in meanwhile does not see it.
	const [deletedAccount, setDeletedAccount] = useState<{ account: string; finishing: boolean } | null>(null);
	const deleted = deletedAccount !== null && deletedAccount.account === userId ? deletedAccount.account : null;
	// The control plane refused for want of a recent sign-in.
	const [refusedFor, setRefusedFor] = useState<string | null>(null);

	const preview = useQuery({
		queryKey: ["cloud-account-deletion", baseUrl, userId],
		enabled: open && ready,
		retry: false,
		staleTime: 0,
		queryFn: ({ signal }) => getAccountDeletionPreview(baseUrl, { account: userId, signal }),
	});

	useEffect(() => {
		if (open) return;
		setTyped("");
		setError(null);
	}, [open]);

	// A new sign-in (the same account, stored anew) may now delete it.
	const storedAt = session?.storedAt;
	const refetchPreview = preview.refetch;
	const firstStore = useRef(storedAt);
	useEffect(() => {
		if (storedAt === firstStore.current) return;
		firstStore.current = storedAt;
		setRefusedFor(null);
		setShownError(null);
		if (open && ready) void refetchPreview();
	}, [storedAt, open, ready, refetchPreview]);

	const data = preview.data;
	const blocked = (data?.blockers.length ?? 0) > 0;
	const matches = data !== undefined && typed.trim().toLowerCase() === data.confirmation.toLowerCase();
	const needsSignIn = data?.reauthenticationRequired === true || refusedFor === scope;

	const leave = () => {
		onOpenChange(false);
		void navigate({ to: "/" });
	};

	// Signs this app out of the deleted account; main keeps an account signed
	// in since. A failure says so and Sign out tries again.
	const signOutDeleted = async (account: string, finishing: boolean) => {
		try {
			const signedOut = await signOutAccount(account);
			leave();
			if (signedOut) useUiStore.getState().showGlobalToast(t(finishing ? "profile.delete.deletedFinishing" : "profile.delete.deleted"), undefined, { tone: "success", dedupeKey: "account-deleted" });
		} catch {
			setError(t("profile.delete.signOutFailed"));
		}
	};

	const confirm = async () => {
		setBusy(true);
		setError(null);
		try {
			if (deleted) {
				await signOutDeleted(deleted, deletedAccount?.finishing === true);
				return;
			}
			if (!data || !matches || blocked || needsSignIn) return;
			const account = userId;
			let finishing = false;
			try {
				finishing = (await deleteCloudAccount(baseUrl, typed.trim(), { account })).status === "finishing";
			} catch (failure) {
				if (!(failure instanceof CloudCpError && failure.code === "account_deleted")) throw failure;
			}
			setDeletedAccount({ account, finishing });
			await signOutDeleted(account, finishing);
		} catch (failure) {
			if (failure instanceof CloudCpError && failure.code === "account_deletion_blocked") void preview.refetch();
			if (failure instanceof CloudCpError && failure.code === "reauthentication_required") {
				setRefusedFor(scope);
				return;
			}
			setError(deletionError(failure, t));
		} finally {
			setBusy(false);
		}
	};

	let body;
	if (deleted) {
		body = (
			<p role="status" className="text-control leading-5 text-muted-foreground">
				{t(deletedAccount?.finishing ? "profile.delete.deletedFinishing" : "profile.delete.deleted")}
			</p>
		);
	} else if (data) {
		body = (
			<div className="flex flex-col gap-3">
				<DeletionSummary preview={data} />
				{blocked ? (
					<p role="alert" className="text-control leading-5 text-destructive">
						{t("profile.delete.blocked", { names: names(data.blockers) })}
					</p>
				) : needsSignIn ? (
					<div className="flex flex-col items-start gap-2">
						<p role="status" className="text-control leading-5 text-muted-foreground">
							{t("profile.delete.reauthenticate")}
						</p>
						<Button variant="outline" size="sm" onClick={() => signIn()}>
							{t("profile.delete.signInAgain")}
						</Button>
					</div>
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
			confirmDisabled={!deleted && (!matches || blocked || needsSignIn)}
			initialFocus="cancel"
			initialFocusRef={data && !blocked && !needsSignIn ? inputRef : undefined}
			error={error}
			onConfirm={() => void confirm()}
			onOpenChange={onOpenChange}
		>
			{body}
		</ConfirmDialog>
	);
}
