import { useTranslation } from "react-i18next";
import { describeAccountProblem, useAgentAccounts } from "../../../hooks/useAgentAccounts";
import { AccountLimits, AccountProblemNote, formatPlanName } from "../AgentAccountsSection";

/** The plan limits of this computer's Grok login, under its row in the Account card. */
export function GrokPlanLimits({ hostId }: { hostId?: string }) {
	const { t } = useTranslation();
	const accounts = useAgentAccounts(true, hostId);
	const account = accounts.data?.find((candidate) => candidate.provider === "grok" && candidate.device);
	if (accounts.isError && !accounts.data) return <p className="px-3 py-2.5 text-xs text-muted-foreground">{t("settings.agentAccounts.problem.unavailable")}</p>;
	const problem = account ? describeAccountProblem(account, t) : null;
	if (!account || (!account.signedIn && !problem)) return null;
	const plan = formatPlanName(account.plan);
	const empty = !problem && !account.limits?.windows.length;
	return <div className="px-3 py-2.5" data-grok-plan-limits="">
		{plan ? <p className="text-xs text-settings-label">{t("settings.codexAccounts.planLabel", { name: plan })}</p> : null}
		{problem?.actionable ? null : <AccountLimits account={account} />}
		{empty ? <p className="text-xs text-muted-foreground">{t("usage.limits.noWindows")}</p> : null}
		<AccountProblemNote account={account} />
	</div>;
}
