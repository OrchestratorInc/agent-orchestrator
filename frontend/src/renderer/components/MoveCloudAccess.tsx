/**
 * What a move to Orchestrator Cloud needs before it can run, with the way to
 * do it in place: signing in to Orchestrator Cloud, then GitHub access to the
 * repository when the move would create its Cloud project (the org's GitHub
 * App must reach it). Shared by the Move to Orchestrator Cloud dialog and the
 * dialog that moves several sessions. Once the prerequisite is met the move's
 * own checks run again by themselves (they read the same queries), so the
 * dialog moves on without a reload.
 */

import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { MoveAccess } from "../hooks/useSessionMove";
import { useCloudSession } from "../lib/cloud-session";
import { noteSignInSource } from "../lib/cloud-telemetry";
import { CloudGitHubConnectionStatus, useCloudGitHubAppConnection } from "./CloudProjectSetup";
import { GitHubIcon } from "./GitHubIcon";
import { Button } from "./ui/button";

/** How long the Sign in button waits for the browser before it can be pressed again. */
const SIGN_IN_WAIT_MS = 2 * 60_000;

export function MoveCloudAccess({ access, repos }: {
	access: MoveAccess;
	/** The repositories (owner/name) the move needs GitHub access to. */
	repos?: readonly string[];
}) {
	return access === "sign_in" ? <MoveSignIn /> : <MoveGitHubAccess repos={repos ?? []} />;
}

/**
 * The browser sign-in a move offers when signed out: whether it is waiting on
 * the browser, whether it can start (not while the session is still read), and
 * the start itself. Shared by the sign-in body here and dialogs that put the
 * Sign in button in their own footer.
 */
export function useMoveSignIn(): { waiting: boolean; disabled: boolean; start: () => void } {
	const { status, signIn } = useCloudSession();
	const [waitingSince, setWaitingSince] = useState<number>();
	useEffect(() => {
		if (waitingSince === undefined) return;
		const timer = window.setTimeout(() => setWaitingSince(undefined), SIGN_IN_WAIT_MS);
		return () => window.clearTimeout(timer);
	}, [waitingSince]);
	const waiting = waitingSince !== undefined && status !== "authenticated";
	return {
		waiting,
		disabled: waiting || status === "loading",
		start: () => {
			noteSignInSource("move");
			setWaitingSince(Date.now());
			signIn();
		},
	};
}

function MoveSignIn() {
	const { t } = useTranslation();
	const { waiting, disabled, start } = useMoveSignIn();
	return (
		<div className="flex flex-col items-start gap-2" data-testid="move-sign-in">
			<p className="text-sm text-settings-muted">{waiting ? t("move.signingIn") : t("move.signedOut")}</p>
			<Button
				loading={waiting} loadingLabel={t("cloudSuggest.signingInShort")}
				type="button"
				size="sm"
				variant="primary"
				// While the session is still being read there may be nothing to sign in to.
				disabled={disabled}
				onClick={start}
			>
				{t("move.signIn")}
			</Button>
		</div>
	);
}

function MoveGitHubAccess({ repos }: { repos: readonly string[] }) {
	const { t, i18n } = useTranslation();
	const { signIn } = useCloudSession();
	const connection = useCloudGitHubAppConnection(signIn);
	const repo = repos.length > 0 ? new Intl.ListFormat(i18n.language, { type: "conjunction" }).format(repos) : undefined;
	// GitHub is connected but the App does not reach this repository: install it there.
	const appConnected = connection.appConnected;
	const message = !repo
		? t("move.githubNeededAny")
		: appConnected
			? repos.length > 1 ? t("move.githubAppNeededSeveral", { repos: repo }) : t("move.githubAppNeeded", { repo })
			: t("move.githubConnectNeeded", { repo });
	return (
		<div className="flex flex-col items-start gap-2" data-testid="move-github-access">
			<p className="text-sm text-settings-muted">{connection.busy ? t("move.githubFinishInBrowser") : message}</p>
			<div className="flex items-center gap-2">
				<Button type="button" size="sm" variant="primary" loading={connection.busy} loadingLabel={t("move.githubWaiting")} onClick={() => void connection.connect()}>
					<GitHubIcon className="size-icon-sm" />
					{appConnected && repo ? repos.length > 1 ? t("move.githubInstallAppSeveral") : t("move.githubInstallApp", { repo }) : t("move.githubConnect")}
				</Button>
				{!connection.busy && appConnected ? (
					<Button type="button" size="sm" variant="quiet" disabled={connection.repositories.isFetching} onClick={() => void connection.repositories.refetch()}>
						{t("move.githubCheckAgain")}
					</Button>
				) : null}
			</div>
			<CloudGitHubConnectionStatus connection={connection} />
			{connection.error ? <p role="alert" className="text-xs text-destructive">{connection.error}</p> : null}
		</div>
	);
}
