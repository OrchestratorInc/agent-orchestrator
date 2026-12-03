import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { cloudAgentAccountName } from "../../hooks/useCloudAgentAccounts";
import { agentLabel } from "../../lib/agent-options";
import type { CloudCpAgentAccount, CloudCpAgentAccountTokenUsage, CloudCpTokenCounts } from "../../lib/cloud-cp";
import { formatTokens } from "../../lib/usage-format";
import { AgentAvatar } from "../AgentAvatar";

type Counts = Pick<CloudCpTokenCounts, "inputTokens" | "cacheReadInputTokens" | "cacheCreationInputTokens" | "outputTokens" | "totalTokens" | "requests" | "requestsWithoutUsage">;

const ZERO: Counts = {
	inputTokens: 0,
	cacheReadInputTokens: 0,
	cacheCreationInputTokens: 0,
	outputTokens: 0,
	totalTokens: 0,
	requests: 0,
	requestsWithoutUsage: 0,
};

/** Every account's counts added up. */
export function sumTokenCounts(usage: readonly CloudCpAgentAccountTokenUsage[]): Counts {
	return usage.reduce<Counts>((sum, account) => ({
		inputTokens: sum.inputTokens + account.total.inputTokens,
		cacheReadInputTokens: sum.cacheReadInputTokens + account.total.cacheReadInputTokens,
		cacheCreationInputTokens: sum.cacheCreationInputTokens + account.total.cacheCreationInputTokens,
		outputTokens: sum.outputTokens + account.total.outputTokens,
		totalTokens: sum.totalTokens + account.total.totalTokens,
		requests: sum.requests + account.total.requests,
		requestsWithoutUsage: sum.requestsWithoutUsage + account.total.requestsWithoutUsage,
	}), ZERO);
}

/**
 * The Usage page's Cloud view: the model tokens each of the user's Cloud
 * coding-agent accounts used in the period, in total and by model. Tokens
 * only: the control plane counts what the vendors report and prices nothing.
 */
