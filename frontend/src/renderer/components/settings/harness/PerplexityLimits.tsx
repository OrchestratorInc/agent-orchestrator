import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { agentAccountProviderNames, describeAccountProblem, refreshAgentAccounts, useAgentAccounts } from "../../../hooks/useAgentAccounts";
import { formatRelativeTime } from "../../../lib/usage-format";
import { AccountProblemNote, LimitMeters } from "../AgentAccountsSection";
import type { HarnessDetails } from "./describe-harness";
import { HARNESS_CARD_ROW_CLASS, HarnessDetailGroup } from "./harness-ui";

/** The plan limits of this computer's own Perplexity login. */
export function PerplexityLimits({ hostId, authStatus }: { hostId?: string; authStatus: HarnessDetails["authStatus"] }) {
	const { t, i18n } = useTranslation();
	const queryClient = useQueryClient();
	const accounts = useAgentAccounts(true, hostId);
	const account = accounts.data?.find((candidate) => candidate.provider === "perplexity" && candidate.device);
	// Limits are reused for minutes, so a sign-in that just changed is read again once.
	const outOfStep = Boolean(account) && (
		(authStatus === "authorized" && (account?.problemKind === "sign_in_expired" || (!account?.problemKind && !account?.signedIn)))
		|| (authStatus === "unauthorized" && Boolean(account?.signedIn))
	);
	useEffect(() => {
		if (outOfStep) void refreshAgentAccounts(queryClient, hostId).catch(() => undefined);
	}, [outOfStep, authStatus, hostId, queryClient]);

	if (!account && !accounts.isError) return null;
	const windows = account?.limits?.windows ?? [];
	const problem = account ? describeAccountProblem(account, t) : null;
	const failed = accounts.isError;
	const signedOut = Boolean(account) && !problem && !account?.signedIn;
	const fetchedAt = account?.limits?.fetchedAt;
	const stale = (failed || problem?.actionable) && windows.length > 0 && fetchedAt
		? t("usage.limits.staleFrom", { value: formatRelativeTime(fetchedAt, new Date(), i18n.language) }) : null;
	const status = failed ? t("usage.limits.refreshFailed")
		: signedOut ? t("usage.limits.signedOut")
		: problem || windows.length > 0 ? null
		: account?.limits?.noPlanLimits ? t("usage.limits.noPlanLimits", { agent: agentAccountProviderNames.perplexity })
		: t("usage.limits.noWindows");
	return <HarnessDetailGroup title={t("usage.view.limits")}>
		<div className={HARNESS_CARD_ROW_CLASS}>
			<div className="min-w-0 flex-1 text-xs text-muted-foreground [&>:first-child]:mt-0">
				{signedOut ? null : <LimitMeters windows={windows} />}
				{account && !failed ? <AccountProblemNote account={account} /> : null}
				{status ? <p className="mt-2">{status}</p> : null}
				{stale ? <p className="mt-2">{stale}</p> : null}
			</div>
		</div>
	</HarnessDetailGroup>;
}
