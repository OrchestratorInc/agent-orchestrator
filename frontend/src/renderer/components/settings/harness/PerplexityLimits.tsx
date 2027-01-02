import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { agentAccountProviderNames, describeAccountProblem, refreshAgentAccounts, useAgentAccounts } from "../../../hooks/useAgentAccounts";
import { formatRelativeTime } from "../../../lib/usage-format";
import { AccountProblemNote, LimitMeters } from "../AgentAccountsSection";
import type { HarnessDetails } from "./describe-harness";
import { HARNESS_CARD_ROW_CLASS, HarnessDetailGroup } from "./harness-ui";

const LOGIN_REREAD_MS = 3_000;

/** The plan limits of this computer's own Perplexity login. */
export function PerplexityLimits({ hostId, authStatus, loginEmail, signingIn }: {
	hostId?: string; authStatus: HarnessDetails["authStatus"]; loginEmail?: string; signingIn: boolean;
}) {
	const { t, i18n } = useTranslation();
	const queryClient = useQueryClient();
	const accounts = useAgentAccounts(true, hostId);
	const account = accounts.data?.find((candidate) => candidate.provider === "perplexity" && candidate.device);
	const otherLogin = authStatus === "authorized" && Boolean(account?.signedIn && account.email && loginEmail)
		&& account?.email?.toLowerCase() !== loginEmail?.toLowerCase();
	const outOfStep = otherLogin
		|| (authStatus === "authorized" && Boolean(account && !account.problemKind && !account.signedIn))
		|| (authStatus === "unauthorized" && Boolean(account?.signedIn && !account.problemKind));
	// The first read can join one that began before the sign-in changed, so a second follows.
	useEffect(() => {
		if (!outOfStep || signingIn) return;
		const reread = () => void refreshAgentAccounts(queryClient, hostId).catch(() => undefined);
		reread();
		const timer = window.setTimeout(reread, LOGIN_REREAD_MS);
		return () => window.clearTimeout(timer);
	}, [outOfStep, signingIn, loginEmail, hostId, queryClient]);
	const wasSigningIn = useRef(signingIn);
	useEffect(() => {
		if (wasSigningIn.current && !signingIn) void refreshAgentAccounts(queryClient, hostId).catch(() => undefined);
		wasSigningIn.current = signingIn;
	}, [signingIn, hostId, queryClient]);

	if (!account && !accounts.isError) return null;
	const windows = otherLogin ? [] : account?.limits?.windows ?? [];
	const problem = account && !otherLogin ? describeAccountProblem(account, t) : null;
	const failed = accounts.isError;
	const signedOut = Boolean(account) && !problem && !account?.signedIn;
	const fetchedAt = account?.limits?.fetchedAt;
	const stale = (failed || problem?.actionable) && windows.length > 0 && fetchedAt
		? t("usage.limits.staleFrom", { value: formatRelativeTime(fetchedAt, new Date(), i18n.language) }) : null;
	const status = failed ? t("usage.limits.refreshFailed")
		: otherLogin ? t("settings.codexAccounts.capacityChecking")
		: signedOut ? t("usage.limits.signedOut")
		: problem || windows.length > 0 ? null
		: account?.limits?.noPlanLimits ? t("usage.limits.noPlanLimits", { agent: agentAccountProviderNames.perplexity })
		: t("usage.limits.noWindows");
	return <HarnessDetailGroup title={t("usage.view.limits")}>
		<div className={HARNESS_CARD_ROW_CLASS}>
			<div className="min-w-0 flex-1 text-xs text-muted-foreground [&>:first-child]:mt-0">
				{signedOut ? null : <LimitMeters windows={windows} />}
				{account && !failed && !otherLogin ? <AccountProblemNote account={account} /> : null}
				{status ? <p className="mt-2">{status}</p> : null}
				{stale ? <p className="mt-2">{stale}</p> : null}
			</div>
		</div>
	</HarnessDetailGroup>;
}