export function CloudTokenUsage({ usage, accounts }: { usage: readonly CloudCpAgentAccountTokenUsage[]; accounts: readonly CloudCpAgentAccount[] | undefined }) {
	const { t, i18n } = useTranslation();
	const locale = i18n.language;
	const sorted = useMemo(() => [...usage].sort((a, b) => b.total.totalTokens - a.total.totalTokens), [usage]);
	const totals = useMemo(() => sumTokenCounts(usage), [usage]);
	const names = useMemo(() => new Map((accounts ?? []).map((account) => [account.id, cloudAgentAccountName(account, t)])), [accounts, t]);

	if (sorted.length === 0) {
		return (
			<div className="flex flex-col items-center gap-1 py-16 text-center">
				<p className="text-control font-medium text-foreground">{t("usage.cloud.empty.title")}</p>
				<p className="max-w-sm text-xs text-muted-foreground">{t("usage.cloud.empty.body")}</p>
				<p className="mt-3 max-w-sm text-xs text-muted-foreground">{t("usage.cloud.cursorNote")}</p>
			</div>
		);
	}

	const breakdown = [
		{ key: "input", label: t("usage.type.input"), value: totals.inputTokens },
		{ key: "cacheRead", label: t("usage.type.cacheRead"), value: totals.cacheReadInputTokens },
		{ key: "cacheWrite", label: t("usage.type.cacheWrite"), value: totals.cacheCreationInputTokens },
		{ key: "output", label: t("usage.type.output"), value: totals.outputTokens },
	];

	return (
		<div className="flex flex-col gap-10">
			<section aria-label={t("usage.totals")} className="flex flex-wrap items-end gap-x-10 gap-y-4">
				<div className="flex flex-col gap-1">
					<span className="text-xs text-muted-foreground">{t("usage.total.tokens")}</span>
					<span className="text-heading-lg tabular-nums text-foreground" data-cloud-usage-total>{formatTokens(totals.totalTokens, locale)}</span>
				</div>
				{breakdown.map((item) => (
					<div key={item.key} className="flex flex-col gap-1">
						<span className="text-xs text-muted-foreground">{item.label}</span>
						<span className="text-heading-sm tabular-nums text-foreground">{formatTokens(item.value, locale)}</span>
					</div>
				))}
				<div className="flex flex-col gap-1">
					<span className="text-xs text-muted-foreground">{t("usage.cloud.requests")}</span>
					<span className="text-heading-sm tabular-nums text-foreground">{new Intl.NumberFormat(locale).format(totals.requests)}</span>
				</div>
			</section>
			{sorted.map((account) => {
				// "Removed" only when the account list loaded without it; while it
				// loads, or if it failed, the agent's name stands in.
				const name = names.get(account.accountId) ?? (accounts ? t("usage.cloud.removedAccount", { agent: agentLabel(account.agent) }) : agentLabel(account.agent));
				const models = [...account.byModel].sort((a, b) => b.totalTokens - a.totalTokens);
				return (
					<section key={account.accountId} aria-labelledby={`cloud-usage-${account.accountId}`} className="flex flex-col gap-3" data-cloud-usage-account={account.accountId}>
						<div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
							<h2 id={`cloud-usage-${account.accountId}`} className="inline-flex min-w-0 items-center gap-2 text-control font-medium text-foreground">
								<AgentAvatar provider={account.agent} decorative className="size-4 self-center" />
								<span className="truncate">{name}</span>
							</h2>
							<span className="text-xs text-muted-foreground">{agentLabel(account.agent)}</span>
							<span className="ms-auto text-control tabular-nums text-foreground">{formatTokens(account.total.totalTokens, locale)}</span>
						</div>
						<table className="w-full table-fixed text-xs" aria-label={t("usage.cloud.byModel", { account: name })}>
							<thead className="text-muted-foreground">
								<tr className="border-b border-border">
									<th scope="col" className="w-2/6 py-1.5 text-start font-normal">{t("usage.cloud.model")}</th>
									<th scope="col" className="py-1.5 text-end font-normal">{t("usage.type.input")}</th>
									<th scope="col" className="py-1.5 text-end font-normal">{t("usage.type.cacheRead")}</th>
									<th scope="col" className="py-1.5 text-end font-normal">{t("usage.type.cacheWrite")}</th>
									<th scope="col" className="py-1.5 text-end font-normal">{t("usage.type.output")}</th>
									<th scope="col" className="py-1.5 text-end font-normal">{t("usage.chart.total")}</th>
								</tr>
							</thead>
							<tbody className="tabular-nums text-foreground">
								{models.map((model) => (
									<tr key={`${model.upstream}/${model.model}`} className="border-b border-border/60 last:border-b-0">
										<th scope="row" className="truncate py-1.5 text-start font-normal" title={model.model || undefined}>{model.model || t("usage.cloud.unknownModel")}</th>
										<td className="py-1.5 text-end">{formatTokens(model.inputTokens, locale)}</td>
										<td className="py-1.5 text-end">{formatTokens(model.cacheReadInputTokens, locale)}</td>
										<td className="py-1.5 text-end">{formatTokens(model.cacheCreationInputTokens, locale)}</td>
										<td className="py-1.5 text-end">{formatTokens(model.outputTokens, locale)}</td>
										<td className="py-1.5 text-end font-medium">{formatTokens(model.totalTokens, locale)}</td>
									</tr>
								))}
							</tbody>
						</table>
					</section>
				);
			})}
			<div className="flex flex-col gap-1 text-xs text-muted-foreground">
				{totals.requestsWithoutUsage > 0 ? (
					<p data-cloud-usage-unreported>{t("usage.cloud.withoutUsage", { value: new Intl.NumberFormat(locale).format(totals.requestsWithoutUsage) })}</p>
				) : null}
				<p>{t("usage.cloud.cursorNote")}</p>
			</div>
		</div>
	);
}
