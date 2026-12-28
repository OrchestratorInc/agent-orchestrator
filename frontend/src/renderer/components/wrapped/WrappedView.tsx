import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { sentryErrorCode } from "../../../../../packages/shared/telemetry/ao-error";
import type { WrappedStats } from "../../../shared/wrapped";
import { WandSparkles } from "../app-icons";
import { EmptyState } from "../EmptyState";
import { PageTopbar, PageTopbarTitle } from "../PageTopbar";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { rankPersonas } from "./personas";
import template from "./template.html?raw";
import { useWrapped, WRAPPED_UNREACHED } from "./useWrapped";

function pageFor({ links: _links, ...stats }: WrappedStats): string {
	const data = JSON.stringify({ ...stats, personas: rankPersonas(stats) }).replace(/</g, "\\u003c");
	return template.replace("/*DATA*/null", () => data);
}

export default function WrappedView() {
	const { t } = useTranslation();
	const stats = useWrapped();
	const page = useMemo(() => (stats.data ? pageFor(stats.data) : null), [stats.data]);
	return (
		<div className="flex min-h-0 flex-1 flex-col bg-background">
			<PageTopbar lead={<PageTopbarTitle as="h1" icon={<WandSparkles className="size-icon-sm" aria-hidden="true" />}>{t("wrapped.title")}</PageTopbarTitle>} />
			<div className="relative flex min-h-0 flex-1 items-center justify-center">
				{stats.isPending ? <Spinner /> : null}
				{page ? <iframe title={t("wrapped.title")} srcDoc={page} allow="clipboard-write" className="absolute inset-0 size-full border-0" /> : null}
				{stats.isSuccess && !page ? (
					<EmptyState title={t("wrapped.empty")} description={t("wrapped.start")} />
				) : null}
				{stats.isError ? (
					<EmptyState
						title={t("wrapped.error")}
						description={sentryErrorCode(stats.error) === WRAPPED_UNREACHED ? undefined : t("wrapped.check")}
						actions={<Button variant="secondary" onClick={() => void stats.refetch()}>{t("appError.tryAgain")}</Button>}
					/>
				) : null}
			</div>
		</div>
	);
}
